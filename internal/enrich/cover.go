package enrich

import (
	"bytes"
	"context"
	"log/slog"

	"gorm.io/gorm"

	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/thumbnail"
)

// Cover is a store image to use as an asset's thumbnail.
type Cover struct {
	thumbnail.Result
	// StandIn marks a gallery image used until the listing's cover can be
	// fetched. A later lookup may replace it without asking.
	StandIn bool
}

// StoreCover returns the store image an asset should use as its thumbnail in
// place of the one it has: the cover of the listing it was last matched to,
// else that listing's first stored gallery image. It returns nil when the
// asset already has the best one, when there is none, or when the asset's
// store link now names a different listing.
func StoreCover(ctx context.Context, deps Deps, asset *models.Asset) (*Cover, error) {
	rec := SourceRecordOf(asset)
	if hasStoreCover(asset) || rec == nil || rec.Metadata.StoreLookupFailed || !rec.DescribesLink(asset.SourceURL) {
		return nil, nil
	}
	cover := fetchCover(ctx, deps, rec.Metadata.CoverURL)
	if cover == nil {
		var err error
		if cover, err = galleryCover(ctx, deps.DB, asset.ID, rec.Metadata.ImageURLs, nil); err != nil {
			return nil, err
		}
	}
	if cover == nil || (cover.StandIn && showsStoreImage(asset, cover)) {
		return nil, nil
	}
	return cover, nil
}

func hasStoreCover(asset *models.Asset) bool {
	return asset.ThumbnailObjectKey != "" && asset.ThumbnailFromStore && !asset.ThumbnailStandIn
}

func showsStoreImage(asset *models.Asset, cover *Cover) bool {
	return asset.ThumbnailFromStore && asset.ThumbnailObjectKey == cover.ObjectKey
}

func galleryCover(ctx context.Context, db *gorm.DB, assetID uint, listed []string, added []models.AssetImage) (*Cover, error) {
	if len(listed) == 0 {
		return nil, nil
	}
	var images []models.AssetImage
	if err := db.WithContext(ctx).Where("asset_id = ? AND source_url IN ?", assetID, listed).
		Order("sort_order, id").Limit(1).Find(&images).Error; err != nil {
		return nil, err
	}
	images = append(images, added...)
	if len(images) == 0 {
		return nil, nil
	}
	return &Cover{
		Result:  thumbnail.Result{ObjectKey: images[0].ObjectKey, ContentType: images[0].ContentType},
		StandIn: true,
	}, nil
}

func fetchCover(ctx context.Context, deps Deps, coverURL string) *Cover {
	if coverURL == "" || deps.Storage == nil || deps.Images == nil {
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
	return &Cover{Result: res}
}
