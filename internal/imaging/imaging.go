// Package imaging decodes the raster images Damson renders, for both the grid
// thumbnail and the per-file preview, so the two agree on which files are
// images. Every decode is refused above its format's pixel ceiling, judged
// from the image's header before its pixels are allocated. Pure Go: no cgo,
// no external binary.
package imaging

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	_ "image/gif" // gif decode registration
	_ "image/jpeg"
	_ "image/png"
	"io"
	"math"
	"path/filepath"
	"slices"
	"strings"

	"github.com/blezek/tga"
	"github.com/mdouchement/hdr"
	"github.com/mdouchement/hdr/codec/rgbe"
	"github.com/mrjoshuak/go-openexr/exr"
	"github.com/oov/psd"
	_ "golang.org/x/image/bmp" // bmp decode registration
	_ "golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
)

// MaxPixels is the decompression-bomb ceiling for an 8-bit image: an image
// declaring more pixels than this is not decoded, and gets the placeholder.
// Formats that decode to float pixels have a lower ceiling.
const MaxPixels = 100 * 1000 * 1000

// ErrTooLarge reports an image over its format's ceiling or the memory
// budget, or an EXR file over exrMaxBytes.
var ErrTooLarge = errors.New("image exceeds the pixel ceiling")

// codec decodes one format that is chosen by extension rather than sniffed:
// TGA has no magic bytes, and the others are kept off image.Decode so a new
// format never changes what an existing file sniffs as. header reads only
// what it needs to report the size.
type codec struct {
	header    func(io.Reader) (header, error)
	decode    func(io.Reader) (image.Image, error)
	maxPixels int64
}

// header is what an image's header says about the decode to come.
type header struct {
	width, height int
	// imageBytes is the size of one pixel of the decoded image, which lives
	// until the image is scaled.
	imageBytes int64
	// transientBytes, per pixel, is what the decoder holds beside the image
	// and lets go of before the decode returns, such as the file's bytes.
	transientBytes int64
}

var byExtension = map[string]codec{
	".psd": {psdHeader, psdDecode, MaxPixels},
	".tga": {tgaHeader, tga.Decode, MaxPixels},
	// Float RGB plus the 8-bit result is 16 bytes a pixel, four times an
	// 8-bit decode, so a quarter of the ceiling holds memory level.
	".hdr": {hdrHeader, hdrDecode, MaxPixels / 4},
}

// EXR is decoded by decodeEXR rather than a codec: it is read through a
// ReaderAt, so the whole file is in memory before its header can be read.
const exrExtension = ".exr"

// exrMaxBytes caps the EXR file held in memory. It fits a 4-channel float
// image at exrMaxPixels.
const exrMaxBytes = 384 << 20

// exrMaxPixels is the EXR ceiling. Float RGBA plus the 8-bit result is 20
// bytes a pixel, five times an 8-bit decode, so a fifth holds memory level.
const exrMaxPixels = MaxPixels / 5

// sniffed lists the formats decoded through image.Decode's registry.
var sniffed = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true,
	".bmp": true, ".tif": true, ".tiff": true,
}

// browserNative lists the formats a browser shows as they are.
var browserNative = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".webp": true,
}

// IsImage reports whether filename names a raster format Decode handles.
func IsImage(filename string) bool {
	ext := extension(filename)
	_, ok := byExtension[ext]
	return ok || sniffed[ext] || ext == exrExtension
}

// NeedsConversion reports whether filename is an image a browser cannot show
// as it is, so it needs a rendered preview.
func NeedsConversion(filename string) bool {
	return IsImage(filename) && !browserNative[extension(filename)]
}

// ConvertedExtensions lists, sorted, the extensions NeedsConversion accepts.
func ConvertedExtensions() []string {
	exts := []string{exrExtension}
	for ext := range byExtension {
		exts = append(exts, ext)
	}
	for ext := range sniffed {
		if !browserNative[ext] {
			exts = append(exts, ext)
		}
	}
	slices.Sort(exts)
	return exts
}

func extension(filename string) string {
	return strings.ToLower(filepath.Ext(filename))
}

// DecodeScaled reads an image and returns it with its format name, scaled
// down so its longer edge is at most maxEdge. A smaller image is returned as
// it is. The format comes from filename's extension where the extension needs
// its own decoder, and is sniffed otherwise.
//
// The header is read first, so an image over its ceiling returns ErrTooLarge
// without its pixels ever being allocated. The decode and the scale then wait
// for their share of the process's memory budget (SetMemoryBudget), and
// return ErrTooLarge when they would need more than all of it. Only the
// scaled image outlives the call, so the share is released on return.
func DecodeScaled(ctx context.Context, r io.Reader, filename string, maxEdge int) (image.Image, string, error) {
	b := budget.Load()
	if extension(filename) == exrExtension {
		// An EXR file is held whole before its header can be read, so its
		// size is unknown until then: it takes the whole budget.
		if err := b.sem.Acquire(ctx, b.size); err != nil {
			return nil, "", err
		}
		defer b.sem.Release(b.size)
		img, err := decodeEXR(r)
		if err != nil {
			return nil, "", err
		}
		return scale(img, maxEdge), "exr", nil
	}

	format, h, full, decode, err := readHeader(r, filename)
	if err != nil {
		return nil, "", err
	}
	cost := decodeCost(h, maxEdge)
	if cost > b.size {
		return nil, "", ErrTooLarge
	}
	if err := b.sem.Acquire(ctx, cost); err != nil {
		return nil, "", err
	}
	defer b.sem.Release(cost)
	img, err := decode(full)
	if err != nil {
		return nil, format, err
	}
	return scale(img, maxEdge), format, nil
}

// readHeader reads an image's header, refuses an image over its format's
// pixel ceiling, and returns the format, the header, a reader that replays
// the whole image, and the decoder to read it with.
func readHeader(r io.Reader, filename string) (string, header, io.Reader, func(io.Reader) (image.Image, error), error) {
	// The header is read through a tee so the full decode can replay it.
	var head bytes.Buffer
	tee := io.TeeReader(r, &head)
	var (
		format string
		h      header
		decode func(io.Reader) (image.Image, error)
		limit  int64 = MaxPixels
		err    error
	)
	if c, named := byExtension[extension(filename)]; named {
		format = strings.TrimPrefix(extension(filename), ".")
		h, err = c.header(tee)
		decode, limit = c.decode, c.maxPixels
	} else {
		var cfg image.Config
		cfg, format, err = image.DecodeConfig(tee)
		n := modelBytes(cfg.ColorModel)
		h = header{cfg.Width, cfg.Height, n, sniffedTransientBytes(format, n, head.Bytes())}
		decode = func(r io.Reader) (image.Image, error) {
			img, _, err := image.Decode(r)
			return img, err
		}
	}
	if err != nil {
		return "", header{}, nil, nil, fmt.Errorf("decode config: %w", err)
	}
	if int64(h.width)*int64(h.height) > limit {
		return "", header{}, nil, nil, ErrTooLarge
	}
	return format, h, io.MultiReader(&head, r), decode, nil
}

// sniffedTransientBytes is what a decoder of a sniffed format holds for each
// pixel beside the image it returns, whose pixels are n bytes. head holds
// the bytes DecodeConfig read.
func sniffedTransientBytes(format string, n int64, head []byte) int64 {
	switch format {
	case "jpeg":
		// A progressive JPEG holds every coefficient, 4 bytes a sample,
		// until its last scan, and DecodeConfig cannot tell it from a
		// baseline one.
		return 12
	case "png":
		// Each Adam7 pass decodes into an image of its own before the
		// passes are merged.
		if len(head) > 28 && head[28] == 1 {
			return n
		}
	case "tiff":
		// Without a ReadAt, the decoder reads the whole file into memory,
		// then copies each strip out of it. For an uncompressed file that is
		// the pixels twice more, and the read's growing buffer holds its old
		// and new copies at once as it grows.
		return 4 * n
	case "webp":
		// Lossless WebP decodes to packed pixels before converting them.
		return n
	}
	return 0
}

// modelBytes is the size of one pixel of the image a decoder returns for
// colour model m.
func modelBytes(m color.Model) int64 {
	if _, ok := m.(color.Palette); ok {
		return 1
	}
	switch m {
	case color.GrayModel, color.AlphaModel:
		return 1
	case color.Gray16Model, color.Alpha16Model:
		return 2
	case color.YCbCrModel:
		return 3
	case color.RGBAModel, color.NRGBAModel, color.NYCbCrAModel, color.CMYKModel:
		return 4
	}
	// RGBA64 and NRGBA64, and anything unknown: the widest.
	return 8
}

func tgaHeader(r io.Reader) (header, error) {
	cfg, err := tga.DecodeConfig(r)
	// The decoder reads the whole file into a buffer that doubles as it
	// grows, holding its old and new copies at once, before writing the
	// image. Just past a doubling that is six times the pixels.
	return header{cfg.Width, cfg.Height, 4, 24}, err
}

func hdrHeader(r io.Reader) (header, error) {
	cfg, err := rgbe.DecodeConfig(r)
	// Float RGB, freed once it is tone-mapped to 8 bits.
	return header{cfg.Width, cfg.Height, 4, 12}, err
}

func psdHeader(r io.Reader) (header, error) {
	cfg, _, err := psd.DecodeConfig(r)
	// The merged composite reads its pixels from every channel's plane.
	channelBytes := int64(max(cfg.Depth, 8) / 8)
	return header{cfg.Rect.Dx(), cfg.Rect.Dy(), int64(max(cfg.Channels, 1)) * channelBytes, 0}, err
}

// psdDecode returns a PSD's merged composite, the image as Photoshop last
// saved it flattened.
func psdDecode(r io.Reader) (image.Image, error) {
	p, _, err := psd.Decode(r, &psd.DecodeOptions{SkipLayerImage: true})
	if err != nil {
		return nil, err
	}
	if p.Picker == nil {
		return nil, errors.New("psd: no merged composite")
	}
	return p.Picker, nil
}

// decodeEXR reads the file into memory once, under exrMaxBytes, and checks
// the data window against exrMaxPixels before any pixels are allocated.
func decodeEXR(r io.Reader) (image.Image, error) {
	data, err := io.ReadAll(io.LimitReader(r, exrMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > exrMaxBytes {
		return nil, ErrTooLarge
	}
	f, err := exr.OpenReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return nil, fmt.Errorf("decode config: %w", err)
	}
	dw := f.Header(0).DataWindow()
	if (int64(dw.Max.X)-int64(dw.Min.X)+1)*(int64(dw.Max.Y)-int64(dw.Min.Y)+1) > exrMaxPixels {
		return nil, ErrTooLarge
	}
	in, err := exr.NewRGBAInputFile(f)
	if err != nil {
		return nil, err
	}
	img, err := in.ReadRGBA()
	if err != nil {
		return nil, err
	}
	return toneMapped(img.Rect, func(x, y int) (r, g, b, a float64) {
		fr, fg, fb, fa := img.RGBA(x, y)
		return float64(fr), float64(fg), float64(fb), float64(fa)
	}), nil
}

func hdrDecode(r io.Reader) (image.Image, error) {
	img, err := rgbe.Decode(r)
	if err != nil {
		return nil, err
	}
	h, ok := img.(hdr.Image)
	if !ok {
		return nil, errors.New("hdr: not a high-dynamic-range image")
	}
	return toneMapped(h.Bounds(), func(x, y int) (r, g, b, a float64) {
		return h.HDRAt(x, y).HDRRGBA()
	}), nil
}

// exposure scales linear light before tone mapping. It is fixed: a preview
// gives the user no exposure control.
const exposure = 1.0

// toneMapped renders linear high-dynamic-range light as an 8-bit image, so
// highlights roll off instead of clipping. at returns linear, premultiplied
// RGBA, as EXR stores it.
func toneMapped(bounds image.Rectangle, at func(x, y int) (r, g, b, a float64)) *image.NRGBA {
	out := image.NewNRGBA(bounds)
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			r, g, b, a := at(x, y)
			a = min(max(a, 0), 1)
			if a > 0 {
				r, g, b = r/a, g/a, b/a
			}
			i := out.PixOffset(x, y)
			out.Pix[i+0] = toneMap(r)
			out.Pix[i+1] = toneMap(g)
			out.Pix[i+2] = toneMap(b)
			out.Pix[i+3] = uint8(math.Round(a * 255))
		}
	}
	return out
}

// toneMap maps one linear channel to 8 bits: the Reinhard operator v/(1+v),
// then a 2.2 display gamma.
func toneMap(v float64) uint8 {
	if !(v > 0) { // also catches NaN
		return 0
	}
	v *= exposure
	return uint8(math.Round(math.Pow(v/(1+v), 1/2.2) * 255))
}
