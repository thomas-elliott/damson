package thumbnail

import (
	"path/filepath"
	"strings"

	"github.com/thomas-elliott/damson/internal/imaging"
	"github.com/thomas-elliott/damson/internal/models"
)

const imageThumbnailScore = 3

var nonImageThumbnailExts = map[string]int{
	".wav": 1, ".mp3": 1, ".ogg": 1, ".oga": 1,
	".ttf": 1, ".otf": 1,
}

// PickCandidate returns the most promising cover file, favouring images and preview filenames.
func PickCandidate(files []models.AssetFile) *models.AssetFile {
	var best *models.AssetFile
	bestScore := 0
	for i := range files {
		f := &files[i]
		base := nonImageThumbnailExts[strings.ToLower(filepath.Ext(f.RelativePath))]
		if imaging.IsImage(f.RelativePath) {
			base = imageThumbnailScore
		}
		if base == 0 {
			continue
		}
		score := base
		name := strings.ToLower(f.RelativePath)
		if strings.Contains(name, "preview") || strings.Contains(name, "thumb") ||
			strings.Contains(name, "icon") || strings.Contains(name, "screenshot") {
			score += 2
		}
		if score > bestScore {
			bestScore = score
			best = f
		}
	}
	return best
}
