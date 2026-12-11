package uploads

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/storage"
)

// ClosePack releases the manifest's staged references and closes its children.
// The caller holds the pack row lock.
func ClosePack(ctx context.Context, tx *gorm.DB, store storage.Service, pack models.PackSession, status string) error {
	if err := CloseChildren(ctx, tx, store, pack, status); err != nil {
		return err
	}
	return tx.Model(&pack).Update("status", status).Error
}

// CloseChildren aborts the pack's open multipart uploads and gives them
// status. One that will not abort stays open for the next sweep. The caller
// holds the pack row lock.
func CloseChildren(ctx context.Context, tx *gorm.DB, store storage.Service, pack models.PackSession, status string) error {
	var children []models.UploadSession
	if err := tx.Joins("JOIN pack_files ON pack_files.id = upload_sessions.pack_file_id").
		Where("pack_files.pack_session_id = ? AND upload_sessions.library_id = ? AND upload_sessions.status = ?",
			pack.ID, pack.LibraryID, models.UploadOpen).Find(&children).Error; err != nil {
		return err
	}
	for _, child := range children {
		up, err := store.ResumeMultipart(ctx, storage.Blobs, child.Sha256, child.BackendUploadID)
		if err == nil {
			err = up.Abort(ctx)
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			slog.Warn("could not abort pack multipart; will retry", "upload_id", child.ID, "err", err)
			continue
		}
		if err := tx.Model(&child).Update("status", status).Error; err != nil {
			return err
		}
	}
	return nil
}

func sweepPacks(ctx context.Context, db *gorm.DB, store storage.Service, now time.Time) error {
	q := db.WithContext(ctx)
	var ids []uint
	if err := q.Model(&models.PackSession{}).
		Where("status = ? AND expires_at < ?", models.UploadOpen, now).
		Or("status IN ? AND EXISTS (SELECT 1 FROM pack_files f JOIN upload_sessions u ON u.pack_file_id = f.id WHERE f.pack_session_id = pack_sessions.id AND u.status = ?)",
			[]string{models.UploadAborted, models.UploadExpired, models.UploadCompleted}, models.UploadOpen).Pluck("id", &ids).Error; err != nil {
		return err
	}
	var errs []error
	for _, id := range ids {
		err := q.Transaction(func(tx *gorm.DB) error {
			var pack models.PackSession
			err := tx.Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
				First(&pack, id).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			switch {
			case pack.Status == models.UploadOpen && pack.ExpiresAt.Before(now):
				return ClosePack(ctx, tx, store, pack, models.UploadExpired)
			case pack.Status == models.UploadAborted || pack.Status == models.UploadExpired:
				return ClosePack(ctx, tx, store, pack, pack.Status)
			case pack.Status == models.UploadCompleted:
				return CloseChildren(ctx, tx, store, pack, models.UploadAborted)
			default:
				return nil
			}
		})
		if err != nil {
			slog.Warn("upload janitor: could not close pack", "pack_id", id, "err", err)
			errs = append(errs, err)
		}
	}
	errs = append(errs, q.Where("expires_at < ?", now).Delete(&models.PackDownloadTicket{}).Error)
	return errors.Join(errs...)
}
