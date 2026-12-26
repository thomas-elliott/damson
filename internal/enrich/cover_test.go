package enrich

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"gorm.io/gorm"

	"github.com/thomas-elliott/damson/internal/metadata"
	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/storage"
)

const coverURL = "https://store.example/cover.png"

type noCoverFetcher struct{ pngFetcher }

func (f *noCoverFetcher) FetchImage(ctx context.Context, url string) ([]byte, string, error) {
	if url == coverURL {
		return nil, "", errors.New("gone")
	}
	return f.pngFetcher.FetchImage(ctx, url)
}

func coverDeps(t *testing.T, images ImageFetcher) (Deps, *models.Asset) {
	t.Helper()
	db := enrichTestDB(t)
	store, err := storage.NewLocalFS(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	asset := seedEnrichAsset(t, db, "Pack", false)
	setTestThumbnail(t, db, asset, "from-files", false)
	return Deps{DB: db, Storage: store, Images: images}, asset
}

func setTestThumbnail(t *testing.T, db *gorm.DB, asset *models.Asset, key string, fromStore bool) {
	t.Helper()
	if err := db.Model(&models.Asset{}).Where("id = ?", asset.ID).Updates(map[string]any{
		"thumbnail_object_key": key, "thumbnail_from_store": fromStore,
	}).Error; err != nil {
		t.Fatal(err)
	}
	asset.ThumbnailObjectKey, asset.ThumbnailFromStore = key, fromStore
}

func TestApply_StoreCoverReplacesAGeneratedThumbnail(t *testing.T) {
	deps, asset := coverDeps(t, &pngFetcher{})
	res, err := Apply(context.Background(), deps, asset, &metadata.Metadata{CoverURL: coverURL}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	var got models.Asset
	deps.DB.First(&got, asset.ID)
	if !got.ThumbnailFromStore || got.ThumbnailObjectKey == "from-files" || len(res.Conflicts) != 0 {
		t.Fatalf("thumbnail %q from store %v, conflicts %v: want the store's cover, unasked",
			got.ThumbnailObjectKey, got.ThumbnailFromStore, res.Conflicts)
	}
}

func TestApply_KeepsTheThumbnail(t *testing.T) {
	for name, tc := range map[string]struct {
		fromStore bool
		meta      metadata.Metadata
	}{
		"another store cover":                  {true, metadata.Metadata{CoverURL: coverURL}},
		"generic answer after a store failure": {false, metadata.Metadata{CoverURL: coverURL, StoreLookupFailed: true}},
	} {
		t.Run(name, func(t *testing.T) {
			deps, asset := coverDeps(t, &pngFetcher{})
			setTestThumbnail(t, deps.DB, asset, "current", tc.fromStore)
			res, err := Apply(context.Background(), deps, asset, &tc.meta, Options{})
			if err != nil {
				t.Fatal(err)
			}
			if asset.ThumbnailObjectKey != "current" || !slices.Contains(ConflictFields(res.Conflicts), "thumbnail") {
				t.Fatalf("thumbnail %q, conflicts %v: want it kept and reported", asset.ThumbnailObjectKey, res.Conflicts)
			}
		})
	}
}

func TestApply_GalleryStandsInUntilTheCoverArrives(t *testing.T) {
	deps, asset := coverDeps(t, &noCoverFetcher{})
	ctx := context.Background()
	meta := &metadata.Metadata{CoverURL: coverURL, ImageURLs: []string{"https://store.example/1.png"}}
	if _, err := Apply(ctx, deps, asset, meta, Options{}); err != nil {
		t.Fatal(err)
	}
	var img models.AssetImage
	if err := deps.DB.Where("asset_id = ?", asset.ID).First(&img).Error; err != nil {
		t.Fatal(err)
	}
	if asset.ThumbnailObjectKey != img.ObjectKey || !asset.ThumbnailFromStore {
		t.Fatalf("thumbnail %q, want the gallery image %q", asset.ThumbnailObjectKey, img.ObjectKey)
	}

	blob, err := json.Marshal(metadata.SourceRecord{Matched: true, Metadata: meta})
	if err != nil {
		t.Fatal(err)
	}
	asset.SourceMetadataJSON = blob
	deps.Images = &pngFetcher{calls: []string{"offset"}}
	if _, err := Apply(ctx, deps, asset, meta, Options{Refresh: true}); err != nil {
		t.Fatal(err)
	}
	if asset.ThumbnailObjectKey == img.ObjectKey {
		t.Fatal("the refresh kept the stand-in, want the cover")
	}
	res, err := Apply(ctx, deps, asset, meta, Options{Refresh: true})
	if err != nil || len(res.Applied) != 0 {
		t.Fatalf("second refresh applied %v (%v), want nothing", res.Applied, err)
	}
}

func setTestRecord(t *testing.T, asset *models.Asset, listing string, meta *metadata.Metadata) {
	t.Helper()
	blob, err := json.Marshal(metadata.SourceRecord{ListingURL: listing, Matched: true, Metadata: meta})
	if err != nil {
		t.Fatal(err)
	}
	asset.SourceMetadataJSON = blob
}

func TestApply_ACoverThatIsAlsoAGalleryImageIsStillTheCover(t *testing.T) {
	deps, asset := coverDeps(t, &pngFetcher{})
	ctx := context.Background()
	if err := deps.DB.Create(&models.AssetImage{AssetID: asset.ID, SourceURL: coverURL, ObjectKey: "cover"}).Error; err != nil {
		t.Fatal(err)
	}
	setTestThumbnail(t, deps.DB, asset, "cover", true)
	res, err := Apply(ctx, deps, asset, &metadata.Metadata{CoverURL: "https://store.example/other.png"}, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if asset.ThumbnailObjectKey != "cover" || !slices.Contains(ConflictFields(res.Conflicts), "thumbnail") {
		t.Fatalf("thumbnail %q, conflicts %v: want the cover kept and reported", asset.ThumbnailObjectKey, res.Conflicts)
	}
}

func TestApply_GenericAnswerKeepsTheThumbnailWithAGalleryStored(t *testing.T) {
	deps, asset := coverDeps(t, &pngFetcher{})
	img := models.AssetImage{AssetID: asset.ID, SourceURL: "https://store.example/1.png", ObjectKey: "gallery"}
	if err := deps.DB.Create(&img).Error; err != nil {
		t.Fatal(err)
	}
	meta := &metadata.Metadata{CoverURL: coverURL, ImageURLs: []string{img.SourceURL}, StoreLookupFailed: true}
	res, err := Apply(context.Background(), deps, asset, meta, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if asset.ThumbnailObjectKey != "from-files" || slices.Contains(res.Applied, "thumbnail") {
		t.Fatalf("thumbnail %q, applied %v: want it kept", asset.ThumbnailObjectKey, res.Applied)
	}
}

func TestApply_GalleryOfAnEarlierMatchIsNotUsed(t *testing.T) {
	deps, asset := coverDeps(t, &noCoverFetcher{})
	if err := deps.DB.Create(&models.AssetImage{AssetID: asset.ID, SourceURL: "https://store.example/old.png", ObjectKey: "old"}).Error; err != nil {
		t.Fatal(err)
	}
	meta := &metadata.Metadata{CoverURL: coverURL, ImageURLs: []string{"https://store.example/new.png"}}
	if _, err := Apply(context.Background(), deps, asset, meta, Options{}); err != nil {
		t.Fatal(err)
	}
	if asset.ThumbnailObjectKey == "old" || !asset.ThumbnailStandIn {
		t.Fatalf("thumbnail %q stand-in %v, want the new listing's image", asset.ThumbnailObjectKey, asset.ThumbnailStandIn)
	}
}

func TestSaveRecord_AFailedCoverIsTriedAgain(t *testing.T) {
	deps, asset := coverDeps(t, &noCoverFetcher{})
	ctx := context.Background()
	setTestThumbnail(t, deps.DB, asset, "old-cover", true)
	setTestRecord(t, asset, "", &metadata.Metadata{CoverURL: "https://store.example/old.png"})
	meta := &metadata.Metadata{CoverURL: coverURL}
	for _, images := range []ImageFetcher{&noCoverFetcher{}, &pngFetcher{}} {
		deps.Images = images
		p, err := Prepare(ctx, deps, asset, meta, Options{Refresh: true})
		if err != nil {
			t.Fatal(err)
		}
		if err := deps.DB.Transaction(func(tx *gorm.DB) error {
			res, err := p.Write(tx)
			if err != nil {
				return err
			}
			return p.SaveRecord(tx, "", res.Applied, ConflictFields(res.Conflicts))
		}); err != nil {
			t.Fatal(err)
		}
	}
	if asset.ThumbnailObjectKey == "old-cover" {
		t.Fatal("the second refresh kept the old cover, want the new one")
	}
}

func TestApply_RefreshNeedsReviewOnlyWhenAStoreCoverChanges(t *testing.T) {
	for name, tc := range map[string]struct{ fromStore, want bool }{
		"generated thumbnail": {false, false},
		"store cover":         {true, true},
	} {
		t.Run(name, func(t *testing.T) {
			deps, asset := coverDeps(t, &pngFetcher{})
			setTestThumbnail(t, deps.DB, asset, "current", tc.fromStore)
			if err := deps.DB.Model(asset).Update("needs_review", false).Error; err != nil {
				t.Fatal(err)
			}
			res, err := Apply(context.Background(), deps, asset, &metadata.Metadata{CoverURL: coverURL}, Options{Refresh: true})
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Contains(res.Applied, "thumbnail") || asset.NeedsReview != tc.want {
				t.Fatalf("applied %v, needs review %v, want %v", res.Applied, asset.NeedsReview, tc.want)
			}
		})
	}
}

func TestStoreCover_OnlyFromTheListingTheLinkNames(t *testing.T) {
	deps, asset := coverDeps(t, &pngFetcher{})
	setTestRecord(t, asset, "https://store.example/a", &metadata.Metadata{CoverURL: coverURL})
	for link, want := range map[string]bool{"": true, "https://store.example/a": true, "https://store.example/b": false} {
		asset.SourceURL = link
		cover, err := StoreCover(context.Background(), deps, asset)
		if err != nil || (cover != nil) != want {
			t.Errorf("link %q: cover %v (%v), want one: %v", link, cover, err, want)
		}
	}
}
