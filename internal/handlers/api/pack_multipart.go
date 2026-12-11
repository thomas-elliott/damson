package api

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strings"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/storage"
	"github.com/thomas-elliott/damson/internal/uploads"
)

func (h *Handler) postPackMultipart(c *gin.Context) {
	if _, _, ok := h.uploadContext(c); !ok {
		return
	}
	var req struct {
		SHA256 string `json:"sha256"`
	}
	if err := c.ShouldBindJSON(&req); err != nil {
		respond400(c, err)
		return
	}
	digest := strings.ToLower(req.SHA256)
	if !isSHA256Hex(digest) {
		respond400(c, errors.New("invalid sha256 digest"))
		return
	}
	var state uploadSessionResponse
	var started storage.MultipartUpload
	ctx := c.Request.Context()
	err := h.withPackFile(c, func(tx *gorm.DB, s models.PackSession, f *models.PackFile) error {
		if f.ObjectKey != "" {
			state = uploadSessionResponse{Status: models.UploadCompleted, ReceivedBytes: f.SizeBytes, SizeBytes: f.SizeBytes}
			return nil
		}
		var upload models.UploadSession
		err := tx.Where("pack_file_id = ? AND library_id = ? AND user_id = ?", f.ID, s.LibraryID, s.UserID).First(&upload).Error
		if err == nil {
			if upload.Sha256 != digest {
				return errBadRequestf("file content changed")
			}
			if upload.Status != models.UploadOpen {
				return errConflictf("file upload is %s", upload.Status)
			}
			state = sessionResponse(&upload)
			return nil
		}
		if !isNotFound(err) {
			return err
		}
		if f.SizeBytes == 0 {
			return errBadRequestf("empty files cannot use multipart")
		}
		present, err := h.storage.Touch(ctx, storage.Blobs, digest)
		if err != nil {
			return err
		}
		if present {
			info, exists, err := h.storage.Stat(ctx, storage.Blobs, digest)
			if err != nil {
				return err
			}
			if exists {
				if info.Size != f.SizeBytes {
					return errBadRequestf("declared size does not match the stored file")
				}
				state = uploadSessionResponse{Status: models.UploadCompleted, ReceivedBytes: f.SizeBytes, SizeBytes: f.SizeBytes}
				return tx.Model(f).Update("object_key", digest).Error
			}
		}
		started, err = h.storage.BeginMultipart(ctx, storage.Blobs, digest, packObjectMeta(s, f))
		if err != nil {
			return err
		}
		upload = models.UploadSession{
			LibraryID: s.LibraryID, UserID: s.UserID, Status: models.UploadOpen,
			Filename: f.RelativePath, ContentType: f.ContentType, SizeBytes: f.SizeBytes,
			Sha256: digest, ChunkSize: h.chunkSize, ObjectPrefix: string(storage.Blobs),
			BackendUploadID: started.ID(), PackFileID: &f.ID, ExpiresAt: s.ExpiresAt,
		}
		if err := tx.Create(&upload).Error; err != nil {
			return err
		}
		state = sessionResponse(&upload)
		return nil
	})
	if err != nil {
		if started != nil {
			_ = started.Abort(context.WithoutCancel(ctx))
		}
		respondPackError(c, err)
		return
	}
	if !c.IsAborted() {
		c.JSON(http.StatusOK, state)
	}
}

func lockPackUpload(tx *gorm.DB, upload *models.UploadSession) error {
	var file models.PackFile
	if err := tx.First(&file, *upload.PackFileID).Error; err != nil {
		return err
	}
	s, err := loadPack(tx, file.PackSessionID, upload.LibraryID, upload.UserID, "SHARE")
	if err != nil {
		return err
	}
	if err := requireOpenPack(s); err != nil {
		return err
	}
	if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).First(&file, file.ID).Error; err != nil {
		return err
	}
	return tx.Where("library_id = ? AND user_id = ?", s.LibraryID, s.UserID).First(upload, upload.ID).Error
}

func (h *Handler) completePackMultipart(c *gin.Context, upload *models.UploadSession) {
	ctx := c.Request.Context()
	err := h.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := lockPackUpload(tx, upload); err != nil {
			return err
		}
		if upload.Status == models.UploadCompleted {
			return nil
		}
		if upload.Status != models.UploadOpen || upload.ReceivedBytes != upload.SizeBytes {
			return errConflictf("file upload is incomplete")
		}
		running, err := resumeUploadHash(upload.HashState)
		if err != nil {
			return err
		}
		if hex.EncodeToString(running.Sum(nil)) != upload.Sha256 {
			return errBadRequestf("file SHA-256 did not match")
		}
		up, err := h.storage.ResumeMultipart(ctx, storage.Blobs, upload.Sha256, upload.BackendUploadID)
		var key string
		if err == nil {
			key, err = up.Complete(ctx, sessionParts(upload))
		}
		if err != nil {
			info, exists, statErr := h.storage.Stat(ctx, storage.Blobs, upload.Sha256)
			if statErr != nil || !exists || info.Size != upload.SizeBytes {
				return fmt.Errorf("complete pack file multipart: %w", err)
			}
			present, touchErr := h.storage.Touch(ctx, storage.Blobs, upload.Sha256)
			if touchErr != nil || !present {
				return fmt.Errorf("refresh completed pack file: %w", err)
			}
			key = upload.Sha256
		}
		if err := tx.Model(&models.PackFile{}).Where("id = ?", *upload.PackFileID).Update("object_key", key).Error; err != nil {
			return err
		}
		upload.Status = models.UploadCompleted
		return tx.Model(upload).Update("status", upload.Status).Error
	})
	if err != nil {
		respondPackError(c, err)
		return
	}
	c.JSON(http.StatusAccepted, sessionResponse(upload))
}

func (h *Handler) deletePackSession(c *gin.Context) {
	lib, user, ok := h.uploadContext(c)
	if !ok {
		return
	}
	id, ok := parseIDParam(c, "id")
	if !ok {
		return
	}
	ctx := c.Request.Context()
	var saved *packResult
	err := h.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		s, err := loadPack(tx, id, lib.ID, user.ID, "UPDATE")
		if err != nil {
			return err
		}
		if s.Status == models.UploadCompleted {
			saved = &packResult{AssetID: *s.AssetID, VersionID: *s.VersionID}
			return nil
		}
		if s.Status != models.UploadOpen {
			return nil
		}
		return uploads.ClosePack(ctx, tx, h.storage, s, models.UploadAborted)
	})
	if err != nil {
		respondPackError(c, err)
		return
	}
	if saved != nil {
		c.JSON(http.StatusOK, saved)
		return
	}
	c.Status(http.StatusNoContent)
}

func packClosed(err error) bool {
	return errors.Is(err, errConflict) || errors.Is(err, errPackExpired)
}

func (h *Handler) closedPackUpload(ctx context.Context, upload *models.UploadSession) error {
	current := *upload
	err := h.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error { return lockPackUpload(tx, &current) })
	if !packClosed(err) {
		return nil
	}
	h.abortClosedPackPart(ctx, upload)
	return err
}

func (h *Handler) abortClosedPackPart(ctx context.Context, upload *models.UploadSession) {
	ctx = context.WithoutCancel(ctx)
	up, err := h.storage.ResumeMultipart(ctx, storage.Blobs, upload.Sha256, upload.BackendUploadID)
	if err == nil {
		err = up.Abort(ctx)
	}
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		slog.Warn("could not abort multipart of closed pack", "upload_id", upload.ID, "err", err)
	}
}
