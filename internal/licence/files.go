package licence

import (
	"context"
	"encoding/json"
	"io"
	"path"
	"slices"
	"strings"
	"unicode/utf16"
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
	const limit = 128 << 10
	data, err := io.ReadAll(io.LimitReader(blob, limit))
	if err != nil {
		return nil, err
	}
	text, ok := decodeLicenceText(data, len(data) == limit)
	if !ok {
		return nil, nil
	}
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

func decodeLicenceText(data []byte, truncated bool) (string, bool) {
	switch {
	case len(data) >= 2 && data[0] == 0xFF && data[1] == 0xFE:
		return decodeUTF16(data[2:], func(b []byte) uint16 { return uint16(b[0]) | uint16(b[1])<<8 }), true
	case len(data) >= 2 && data[0] == 0xFE && data[1] == 0xFF:
		return decodeUTF16(data[2:], func(b []byte) uint16 { return uint16(b[0])<<8 | uint16(b[1]) }), true
	}
	if truncated {
		data = trimPartialRune(data)
	}
	if slices.Contains(data, 0) {
		return "", false
	}
	if utf8.Valid(data) {
		return strings.TrimPrefix(string(data), "\uFEFF"), true
	}
	runes := make([]rune, len(data))
	for i, b := range data {
		runes[i] = rune(b)
	}
	return string(runes), true
}

func decodeUTF16(data []byte, unit func([]byte) uint16) string {
	units := make([]uint16, 0, len(data)/2)
	for i := 0; i+1 < len(data); i += 2 {
		units = append(units, unit(data[i:i+2]))
	}
	if n := len(units); n > 0 && units[n-1] >= 0xD800 && units[n-1] < 0xDC00 {
		units = units[:n-1]
	}
	return strings.ReplaceAll(string(utf16.Decode(units)), "\x00", "")
}

func trimPartialRune(data []byte) []byte {
	for i := 1; i <= utf8.UTFMax && i <= len(data); i++ {
		if !utf8.RuneStart(data[len(data)-i]) {
			continue
		}
		if r, _ := utf8.DecodeRune(data[len(data)-i:]); r == utf8.RuneError && !utf8.FullRune(data[len(data)-i:]) {
			return data[:len(data)-i]
		}
		break
	}
	return data
}
