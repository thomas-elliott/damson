package db_test

import (
	"encoding/json"
	"os"
	"testing"

	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/testdb"
)

func TestMigrate_StoreThumbnailsUseTheMatchedListingsFirstImage(t *testing.T) {
	gdb := testdb.NewPostgres(t)
	if err := gdb.Create(&models.Library{ID: 1, Name: "lib"}).Error; err != nil {
		t.Fatal(err)
	}
	const listing = "https://store.example/packages/castle-123"
	const record = `{"listing_url":"` + listing + `","matched":true,"metadata":{"store_id":"123","image_urls":["2","1"]}}`
	want := map[uint]string{}
	for _, tc := range []struct {
		name, link, record string
		fromStore          bool
		images             []string
		want               string
	}{
		{"auto-matched", "", record, false, []string{"old", "1", "2"}, "key-1"},
		{"same link", "http://www.store.example/packages/Castle-123/?x=1", record, false, []string{"1"}, "key-1"},
		{"same store id", "https://store.example/packages/slug/123", record, false, []string{"1"}, "key-1"},
		{"link changed since", "https://store.example/packages/keep-9123", record, false, []string{"1"}, "current"},
		{"only an earlier match's images", listing, record, false, []string{"old"}, "current"},
		{"store cover", listing, record, true, []string{"1"}, "current"},
		{"never matched", "", `{"matched":false}`, false, []string{"1"}, "current"},
	} {
		a := models.Asset{LibraryID: 1, Name: tc.name, SourceURL: tc.link, SourceMetadataJSON: json.RawMessage(tc.record),
			ThumbnailObjectKey: "current", ThumbnailFromStore: tc.fromStore}
		if err := gdb.Create(&a).Error; err != nil {
			t.Fatal(err)
		}
		for i, u := range tc.images {
			if err := gdb.Create(&models.AssetImage{AssetID: a.ID, SourceURL: u, ObjectKey: "key-" + u, SortOrder: i}).Error; err != nil {
				t.Fatal(err)
			}
		}
		want[a.ID] = tc.want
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
		if a.ThumbnailObjectKey != key || a.ThumbnailStandIn != (key != "current") {
			t.Errorf("%s: thumbnail %q stand-in %v, want %q", a.Name, a.ThumbnailObjectKey, a.ThumbnailStandIn, key)
		}
	}
}
