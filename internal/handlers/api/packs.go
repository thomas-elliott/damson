package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/thomas-elliott/damson/internal/audit"
	"github.com/thomas-elliott/damson/internal/auth"
	"github.com/thomas-elliott/damson/internal/ingest"
	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/preview"
	"github.com/thomas-elliott/damson/internal/storage"
	"github.com/thomas-elliott/damson/internal/tags"
	"github.com/thomas-elliott/damson/internal/uploads"
)

// PackFileRoute streams a single manifest file with its own body cap.
const PackFileRoute = "/pack-sessions/:id/files/:fileID"

const (
	maxPackFiles           = 200_000
	maxPackManifestBytes   = 1 << 20
	packMultipartThreshold = 256 << 20
)

type packInputFile struct {
	Path        string `json:"relative_path"`
	Size        int64  `json:"size_bytes"`
	ContentType string `json:"content_type"`
}

type packInput struct {
	Name          string          `json:"name"`
	Tags          []string        `json:"tags"`
	AssetID       *uint           `json:"asset_id"`
	BaseVersionID *uint           `json:"base_version_id"`
	RemoveIDs     []uint          `json:"remove_ids"`
	Files         []packInputFile `json:"files"`
}

type packResult struct {
	AssetID   uint `json:"asset_id"`
	VersionID uint `json:"asset_version_id"`
}

var errPackExpired = errors.New("pack upload session has expired")

func respondPackError(c *gin.Context, err error) {
	if errors.Is(err, errPackExpired) {
		c.AbortWithStatusJSON(http.StatusGone, gin.H{"error": errPackExpired.Error()})
		return
	}
	respondGORM(c, err, "pack session, asset or version not found")
}

func validPackPath(p string) bool {
	if p == "" || p == "." || len(p) > 4096 || p != path.Clean(p) ||
		strings.HasPrefix(p, "/") || p == ".." || strings.HasPrefix(p, "../") ||
		strings.ContainsAny(p, "\\:") {
		return false
	}
	return !strings.ContainsFunc(p, unicode.IsControl)
}

func checkPackPaths(retained []models.AssetFile, incoming []models.PackFile) error {
	if n := len(retained) + len(incoming); n == 0 || n > maxPackFiles {
		return errBadRequestf("a pack must contain between 1 and %d files", maxPackFiles)
	}
	paths := make(map[string]bool, len(retained)+len(incoming))
	for _, f := range retained {
		paths[f.RelativePath] = true
	}
	for _, f := range incoming {
		if paths[f.RelativePath] {
			return errBadRequestf("file path already exists: %s", f.RelativePath)
		}
		paths[f.RelativePath] = true
	}
	for p := range paths {
		for parent := path.Dir(p); parent != "."; parent = path.Dir(parent) {
			if paths[parent] {
				return errBadRequestf("file path conflicts with a folder: %s", parent)
			}
		}
	}
	return nil
}

func packRetained(tx *gorm.DB, s models.PackSession, lock bool) ([]models.AssetFile, error) {
	if s.TargetAssetID == nil {
		return nil, nil
	}
	var asset models.Asset
	q := tx.Where("id = ? AND library_id = ?", *s.TargetAssetID, s.LibraryID)
	if lock {
		q = q.Clauses(clause.Locking{Strength: "UPDATE"})
	}
	if err := q.First(&asset).Error; err != nil {
		return nil, err
	}
	if asset.CurrentVersionID == nil || *asset.CurrentVersionID != *s.BaseVersionID {
		return nil, errConflictf("the current version changed. Review your changes against the new version")
	}
	var version models.AssetVersion
	if err := tx.Where("id = ? AND asset_id = ?", *s.BaseVersionID, asset.ID).First(&version).Error; err != nil {
		return nil, err
	}
	if version.PackageKind != models.PackageKindCustom {
		return nil, errBadRequestf("only custom packs can be edited")
	}
	var ids []uint
	if err := json.Unmarshal(s.RemoveIDs, &ids); err != nil {
		return nil, err
	}
	remove := make(map[uint]bool, len(ids))
	for _, id := range ids {
		remove[id] = true
	}
	var files []models.AssetFile
	if err := tx.Where("asset_version_id = ?", version.ID).Find(&files).Error; err != nil {
		return nil, err
	}
	retained := files[:0]
	for _, f := range files {
		if remove[f.ID] {
			delete(remove, f.ID)
		} else {
			retained = append(retained, f)
		}
	}
	if len(remove) != 0 {
		return nil, errBadRequestf("a removed file does not belong to this version")
	}
	return retained, nil
}

func (h *Handler) postPackSession(c *gin.Context) {
	lib, user, ok := h.uploadContext(c)
	if !ok {
		return
	}
	var req packInput
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxPackManifestBytes)
	if err := c.ShouldBindJSON(&req); err != nil {
		var limit *http.MaxBytesError
		if errors.As(err, &limit) {
			c.AbortWithStatusJSON(http.StatusRequestEntityTooLarge, gin.H{"error": "pack manifest is too large"})
		} else {
			respond400(c, err)
		}
		return
	}
	req.Name = strings.TrimSpace(req.Name)
	if (req.AssetID == nil) != (req.BaseVersionID == nil) ||
		(req.AssetID == nil && (req.Name == "" || len(req.RemoveIDs) != 0)) ||
		(req.AssetID != nil && len(req.RemoveIDs)+len(req.Files) == 0) ||
		len(req.Name) > 1024 || strings.ContainsFunc(req.Name, unicode.IsControl) {
		respond400(c, errors.New("supply a pack name or a base version with changes"))
		return
	}
	for i, p := range req.Tags {
		p = tags.NormalisePath(p)
		if p == "" || strings.ContainsFunc(p, unicode.IsControl) {
			respond400(c, errors.New("invalid tag path"))
			return
		}
		req.Tags[i] = p
	}
	slices.Sort(req.Tags)
	tagJSON, _ := json.Marshal(slices.Compact(req.Tags))
	removeJSON, _ := json.Marshal(req.RemoveIDs)

	db := h.db.WithContext(c.Request.Context())
	settings, err := loadOrCreateServerSettings(db)
	if err != nil {
		respond500(c, err)
		return
	}
	if len(req.Files) > maxPackFiles {
		respond400(c, fmt.Errorf("a pack cannot have more than %d files", maxPackFiles))
		return
	}
	var size int64
	files := make([]models.PackFile, len(req.Files))
	for i, f := range req.Files {
		if !validPackPath(f.Path) || models.IsArchiveKind(newImportSpec(lib.ID, user.ID, f.Path, f.ContentType).packageKind) ||
			f.Size < 0 || len(f.ContentType) > 255 || strings.ContainsFunc(f.ContentType, unicode.IsControl) {
			respond400(c, fmt.Errorf("invalid manifest entry: %q", f.Path))
			return
		}
		if f.Size > (1<<63-1)-size || (settings.MaxUploadBytes > 0 && f.Size > settings.MaxUploadBytes-size) {
			c.AbortWithStatusJSON(http.StatusRequestEntityTooLarge, gin.H{"error": msgUploadTooLarge})
			return
		}
		size += f.Size
		files[i] = models.PackFile{RelativePath: f.Path, SizeBytes: f.Size, ContentType: f.ContentType}
	}
	session := models.PackSession{
		LibraryID: lib.ID, UserID: user.ID, Status: models.UploadOpen,
		Name: req.Name, TagPaths: tagJSON, RemoveIDs: removeJSON,
		TargetAssetID: req.AssetID, BaseVersionID: req.BaseVersionID,
		ExpiresAt: time.Now().UTC().Add(uploadSessionTTL),
	}
	err = db.Transaction(func(tx *gorm.DB) error {
		retained, err := packRetained(tx, session, false)
		if err != nil {
			return err
		}
		if err := checkPackPaths(retained, files); err != nil {
			return err
		}
		if err := tx.Create(&session).Error; err != nil {
			return err
		}
		for i := range files {
			files[i].PackSessionID = session.ID
		}
		if len(files) != 0 {
			return tx.CreateInBatches(&files, 500).Error
		}
		return nil
	})
	if err != nil {
		respondPackError(c, err)
		return
	}
	ids := make([]uint, len(files))
	for i, f := range files {
		ids[i] = f.ID
	}
	c.JSON(http.StatusCreated, gin.H{"id": session.ID, "file_ids": ids})
}

func loadPack(tx *gorm.DB, id, libraryID, userID uint, lock string) (models.PackSession, error) {
	var session models.PackSession
	err := tx.Clauses(clause.Locking{Strength: lock}).
		Where("id = ? AND library_id = ? AND user_id = ?", id, libraryID, userID).First(&session).Error
	return session, err
}

func requireOpenPack(s models.PackSession) error {
	if s.Status != models.UploadOpen {
		return errConflictf("pack upload session is %s", s.Status)
	}
	if time.Now().After(s.ExpiresAt) {
		return errPackExpired
	}
	return nil
}

func (h *Handler) withPackFile(c *gin.Context, fn func(*gorm.DB, models.PackSession, *models.PackFile) error) error {
	id, ok := parseIDParam(c, "id")
	if !ok {
		return nil
	}
	fileID, ok := parseIDParam(c, "fileID")
	if !ok {
		return nil
	}
	return h.db.WithContext(c.Request.Context()).Transaction(func(tx *gorm.DB) error {
		s, err := loadPack(tx, id, getLibrary(c).ID, auth.GetUser(c).ID, "SHARE")
		if err != nil {
			return err
		}
		if err := requireOpenPack(s); err != nil {
			return err
		}
		var file models.PackFile
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND pack_session_id = ?", fileID, id).First(&file).Error; err != nil {
			return err
		}
		return fn(tx, s, &file)
	})
}

func (h *Handler) putPackFile(c *gin.Context) {
	if _, _, ok := h.uploadContext(c); !ok {
		return
	}
	var (
		pack models.PackSession
		file models.PackFile
	)
	err := h.withPackFile(c, func(_ *gorm.DB, s models.PackSession, f *models.PackFile) error {
		pack, file = s, *f
		if f.ObjectKey != "" {
			return nil
		}
		if f.SizeBytes >= packMultipartThreshold {
			return errBadRequestf("large files require a multipart upload")
		}
		if c.Request.ContentLength >= 0 && c.Request.ContentLength != f.SizeBytes {
			return errBadRequestf("file %q must contain %d bytes", f.RelativePath, f.SizeBytes)
		}
		return nil
	})
	if err == nil && !c.IsAborted() && file.ObjectKey == "" {
		err = h.storePackFile(c, pack, &file)
	}
	if err != nil {
		respondPackError(c, err)
		return
	}
	if !c.IsAborted() {
		c.Status(http.StatusNoContent)
	}
}

func (h *Handler) storePackFile(c *gin.Context, s models.PackSession, f *models.PackFile) error {
	body := http.MaxBytesReader(c.Writer, c.Request.Body, f.SizeBytes)
	key, size, err := h.storage.Put(c.Request.Context(), storage.Blobs, body, packObjectMeta(s, f))
	var limit *http.MaxBytesError
	if errors.As(err, &limit) || (err == nil && size != f.SizeBytes) {
		return errBadRequestf("file %q must contain %d bytes", f.RelativePath, f.SizeBytes)
	}
	if err != nil {
		return err
	}
	return h.withPackFile(c, func(tx *gorm.DB, _ models.PackSession, current *models.PackFile) error {
		if current.ObjectKey != "" {
			return nil
		}
		return tx.Model(current).Update("object_key", key).Error
	})
}

func packObjectMeta(s models.PackSession, f *models.PackFile) storage.ObjectMeta {
	return storage.ObjectMeta{Filename: path.Base(f.RelativePath), LibraryID: s.LibraryID, Kind: models.PackageKindCustom}
}

func (h *Handler) postPackFinalise(c *gin.Context) {
	lib, user, ok := h.uploadContext(c)
	if !ok {
		return
	}
	id, ok := parseIDParam(c, "id")
	if !ok {
		return
	}
	var result packResult
	err := h.db.WithContext(c.Request.Context()).Transaction(func(tx *gorm.DB) error {
		s, err := loadPack(tx, id, lib.ID, user.ID, "UPDATE")
		if err != nil {
			return err
		}
		if s.Status == models.UploadCompleted {
			result = packResult{AssetID: *s.AssetID, VersionID: *s.VersionID}
			return nil
		}
		if err := requireOpenPack(s); err != nil {
			return err
		}
		retained, err := packRetained(tx, s, true)
		if err != nil {
			return err
		}
		var staged []models.PackFile
		if err := tx.Where("pack_session_id = ?", id).Order("id").Find(&staged).Error; err != nil {
			return err
		}
		if err := checkPackPaths(retained, staged); err != nil {
			return err
		}
		for _, f := range staged {
			if f.ObjectKey == "" {
				return errBadRequestf("file %q has not finished uploading", f.RelativePath)
			}
		}
		result, err = h.commitPack(tx, s, retained, staged)
		if err != nil {
			return err
		}
		if err := uploads.CloseChildren(c.Request.Context(), tx, h.storage, s, models.UploadAborted); err != nil {
			return err
		}
		return tx.Model(&s).Updates(map[string]any{
			"status": models.UploadCompleted, "asset_id": result.AssetID, "version_id": result.VersionID,
		}).Error
	})
	if err != nil {
		respondPackError(c, err)
		return
	}
	c.JSON(http.StatusOK, result)
}

func (h *Handler) commitPack(tx *gorm.DB, s models.PackSession, retained []models.AssetFile, staged []models.PackFile) (packResult, error) {
	var result packResult
	asset := models.Asset{LibraryID: s.LibraryID, Name: s.Name, NeedsReview: true, CreatedByUserID: &s.UserID}
	if s.TargetAssetID == nil {
		if err := tx.Create(&asset).Error; err != nil {
			return result, err
		}
	} else {
		asset.ID = *s.TargetAssetID
	}
	version := models.AssetVersion{AssetID: asset.ID, PackageKind: models.PackageKindCustom, ImportDate: time.Now().UTC(), CreatedByUserID: &s.UserID}
	if err := tx.Create(&version).Error; err != nil {
		return result, err
	}
	files := retained
	for i := range files {
		files[i].ID = 0
		files[i].AssetVersionID = version.ID
		if files[i].PreviewStatus == preview.StatusProcessing {
			files[i].PreviewStatus = preview.StatusQueued
		}
	}
	for _, f := range staged {
		files = append(files, models.AssetFile{
			AssetVersionID: version.ID, RelativePath: f.RelativePath, SizeBytes: f.SizeBytes,
			ContentHash: f.ObjectKey, ObjectKey: f.ObjectKey, DetectedType: f.ContentType,
		})
	}
	if err := tx.CreateInBatches(&files, 500).Error; err != nil {
		return result, err
	}
	action := "asset.version.create"
	if s.TargetAssetID == nil {
		action = "asset.create"
		var paths []string
		if err := json.Unmarshal(s.TagPaths, &paths); err != nil {
			return result, err
		}
		for _, p := range paths {
			if _, _, err := tags.Attach(tx, s.LibraryID, &s.UserID, asset.ID, p); err != nil {
				return result, err
			}
		}
	}
	if err := audit.Write(tx, audit.Entry{
		LibraryID: &s.LibraryID, UserID: &s.UserID, ActionType: action, TargetType: "asset", TargetID: &asset.ID,
		Diff: audit.Created(map[string]any{"base_version_id": s.BaseVersionID, "version_id": version.ID, "file_count": len(files), "package_kind": version.PackageKind}),
	}); err != nil {
		return result, err
	}
	if _, err := ingest.ChooseCurrent(tx, asset.ID); err != nil {
		return result, err
	}
	imp := models.AssetImport{
		AssetID: asset.ID, AssetVersionID: &version.ID, Stage: ingest.StageUploaded, UpdatedAt: time.Now().UTC(),
	}
	if err := tx.Create(&imp).Error; err != nil {
		return result, err
	}
	if err := h.importPool.Enqueue(tx, ingest.Job{ImportID: imp.ID, LibraryID: s.LibraryID}); err != nil {
		return result, err
	}
	return packResult{AssetID: asset.ID, VersionID: version.ID}, nil
}
