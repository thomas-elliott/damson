package metadata

import "testing"

func TestSourceRecord_DescribesLink(t *testing.T) {
	rec := SourceRecord{
		ListingURL: "https://assetstore.unity.com/packages/3d/castle-123",
		Metadata:   &Metadata{StoreID: "123"},
	}
	for link, want := range map[string]bool{
		"": true,
		"http://www.assetstore.unity.com/packages/3d/Castle-123/?aid=1#top": true,
		"https://assetstore.unity.com/packages/slug/123":                    true,
		"https://assetstore.unity.com/packages/3d/keep-9123":                false,
		"https://assetstore.unity.com/packages/3d/keep-456":                 false,
		"https://other.example/castle-123":                                  false,
	} {
		if got := rec.DescribesLink(link); got != want {
			t.Errorf("DescribesLink(%q) = %v, want %v", link, got, want)
		}
	}
}
