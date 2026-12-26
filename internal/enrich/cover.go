package enrich

import (
	"bytes"
	"context"
	"log/slog"

	"gorm.io/gorm"

	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/thumbnail"
)

// StoreCover returns the store image an asset should use as its thumbnail in
// place of the one it has: the cover of the listing it was last matched to,
// else its first gallery image. It returns nil when the asset already has the
// store's cover, or there is no store image to use.
func StoreCover(ctx context.Context, deps Deps, asset *models.Asset) (*thumbnail.Result, error) {
	hasCover, err := hasStoreCover(ctx, deps.DB, asset)
	if err != nil || hasCover {
		return nil, err
	}
	if rec := SourceRecordOf(asset); rec != nil && rec.Metadata.CoverURL != "" && !rec.Metadata.StoreLookupFailed {
		if cover := fetchCover(ctx, deps, rec.Metadata.CoverURL); cover != nil {
			if asset.ThumbnailFromStore && cover.ObjectKey == asset.ThumbnailObjectKey {
				return nil, nil
			}
			return cover, nil
		}
	}
	if asset.ThumbnailFromStore {
		return nil, nil
	}
	return galleryCover(ctx, deps.DB, asset.ID, nil)
}

func hasStoreCover(ctx context.Context, db *gorm.DB, asset *models.Asset) (bool, error) {
	if asset.ThumbnailObjectKey == "" || !asset.ThumbnailFromStore {
		return false, nil
	}
	var standIns int64
	err := db.WithContext(ctx).Model(&models.AssetImage{}).
		Where("asset_id = ? AND object_key = ?", asset.ID, asset.ThumbnailObjectKey).Count(&standIns).Error
	return standIns == 0, err
}

func galleryCover(ctx context.Context, db *gorm.DB, assetID uint, added []models.AssetImage) (*thumbnail.Result, error) {
	var images []models.AssetImage
	if err := db.WithContext(ctx).Where("asset_id = ?", assetID).
		Order("sort_order, id").Limit(1).Find(&images).Error; err != nil {
		return nil, err
	}
	images = append(images, added...)
	if len(images) == 0 {
		return nil, nil
	}
	return &thumbnail.Result{ObjectKey: images[0].ObjectKey, ContentType: images[0].ContentType}, nil
}

// fetchCover downloads a listing's cover and stores it as a thumbnail through
// the raster pipeline, whose decode and re-encode refuse a body that is not an
// image. It returns nil when there is no usable cover.
func fetchCover(ctx context.Context, deps Deps, coverURL string) *thumbnail.Result {
	if deps.Storage == nil || deps.Images == nil {
		return nil
	}
	imgBytes, contentType, err := deps.Images.FetchImage(ctx, coverURL)
	if err != nil {
		slog.Warn("enrich: fetch cover", "err", err, "url", coverURL)
		return nil
	}
	gen := &thumbnail.Generator{Storage: deps.Storage}
	res, err := gen.Generate(ctx, thumbnail.Input{
		Reader:      bytes.NewReader(imgBytes),
		Size:        int64(len(imgBytes)),
		Filename:    "cover",
		ContentType: contentType,
	}, thumbnail.Toggles{Raster: true})
	if err != nil {
		slog.Warn("enrich: render cover", "err", err, "url", coverURL)
		return nil
	}
	if res.ObjectKey == "" {
		return nil
	}
	return &res
}
