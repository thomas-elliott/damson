// Package imaging decodes the raster images Damson renders, for both the grid
// thumbnail and the per-file preview, so the two agree on which files are
// images. Every decode is refused above its format's pixel ceiling, judged
// from the image's header before its pixels are allocated. Pure Go: no cgo,
// no external binary.
package imaging

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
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
	"runtime"
	"slices"
	"strings"
	"sync"

	"github.com/blezek/tga"
	"github.com/mdouchement/hdr"
	"github.com/mdouchement/hdr/codec/rgbe"
	"github.com/mrjoshuak/go-openexr/exr"
	"github.com/oov/psd"
	_ "golang.org/x/image/bmp" // bmp decode registration
	"golang.org/x/image/tiff"
	_ "golang.org/x/image/webp"
)

// MaxPixels is the decompression-bomb ceiling for an 8-bit image: an image
// declaring more pixels than this is not decoded, and gets the placeholder.
// Formats that decode to float pixels have a lower ceiling.
const MaxPixels = 100 * 1000 * 1000

// ErrTooLarge reports an image over its format's ceiling or the memory
// budget, or an EXR file over exrMaxBytes.
var ErrTooLarge = errors.New("image exceeds the pixel ceiling")

// headerCap bounds what is read to find an image's header before the decode
// takes its share of the budget. A sniffed image whose header lies past it,
// such as a TIFF written with its directory at the end, is read whole under
// a share the size of the file instead: see decodeWhole.
const headerCap = 1 << 20

// codec decodes one format that is chosen by extension rather than sniffed:
// TGA has no magic bytes, and the others are kept off image.Decode so a new
// format never changes what an existing file sniffs as. header reads only
// what it needs to report the size. Both are given the file's size, or 0
// when it is unknown.
type codec struct {
	header    func(r io.Reader, size int64) (header, error)
	decode    func(r io.Reader, size int64) (image.Image, error)
	maxPixels int64
}

// header is what an image's header says about the decode to come.
type header struct {
	width, height int
	// imageBytes is the size of one pixel of the decoded image, which lives
	// until the image is scaled.
	imageBytes int64
	// transientBytes, per pixel, is what the decoder holds beside the image
	// and lets go of before the decode returns.
	transientBytes int64
	// heldBytes is what the decode holds beside the image that does not
	// grow with its pixels, such as the file read into memory. It too is let
	// go of before the decode returns.
	heldBytes int64
}

var byExtension = map[string]codec{
	".psd": {psdHeader, psdDecode, MaxPixels},
	".tga": {tgaHeader, tgaDecode, MaxPixels},
	// Float RGB plus the 8-bit result is 16 bytes a pixel, four times an
	// 8-bit decode, so a quarter of the ceiling holds memory level.
	".hdr": {hdrHeader, hdrDecode, MaxPixels / 4},
	// EXR is read through a ReaderAt, so the whole file is in memory while
	// it decodes.
	".exr": {exrHeader, exrDecode, exrMaxPixels},
}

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

// IsImage reports whether filename names a raster format DecodeScaled
// handles.
func IsImage(filename string) bool {
	ext := extension(filename)
	_, ok := byExtension[ext]
	return ok || sniffed[ext]
}

// NeedsConversion reports whether filename is an image a browser cannot show
// as it is, so it needs a rendered preview.
func NeedsConversion(filename string) bool {
	return IsImage(filename) && !browserNative[extension(filename)]
}

// ConvertedExtensions lists, sorted, the extensions NeedsConversion accepts.
func ConvertedExtensions() []string {
	var exts []string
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
// its own decoder, and is sniffed otherwise. size is the file's length in
// bytes, or 0 when it is unknown; with it, a decoder that holds the whole
// file is costed by the file rather than by a guess from its pixels.
//
// The header is read first, so an image over its ceiling returns ErrTooLarge
// without its pixels ever being allocated. The decode and the scale then wait
// for their share of the process's memory budget (SetMemoryBudget), and
// return ErrTooLarge when they would need more than all of it. Only the
// scaled image outlives the call, so the share is released on return.
func DecodeScaled(ctx context.Context, r io.Reader, size int64, filename string, maxEdge int) (image.Image, string, error) {
	b := budget.Load()
	// The header is read through a tee so the full decode can replay it.
	var head bytes.Buffer
	capped := &io.LimitedReader{R: r, N: headerCap}
	tee := io.TeeReader(capped, &head)
	format, h, decode, err := readHeader(tee, head.Bytes, tee, size, filename, false)
	if err != nil {
		_, named := byExtension[extension(filename)]
		if capped.N == 0 && !named && !errors.Is(err, ErrTooLarge) {
			return decodeWhole(ctx, b, io.MultiReader(&head, r), size, filename, maxEdge)
		}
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
	img, err := decode(io.MultiReader(&head, r))
	if err != nil {
		return nil, format, err
	}
	collectDecodeGarbage(h)
	return scale(img, maxEdge), format, nil
}

// wholeMu lets one decode at a time read a file whole before its header is
// known. Such a decode takes its share in two steps, the file and then the
// rest, and two doing that at once could each hold part of the budget while
// waiting for the part the other holds.
var wholeMu sync.Mutex

// decodeWhole decodes a sniffed image whose header lies past headerCap. It
// reads the file into memory under a share the size of the file, or the
// whole budget when the size is unknown, then reads the header from memory
// and adjusts the share to what the decode costs.
func decodeWhole(ctx context.Context, b *memoryBudget, r io.Reader, size int64, filename string, maxEdge int) (image.Image, string, error) {
	share := b.size
	if size > 0 {
		share = size
	}
	if share > b.size {
		return nil, "", ErrTooLarge
	}
	wholeMu.Lock()
	locked := true
	unlock := func() {
		if locked {
			locked = false
			wholeMu.Unlock()
		}
	}
	defer unlock()
	if err := b.sem.Acquire(ctx, share); err != nil {
		return nil, "", err
	}
	held := share
	defer func() { b.sem.Release(held) }()

	data, err := readFile(r, size, b.size)
	if err != nil {
		return nil, "", err
	}
	format, h, decode, err := readHeader(bytes.NewReader(data), func() []byte { return data }, bytes.NewReader(nil), int64(len(data)), filename, true)
	if err != nil {
		return nil, "", err
	}
	h.heldBytes += int64(cap(data))
	cost := decodeCost(h, maxEdge)
	if cost > b.size {
		return nil, "", ErrTooLarge
	}
	if cost > held {
		if err := b.sem.Acquire(ctx, cost-held); err != nil {
			return nil, "", err
		}
	} else {
		b.sem.Release(held - cost)
	}
	held = cost
	unlock()

	img, err := decode(bytes.NewReader(data))
	data = nil //nolint:ineffassign,wastedassign // lets the file go before the scale
	if err != nil {
		return nil, format, err
	}
	collectDecodeGarbage(h)
	return scale(img, maxEdge), format, nil
}

// garbageWorthCollecting is the size of a decode's transient buffers past
// which they are collected before the scale.
const garbageWorthCollecting = 16 << 20

// collectDecodeGarbage frees what a decode let go of before the scale
// allocates. decodeCost counts the decode's transient buffers and the
// scaler's buffer as held one after the other, which is only true once the
// first are collected: left to the collector, a large decode's buffers can
// still be on the heap when the scaler's is allocated.
func collectDecodeGarbage(h header) {
	if int64(h.width)*int64(h.height)*h.transientBytes+h.heldBytes >= garbageWorthCollecting {
		runtime.GC()
	}
}

// readFile reads a whole file: into a buffer of exactly size bytes when size
// is known, and otherwise up to limit bytes, returning ErrTooLarge past it.
func readFile(r io.Reader, size, limit int64) ([]byte, error) {
	if size > 0 {
		data := make([]byte, size)
		if _, err := io.ReadFull(r, data); err != nil {
			return nil, err
		}
		return data, nil
	}
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, ErrTooLarge
	}
	return data, nil
}

// readHeader reads an image's header from r, refuses an image over its
// format's pixel ceiling, and returns the format, the header, and the
// decoder to read the whole image with. prefix returns every byte read from
// the start of the file so far, and more reads on from there. inMemory says
// the decode will read from a []byte that the caller counts.
func readHeader(r io.Reader, prefix func() []byte, more io.Reader, size int64, filename string, inMemory bool) (string, header, func(io.Reader) (image.Image, error), error) {
	var (
		format string
		h      header
		decode func(io.Reader) (image.Image, error)
		limit  int64 = MaxPixels
		err    error
	)
	if c, named := byExtension[extension(filename)]; named {
		format = strings.TrimPrefix(extension(filename), ".")
		h, err = c.header(r, size)
		decode = func(r io.Reader) (image.Image, error) { return c.decode(r, size) }
		limit = c.maxPixels
	} else {
		var cfg image.Config
		if inMemory && isTIFF(prefix()) {
			// image.DecodeConfig would wrap r in a bufio.Reader, hiding its
			// ReadAt, and the TIFF decoder would copy the file again.
			cfg, err = tiff.DecodeConfig(r)
			format = "tiff"
		} else {
			cfg, format, err = image.DecodeConfig(r)
		}
		if err == nil {
			h, decode = sniffedHeader(cfg, format, prefix(), more, size, inMemory)
		}
	}
	if err != nil {
		if errors.Is(err, ErrTooLarge) {
			return "", header{}, nil, err
		}
		return "", header{}, nil, fmt.Errorf("decode config: %w", err)
	}
	if int64(h.width)*int64(h.height) > limit {
		return "", header{}, nil, ErrTooLarge
	}
	return format, h, decode, nil
}

// sniffedHeader is what a sniffed format's header says about its decode,
// and the decoder to read it with. head holds the bytes read so far, from
// the start of the file, and more reads on from there.
func sniffedHeader(cfg image.Config, format string, head []byte, more io.Reader, size int64, inMemory bool) (header, func(io.Reader) (image.Image, error)) {
	n := modelBytes(cfg.ColorModel)
	h := header{width: cfg.Width, height: cfg.Height, imageBytes: n}
	decode := func(r io.Reader) (image.Image, error) {
		img, _, err := image.Decode(r)
		return img, err
	}
	switch format {
	case "jpeg":
		h.imageBytes, h.transientBytes = jpegBytes(head, n)
	case "png":
		h.imageBytes, h.transientBytes = pngBytes(head, more, n)
	case "tiff":
		// Read through a ReaderAt, each strip or tile is read into one
		// buffer, reused for the next. The buffer grows as a bytes.Buffer
		// does, so it holds up to three times the largest block, counting
		// the arrays it outgrew.
		block := int64(cfg.Width) * int64(cfg.Height)
		if b, ok := tiffBlockPixels(head, cfg.Width); ok {
			block = min(block, b)
		}
		blockBytes := 3 * block * n
		switch {
		case inMemory:
			// tiff.Decode is called directly: image.Decode would hide the
			// ReaderAt.
			h.heldBytes = blockBytes
			decode = tiff.Decode
		case size > 0:
			// The file is read into a buffer of its size, so the decoder
			// reads it through a ReaderAt, as above.
			h.heldBytes = size + blockBytes
			decode = func(r io.Reader) (image.Image, error) {
				data, err := readFile(r, size, size)
				if err != nil {
					return nil, err
				}
				return tiff.Decode(bytes.NewReader(data))
			}
		default:
			// Without a ReaderAt or a size, the decoder reads the whole file
			// into a buffer that holds its old and new copies as it grows,
			// then copies each strip out of it. For an uncompressed file
			// that is the pixels four times over.
			h.transientBytes = 4 * n
		}
	case "webp":
		// Lossless WebP decodes to packed pixels before converting them.
		h.transientBytes = n
	}
	return h, decode
}

// tiffBlockPixels reads, from the first directory of the TIFF in head, how
// many pixels one strip or tile holds, so the decoder's buffer for it can be
// costed. It reports false when the directory is not in head.
func tiffBlockPixels(head []byte, width int) (int64, bool) {
	var order binary.ByteOrder
	switch {
	case bytes.HasPrefix(head, []byte("II*\x00")):
		order = binary.LittleEndian
	case bytes.HasPrefix(head, []byte("MM\x00*")):
		order = binary.BigEndian
	default:
		return 0, false
	}
	ifd := int64(order.Uint32(head[4:]))
	if ifd+2 > int64(len(head)) {
		return 0, false
	}
	entries := int64(order.Uint16(head[ifd:]))
	if ifd+2+12*entries > int64(len(head)) {
		return 0, false
	}
	// A strip without RowsPerStrip is the whole image.
	rowsPerStrip, tileWidth, tileLength := int64(math.MaxUint32), int64(0), int64(0)
	for e := range entries {
		at := ifd + 2 + 12*e
		var v int64
		switch order.Uint16(head[at+2:]) { // field type
		case 3: // SHORT
			v = int64(order.Uint16(head[at+8:]))
		case 4: // LONG
			v = int64(order.Uint32(head[at+8:]))
		default:
			continue
		}
		switch order.Uint16(head[at:]) { // tag
		case 278:
			rowsPerStrip = v
		case 322:
			tileWidth = v
		case 323:
			tileLength = v
		}
	}
	if tileWidth > 0 && tileLength > 0 {
		return tileWidth * tileLength, true
	}
	return int64(width) * rowsPerStrip, true
}

// isTIFF reports whether head opens a TIFF file.
func isTIFF(head []byte) bool {
	return bytes.HasPrefix(head, []byte("II*\x00")) || bytes.HasPrefix(head, []byte("MM\x00*"))
}

// jpegBytes is the size of one pixel of a JPEG's decoded image and what the
// decoder holds beside it, read from the frame header in head. n is what the
// colour model alone says the image costs.
func jpegBytes(head []byte, n int64) (image, transient int64) {
	f, ok := parseJPEGFrame(head)
	if !ok {
		// Assume the worst: a progressive image with full-size chroma.
		return n, 12
	}
	// Each component is stored at its own sampling, as a share of a full
	// plane.
	var hmax, vmax int
	for _, c := range f.sampling {
		hmax, vmax = max(hmax, c[0]), max(vmax, c[1])
	}
	share := make([]float64, len(f.sampling))
	var all float64
	for i, c := range f.sampling {
		share[i] = float64(c[0]*c[1]) / float64(hmax*vmax)
		all += share[i]
	}
	// A progressive JPEG holds every coefficient, 4 bytes a sample, until
	// its last scan.
	var coefficients int64
	if f.progressive {
		coefficients = int64(math.Ceil(4 * all))
	}
	switch len(share) {
	case 1:
		return 1, coefficients
	case 3:
		ycc := int64(math.Ceil(1 + share[1] + share[2]))
		if f.rgb {
			// Decoded as YCbCr planes, then converted to RGBA.
			return 4, ycc + coefficients
		}
		return ycc, coefficients
	case 4:
		// Decoded as YCbCr planes and a black plane, then converted to CMYK.
		return 4, int64(math.Ceil(1+share[1]+share[2]+share[3])) + coefficients
	}
	return n, 12
}

// jpegFrame is what a JPEG's frame header says about its decode.
type jpegFrame struct {
	progressive bool
	// sampling holds each component's horizontal and vertical sampling
	// factors.
	sampling [][2]int
	// rgb says the three components are RGB rather than YCbCr, so the
	// decoder converts them to an RGBA image.
	rgb bool
}

// parseJPEGFrame walks a JPEG's markers in head to its first scan, as the
// decoder's own header read does, and reports its frame header.
func parseJPEGFrame(head []byte) (jpegFrame, bool) {
	var (
		f                     jpegFrame
		ids                   []byte
		found, jfif, adobeRGB bool
	)
	i := 2 // past SOI
walk:
	for i+4 <= len(head) {
		if head[i] != 0xff {
			return f, false
		}
		m := head[i+1]
		switch {
		case m == 0xff: // fill byte
			i++
			continue
		case m == 0x01 || (m >= 0xd0 && m <= 0xd7): // no length
			i += 2
			continue
		case m == 0xda: // start of scan: the header is over
			break walk
		}
		length := int(binary.BigEndian.Uint16(head[i+2:]))
		seg := head[i+4 : max(i+4, min(i+2+length, len(head)))]
		switch m {
		case 0xe0: // APP0
			jfif = len(seg) >= 5 && string(seg[:5]) == "JFIF\x00"
		case 0xee: // APP14: an Adobe transform of 0 means RGB
			if len(seg) >= 12 && string(seg[:5]) == "Adobe" {
				adobeRGB = seg[11] == 0
			}
		case 0xc0, 0xc1, 0xc2:
			if len(seg) < 6 {
				return f, false
			}
			nc := int(seg[5])
			if nc == 0 || len(seg) < 6+3*nc {
				return f, false
			}
			f.progressive = m == 0xc2
			f.sampling = f.sampling[:0]
			ids = ids[:0]
			for c := range nc {
				hv := seg[6+3*c+1]
				f.sampling = append(f.sampling, [2]int{max(int(hv>>4), 1), max(int(hv&0x0f), 1)})
				ids = append(ids, seg[6+3*c])
			}
			found = true
			if jfif {
				// The decoder stops here too: a JFIF file is never RGB.
				break walk
			}
		}
		i += 2 + length
	}
	if !found {
		return f, false
	}
	f.rgb = len(ids) == 3 && !jfif && (adobeRGB || string(ids) == "RGB")
	return f, true
}

// pngBytes is the size of one pixel of a PNG's decoded image and what the
// decoder holds beside it. head holds the bytes read so far, from the start
// of the file, and more reads on from there. n is what the colour model
// alone says the image costs.
func pngBytes(head []byte, more io.Reader, n int64) (image, transient int64) {
	if len(head) < 33 {
		return n, n
	}
	depth, colourType, interlaced := head[24], head[25], head[28] == 1
	image = n
	// A greyscale image with a tRNS chunk decodes to NRGBA, or NRGBA64 at
	// 16 bits, though its colour model says grey.
	if colourType == 0 && pngHasTRNS(io.MultiReader(bytes.NewReader(head[33:]), more)) {
		image = 4
		if depth == 16 {
			image = 8
		}
	}
	if interlaced {
		// Each Adam7 pass decodes into an image of its own before the
		// passes are merged.
		return image, image
	}
	return image, 0
}

// pngHasTRNS reports whether a tRNS chunk comes before the image data. r
// reads the chunks that follow IHDR. When they cannot be read, it says
// there is one, which costs the decode more rather than less.
func pngHasTRNS(r io.Reader) bool {
	var chunk [8]byte
	for {
		if _, err := io.ReadFull(r, chunk[:]); err != nil {
			return true
		}
		switch string(chunk[4:]) {
		case "tRNS":
			return true
		case "IDAT", "IEND":
			return false
		}
		if _, err := io.CopyN(io.Discard, r, int64(binary.BigEndian.Uint32(chunk[:4]))+4); err != nil {
			return true
		}
	}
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

// tgaPixelBytes is the size of one pixel of a decoded TGA, and of an
// uncompressed 32-bit file's pixel, which stands in for an unknown size.
const tgaPixelBytes = 4

func tgaHeader(r io.Reader, size int64) (header, error) {
	cfg, err := tga.DecodeConfig(r)
	pixels := int64(cfg.Width) * int64(cfg.Height)
	if size <= 0 {
		size = pixels * tgaPixelBytes
	}
	// The decoder reads the whole file into a bytes.Buffer, which holds
	// its old and new arrays at once as it doubles: up to three times the
	// file before the image exists, and up to twice the file beside it.
	// The arrays it outgrew are garbage the collector has yet to free,
	// about the file again.
	held := max(4*size-pixels*tgaPixelBytes, 2*size)
	return header{width: cfg.Width, height: cfg.Height, imageBytes: tgaPixelBytes, heldBytes: held}, err
}

func tgaDecode(r io.Reader, _ int64) (image.Image, error) { return tga.Decode(r) }

func hdrHeader(r io.Reader, _ int64) (header, error) {
	cfg, err := rgbe.DecodeConfig(r)
	// Float RGB, freed once it is tone-mapped to 8 bits.
	return header{width: cfg.Width, height: cfg.Height, imageBytes: 4, transientBytes: 12}, err
}

func psdHeader(r io.Reader, _ int64) (header, error) {
	cfg, _, err := psd.DecodeConfig(r)
	// The merged composite reads its pixels from every channel's plane.
	channelBytes := int64(max(cfg.Depth, 8) / 8)
	return header{width: cfg.Rect.Dx(), height: cfg.Rect.Dy(), imageBytes: int64(max(cfg.Channels, 1)) * channelBytes}, err
}

// psdDecode returns a PSD's merged composite, the image as Photoshop last
// saved it flattened.
func psdDecode(r io.Reader, _ int64) (image.Image, error) {
	p, _, err := psd.Decode(r, &psd.DecodeOptions{SkipLayerImage: true})
	if err != nil {
		return nil, err
	}
	if p.Picker == nil {
		return nil, errors.New("psd: no merged composite")
	}
	return p.Picker, nil
}

// exrMagic opens every OpenEXR file.
var exrMagic = []byte{0x76, 0x2f, 0x31, 0x01}

// exrHeader reads the data window from an EXR's first header, which opens
// the file, so the decode can be costed before the file is read.
func exrHeader(r io.Reader, size int64) (header, error) {
	if size > exrMaxBytes {
		return header{}, ErrTooLarge
	}
	held := size
	if held <= 0 {
		held = exrMaxBytes
	}
	br := bufio.NewReader(r)
	var start [8]byte // magic, then version and flags
	if _, err := io.ReadFull(br, start[:]); err != nil {
		return header{}, err
	}
	if !bytes.Equal(start[:4], exrMagic) {
		return header{}, errors.New("exr: not an OpenEXR file")
	}
	for {
		name, err := br.ReadString(0)
		if err != nil {
			return header{}, err
		}
		if name == "\x00" {
			return header{}, errors.New("exr: no data window")
		}
		if _, err := br.ReadString(0); err != nil { // attribute type
			return header{}, err
		}
		var n int32
		if err := binary.Read(br, binary.LittleEndian, &n); err != nil {
			return header{}, err
		}
		if n < 0 {
			return header{}, errors.New("exr: bad attribute size")
		}
		if name == "dataWindow\x00" && n == 16 {
			var box [4]int32 // xMin, yMin, xMax, yMax
			if err := binary.Read(br, binary.LittleEndian, &box); err != nil {
				return header{}, err
			}
			w := int64(box[2]) - int64(box[0]) + 1
			ht := int64(box[3]) - int64(box[1]) + 1
			if w <= 0 || ht <= 0 || w > math.MaxInt32 || ht > math.MaxInt32 {
				return header{}, errors.New("exr: bad data window")
			}
			// Float RGBA, freed once it is tone-mapped to 8 bits, beside
			// the file.
			return header{width: int(w), height: int(ht), imageBytes: 4, transientBytes: 16, heldBytes: held}, nil
		}
		if _, err := br.Discard(int(n)); err != nil {
			return header{}, err
		}
	}
}

// exrDecode reads the file into memory once, under exrMaxBytes, and checks
// the data window against exrMaxPixels before any pixels are allocated.
func exrDecode(r io.Reader, size int64) (image.Image, error) {
	if size > exrMaxBytes {
		return nil, ErrTooLarge
	}
	data, err := readFile(r, size, exrMaxBytes)
	if err != nil {
		return nil, err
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

func hdrDecode(r io.Reader, _ int64) (image.Image, error) {
	img, err := rgbe.Decode(r)
	if err != nil {
		return nil, err
	}
	if rgb, ok := img.(*hdr.RGB); ok {
		// Read the pixels directly: HDRAt boxes a colour for every pixel,
		// garbage as large as the image several times over.
		return toneMapped(rgb.Rect, func(x, y int) (r, g, b, a float64) {
			i := rgb.PixOffset(x, y)
			return float64(rgb.Pix[i]), float64(rgb.Pix[i+1]), float64(rgb.Pix[i+2]), 1
		}), nil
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
