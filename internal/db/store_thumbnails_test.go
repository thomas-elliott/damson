package db_test

import (
	"os"
	"testing"

	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/testdb"
)

func TestMigrate_StoreThumbnailsUseTheFirstGalleryImage(t *testing.T) {
	gdb := testdb.NewPostgres(t)
	if err := gdb.Create(&models.Library{ID: 1, Name: "lib"}).Error; err != nil {
		t.Fatal(err)
	}
	seed := func(name string, fromStore, gallery bool) uint {
		a := models.Asset{LibraryID: 1, Name: name, ThumbnailObjectKey: "current", ThumbnailFromStore: fromStore}
		if err := gdb.Create(&a).Error; err != nil {
			t.Fatal(err)
		}
		if gallery {
			if err := gdb.Create(&[]models.AssetImage{
				{AssetID: a.ID, SourceURL: "2", ObjectKey: "second", ContentType: "image/png", SortOrder: 1},
				{AssetID: a.ID, SourceURL: "1", ObjectKey: "first", ContentType: "image/jpeg"},
			}).Error; err != nil {
				t.Fatal(err)
			}
		}
		return a.ID
	}
	want := map[uint]string{
		seed("generated", false, true):   "first",
		seed("store cover", true, true):  "current",
		seed("no gallery", false, false): "current",
	}

	body, err := os.ReadFile("../../database/migrations/038_store_thumbnails.sql")
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := gdb.Exec(string(body)).Error; err != nil {
			t.Fatal(err)
		}
	}
	for id, key := range want {
		var a models.Asset
		if err := gdb.First(&a, id).Error; err != nil {
			t.Fatal(err)
		}
		if a.ThumbnailObjectKey != key || (key == "first" && !a.ThumbnailFromStore) {
			t.Errorf("%s: thumbnail %q from store %v, want %q", a.Name, a.ThumbnailObjectKey, a.ThumbnailFromStore, key)
		}
	}
}
