package metadata

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// SourceRecord is the shape persisted to Asset.SourceMetadataJSON: the
// normalised metadata (which carries its own raw payload), provenance, and any
// stored search candidates. Shared by the manual fetch handler and the import
// auto-enrichment stage so both write the same envelope.
type SourceRecord struct {
	Store      string      `json:"store,omitempty"`
	ListingURL string      `json:"listing_url,omitempty"`
	FetchedAt  time.Time   `json:"fetched_at"`
	Confidence float64     `json:"match_confidence,omitempty"`
	Matched    bool        `json:"matched"`
	Metadata   *Metadata   `json:"metadata,omitempty"`
	Candidates []Candidate `json:"candidates,omitempty"`
}

// DescribesLink reports whether the record is of the listing at link. A record
// describes a blank link, since an automatic match doesn't set one. Scheme,
// host prefix "www.", query, fragment, case and trailing slashes are ignored,
// and a link ending in the record's store id matches whatever its slug.
func (r *SourceRecord) DescribesLink(link string) bool {
	if link == "" {
		return true
	}
	got := comparableLink(link)
	if got == comparableLink(r.ListingURL) {
		return true
	}
	if r.Metadata == nil || r.Metadata.StoreID == "" {
		return false
	}
	recordHost, _, _ := strings.Cut(comparableLink(r.ListingURL), "/")
	host, _, _ := strings.Cut(got, "/")
	id := strings.ToLower(r.Metadata.StoreID)
	return host == recordHost && (strings.HasSuffix(got, "-"+id) || strings.HasSuffix(got, "/"+id))
}

func comparableLink(link string) string {
	link = strings.ToLower(strings.TrimSpace(link))
	if i := strings.IndexAny(link, "?#"); i >= 0 {
		link = link[:i]
	}
	link = strings.TrimPrefix(strings.TrimPrefix(link, "https://"), "http://")
	return strings.TrimRight(strings.TrimPrefix(link, "www."), "/")
}

// FetchImage retrieves a cover/preview image with the SSRF-guarded client and
// returns its bytes and content type. Callers must validate the bytes decode
// as an image before storing (the thumbnail generator does this).
func (r *Registry) FetchImage(ctx context.Context, rawURL string) ([]byte, string, error) {
	resp, err := r.client.Get(ctx, rawURL, nil)
	if err != nil {
		return nil, "", err
	}
	if resp.StatusCode >= 400 {
		return nil, "", fmt.Errorf("metadata: image fetch %s: status %d", rawURL, resp.StatusCode)
	}
	return resp.Body, resp.ContentType, nil
}
