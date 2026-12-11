package licence

import (
	"context"
	"encoding/json"
	"io"
	"path"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/thomas-elliott/damson/internal/models"
	"github.com/thomas-elliott/damson/internal/storage"
)

// DetectFile detects the licence in the shallowest recognised licence file.
func DetectFile(ctx context.Context, store storage.Service, files []models.AssetFile) (*models.Licence, error) {
	names := []string{"LICENSE", "LICENSE.MD", "LICENSE.TXT", "COPYING", "COPYING.LESSER", "UNLICENSE"}
	var best *models.AssetFile
	for i := range files {
		f := &files[i]
		if slices.Contains(names, strings.ToUpper(path.Base(f.RelativePath))) &&
			(best == nil || strings.Count(f.RelativePath, "/") < strings.Count(best.RelativePath, "/")) {
			best = f
		}
	}
	if best == nil {
		return nil, nil
	}
	blob, err := store.Get(ctx, storage.Blobs, best.ObjectKey)
	if err != nil {
		return nil, err
	}
	defer blob.Close()
	data, err := io.ReadAll(io.LimitReader(blob, 128<<10))
	if err != nil {
		return nil, err
	}
	if !utf8.Valid(data) || strings.ContainsRune(string(data), 0) {
		return nil, nil
	}
	text := string(data)
	det := Detect(text)
	attrs, err := json.Marshal(det.Attributes)
	if err != nil {
		return nil, err
	}
	return &models.Licence{
		DetectedType: det.DetectedType, DetectionConfidence: det.DetectionConfidence,
		CanonicalDiff: det.CanonicalDiff, OriginalText: text, AttributesJSON: attrs,
	}, nil
}
