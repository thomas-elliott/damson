package preview

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"gorm.io/gorm"

	"github.com/thomas-elliott/damson/internal/imaging"
	"github.com/thomas-elliott/damson/internal/models"
)

// Job is the unit of work for the preview pool: a version to (re)process, and
// optionally a single file within it (file-level requeue). FileID == 0 means
// every queued file in the version.
type Job struct {
	LibraryID uint
	VersionID uint
	FileID    uint
}

// maxInterruptions is how many times the server may stop while a file's
// preview renders before the file is marked failed rather than queued again.
const maxInterruptions = 2

// interruptedReason is the reason a file fails at maxInterruptions.
var interruptedReason = fmt.Sprintf("the server stopped %d times while rendering it", maxInterruptions)

// ResumeInFlight recovers preview work interrupted by a crash. A file stuck in
// 'processing' was rendering when the server died, since a clean shutdown
// puts the file it cuts short back to 'queued' itself. The file goes back to
// 'queued', or to 'failed' with interruptedReason once that has happened
// maxInterruptions times, so a file that runs the server out of memory stops
// being retried. Each file failed so is logged. Then every
// version with queued files is re-enqueued through enq. ProcessVersion is
// idempotent — content-addressed derivatives mean a re-run is cheap and safe;
// the River enqueuer additionally dedupes so this is safe to run every boot.
func ResumeInFlight(ctx context.Context, db *gorm.DB, enq Enqueuer) (int, error) {
	// Each SET expression reads the row as it was, before this update.
	var interrupted []struct {
		ID            uint
		RelativePath  string
		PreviewStatus string
	}
	if err := db.WithContext(ctx).Raw(`UPDATE asset_files
		SET preview_interruptions = preview_interruptions + 1,
		    preview_status = CASE WHEN preview_interruptions + 1 >= ? THEN ? ELSE ? END,
		    preview_error = CASE WHEN preview_interruptions + 1 >= ? THEN ? ELSE preview_error END,
		    preview_updated_at = ?
		WHERE preview_status = ?
		RETURNING id, relative_path, preview_status`,
		maxInterruptions, StatusFailed, StatusQueued,
		maxInterruptions, interruptedReason,
		time.Now().UTC(), StatusProcessing).Scan(&interrupted).Error; err != nil {
		return 0, err
	}
	for _, f := range interrupted {
		if f.PreviewStatus != StatusFailed {
			continue
		}
		slog.Warn("preview: failed after the server stopped while rendering it",
			"file_id", f.ID, "path", f.RelativePath, "times", maxInterruptions)
	}

	type ref struct {
		VersionID uint
		LibraryID uint
	}
	var refs []ref
	err := db.WithContext(ctx).
		Table("asset_files AS f").
		Joins("JOIN asset_versions v ON v.id = f.asset_version_id").
		Joins("JOIN assets a ON a.id = v.asset_id").
		Where("f.preview_status = ?", StatusQueued).
		Group("v.id, a.library_id").
		Select("v.id AS version_id, a.library_id AS library_id").
		Scan(&refs).Error
	if err != nil {
		return 0, err
	}
	for _, r := range refs {
		if err := enq.Enqueue(db.WithContext(ctx), Job{LibraryID: r.LibraryID, VersionID: r.VersionID}); err != nil {
			return 0, err
		}
	}
	return len(refs), nil
}

// QueueNewlySupported queues the files an earlier build marked unsupported
// that a renderer now exists for, such as the tier-2 image formats, in
// libraries with previews on. Run it before ResumeInFlight, which enqueues
// them. Once queued a file is no longer unsupported, so a second run finds
// nothing.
func QueueNewlySupported(ctx context.Context, db *gorm.DB) (int, error) {
	// The extensions classify renders, as a Postgres regex: \.(svg|psd|...)$.
	// They are letters and digits, so none needs escaping.
	var exts []string
	for _, ext := range append([]string{".svg"}, imaging.ConvertedExtensions()...) {
		exts = append(exts, strings.TrimPrefix(ext, "."))
	}
	pattern := `\.(` + strings.Join(exts, "|") + `)$`

	previewsOn := db.Table("asset_versions AS v").
		Joins("JOIN assets a ON a.id = v.asset_id").
		Joins("LEFT JOIN library_settings s ON s.library_id = a.library_id").
		Where("COALESCE(s.previews_enabled, true)").
		Select("v.id")
	res := db.WithContext(ctx).Model(&models.AssetFile{}).
		Where("preview_status = ? AND lower(relative_path) ~ ?", StatusUnsupported, pattern).
		Where("asset_version_id IN (?)", previewsOn).
		Updates(map[string]any{"preview_status": StatusQueued, "preview_updated_at": time.Now().UTC()})
	return int(res.RowsAffected), res.Error
}
