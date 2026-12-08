package imaging

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"runtime/debug"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blezek/tga"
	"github.com/mdouchement/hdr"
	"github.com/mdouchement/hdr/codec/rgbe"
	"github.com/mdouchement/hdr/hdrcolor"
	"golang.org/x/image/bmp"
	"golang.org/x/image/tiff"

	"github.com/thomas-elliott/damson/internal/imaging/imagingtest"
)

// noisy fills img with varied pixels, so an encoder cannot shrink it to
// almost nothing and every decoder does its full work.
func noisy[I interface {
	image.Image
	Set(x, y int, c color.Color)
}](img I) I {
	b := img.Bounds()
	for y := b.Min.Y; y < b.Max.Y; y++ {
		for x := b.Min.X; x < b.Max.X; x++ {
			img.Set(x, y, color.NRGBA64{R: uint16(x * 37), G: uint16(y * 91), B: uint16(x ^ y), A: 0xffff})
		}
	}
	return img
}

func encoded(t *testing.T, encode func(io.Writer) error) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := encode(&buf); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// The cost a decode takes from the budget must cover what the decode and the
// scale really hold, or the budget would let more decodes run at once than
// the memory it stands for.
func TestDecodeScaled_CostCoversWhatTheDecodeHolds(t *testing.T) {
	// The budget stands for live memory; GOMEMLIMIT keeps garbage near it.
	// Collect often, so the heap measured is close to what is live.
	defer debug.SetGCPercent(debug.SetGCPercent(5))
	// Larger than both edges below, so both scale.
	const w, h = 1800, 1350
	rgba := noisy(image.NewRGBA(image.Rect(0, 0, w, h)))
	deep := noisy(image.NewNRGBA64(image.Rect(0, 0, w, h)))
	gray := noisy(image.NewGray(image.Rect(0, 0, w, h)))
	hdrImg := hdr.NewRGB(image.Rect(0, 0, w, h))
	for y := range h {
		for x := range w {
			hdrImg.SetRGB(x, y, hdrcolor.RGB{R: float64(x) / w, G: float64(y) / h, B: 0.18})
		}
	}

	files := map[string][]byte{
		"rgba.png":   encoded(t, func(w io.Writer) error { return png.Encode(w, rgba) }),
		"deep.png":   encoded(t, func(w io.Writer) error { return png.Encode(w, deep) }),
		"gray.png":   encoded(t, func(w io.Writer) error { return png.Encode(w, gray) }),
		"photo.jpg":  encoded(t, func(w io.Writer) error { return jpeg.Encode(w, rgba, nil) }),
		"rgba.tif":   encoded(t, func(w io.Writer) error { return tiff.Encode(w, rgba, nil) }),
		"deep.tif":   encoded(t, func(w io.Writer) error { return tiff.Encode(w, deep, nil) }),
		"rgba.bmp":   encoded(t, func(w io.Writer) error { return bmp.Encode(w, rgba) }),
		"rgba.tga":   encoded(t, func(w io.Writer) error { return tga.Encode(w, rgba) }),
		"sky.hdr":    encoded(t, func(w io.Writer) error { return rgbe.Encode(w, hdrImg) }),
		"layers.psd": imagingtest.PSD(t, w, h),
		"alpha.png":  grayWithTRNS(t, gray),
	}
	for name, data := range files {
		for _, maxEdge := range []int{512, 1600} {
			cost := costOf(t, data, int64(len(data)), name, maxEdge)
			// The heap is sampled, and garbage the collector is yet to free
			// lands in it unevenly. The lower of two runs is nearer what is
			// live.
			peak := uint64(1<<63 - 1)
			for range 2 {
				var derr error
				peak = min(peak, imagingtest.PeakHeap(func() {
					_, _, derr = DecodeScaled(context.Background(), bytes.NewReader(data), int64(len(data)), name, maxEdge)
				}))
				if derr != nil {
					t.Fatalf("%s: decode: %v", name, derr)
				}
			}
			t.Logf("%-10s at %4d: held %4d MiB, cost %4d MiB", name, maxEdge, peak>>20, cost>>20)
			if peak > uint64(cost) {
				t.Errorf("%s at %d: the decode held %d MiB, more than the %d MiB it took from the budget",
					name, maxEdge, peak>>20, cost>>20)
			}
		}
	}
}

// useBudget sets the budget for one test and restores the default after it.
func useBudget(t *testing.T, bytes int64) {
	t.Helper()
	SetMemoryBudget(bytes)
	t.Cleanup(func() { SetMemoryBudget(DefaultMemoryBudget) })
}

func pngOf(t *testing.T, w, h int) []byte {
	t.Helper()
	img := noisy(image.NewRGBA(image.Rect(0, 0, w, h)))
	return encoded(t, func(out io.Writer) error { return png.Encode(out, img) })
}

// A decode waits while others hold the budget, so decodes past it never run
// at once.
func TestDecodeScaled_WaitsWhileTheBudgetIsHeld(t *testing.T) {
	data := pngOf(t, 1024, 1024)
	cost := costOf(t, data, int64(len(data)), "a.png", 512)
	// Room for one decode, not two.
	useBudget(t, cost*3/2)

	// The first decode stalls partway through its pixels, holding its share.
	pr, pw := io.Pipe()
	resume := make(chan struct{})
	go func() {
		_, _ = pw.Write(data[:len(data)/2])
		<-resume
		_, _ = pw.Write(data[len(data)/2:])
		_ = pw.Close()
	}()
	first := make(chan error, 1)
	go func() {
		_, _, err := DecodeScaled(context.Background(), pr, int64(len(data)), "a.png", 512)
		first <- err
	}()

	// Wait until the first decode has taken its share.
	deadline := time.Now().Add(5 * time.Second)
	for sem := budget.Load().sem; sem.TryAcquire(cost); {
		sem.Release(cost)
		if time.Now().After(deadline) {
			t.Fatal("the first decode never took its share")
		}
		time.Sleep(time.Millisecond)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	if _, _, err := DecodeScaled(ctx, bytes.NewReader(data), int64(len(data)), "b.png", 512); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("second decode while the budget is held: got %v, want it to wait", err)
	}

	close(resume)
	if err := <-first; err != nil {
		t.Fatalf("first decode: %v", err)
	}
	if _, _, err := DecodeScaled(context.Background(), bytes.NewReader(data), int64(len(data)), "b.png", 512); err != nil {
		t.Fatalf("second decode once the budget is free: %v", err)
	}
}

// An image that needs more than the whole budget is refused at once rather
// than waiting for memory that can never be free.
func TestDecodeScaled_RefusesAnImageOverTheWholeBudget(t *testing.T) {
	useBudget(t, 1<<20)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := DecodeScaled(ctx, bytes.NewReader(pngOf(t, 1024, 1024)), 0, "big.png", 512); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("got %v, want ErrTooLarge", err)
	}
}

// costOf is the cost DecodeScaled takes from the budget for data: from a
// header read through headerCap, or, when the header lies past it, from the
// file read whole.
func costOf(t *testing.T, data []byte, size int64, name string, maxEdge int) int64 {
	t.Helper()
	var head bytes.Buffer
	capped := &io.LimitedReader{R: bytes.NewReader(data), N: headerCap}
	tee := io.TeeReader(capped, &head)
	_, h, _, err := readHeader(tee, head.Bytes, tee, size, name, false)
	if err != nil && capped.N == 0 {
		_, h, _, err = readHeader(bytes.NewReader(data), func() []byte { return data }, bytes.NewReader(nil), int64(len(data)), name, true)
		h.heldBytes += int64(len(data))
	}
	if err != nil {
		t.Fatalf("%s: header: %v", name, err)
	}
	return decodeCost(h, maxEdge)
}

// pngChunk is one PNG chunk: its length, type, data and CRC.
func pngChunk(typ string, data []byte) []byte {
	var c bytes.Buffer
	_ = binary.Write(&c, binary.BigEndian, uint32(len(data)))
	c.WriteString(typ)
	c.Write(data)
	_ = binary.Write(&c, binary.BigEndian, crc32.ChecksumIEEE(append([]byte(typ), data...)))
	return c.Bytes()
}

// grayWithTRNS encodes img as a greyscale PNG with a tRNS chunk, which
// Go's encoder never writes, so the decoder returns NRGBA.
func grayWithTRNS(t *testing.T, img *image.Gray) []byte {
	t.Helper()
	data := encoded(t, func(w io.Writer) error { return png.Encode(w, img) })
	// The signature and IHDR take the first 33 bytes.
	return slices.Concat(data[:33], pngChunk("tRNS", []byte{0, 0}), data[33:])
}

// The cost of an 8K texture, from its header, against the default budget:
// what gets a thumbnail (512) and a preview (1600) at the default.
func TestDecodeCost_8KTexturesAgainstTheDefaultBudget(t *testing.T) {
	const side = 8192
	pngOf := func(depth, colourType byte) []byte {
		ihdr := make([]byte, 13)
		binary.BigEndian.PutUint32(ihdr[0:], side)
		binary.BigEndian.PutUint32(ihdr[4:], side)
		ihdr[8], ihdr[9] = depth, colourType
		return slices.Concat([]byte("\x89PNG\r\n\x1a\n"), pngChunk("IHDR", ihdr), pngChunk("IDAT", nil))
	}
	jpegOf := func(sof byte, sampling ...byte) []byte {
		b := []byte{0xff, 0xd8, 0xff, 0xe0, 0, 16, 'J', 'F', 'I', 'F', 0, 1, 1, 0, 0, 1, 0, 1, 0, 0}
		seg := []byte{8, side >> 8, side & 0xff, side >> 8, side & 0xff, byte(len(sampling))}
		for i, hv := range sampling {
			seg = append(seg, byte(i+1), hv, 0)
		}
		b = append(b, 0xff, sof, 0, byte(len(seg)+2))
		return append(b, seg...)
	}
	// tiffOf encodes a 1×1 image, then widens its directory to 8K.
	tiffOf := func(img image.Image) []byte {
		data := encoded(t, func(w io.Writer) error { return tiff.Encode(w, img, nil) })
		ifd := binary.LittleEndian.Uint32(data[4:])
		n := int(binary.LittleEndian.Uint16(data[ifd:]))
		for e := range n {
			at := int(ifd) + 2 + 12*e
			if tag := binary.LittleEndian.Uint16(data[at:]); tag == 256 || tag == 257 {
				binary.LittleEndian.PutUint16(data[at+8:], side)
			}
		}
		return data
	}
	tgaOf := func() []byte {
		// The header, then room for the footer TGA readers look for.
		b := make([]byte, 18+26)
		b[2] = 2 // uncompressed true-colour
		binary.LittleEndian.PutUint16(b[12:], side)
		binary.LittleEndian.PutUint16(b[14:], side)
		b[16] = 32
		return b
	}
	const pixels = side * side
	for _, tc := range []struct {
		name          string
		data          []byte
		size          int64
		thumb, review bool
	}{
		{"baseline 4:2:0.jpg", jpegOf(0xc0, 0x22, 0x11, 0x11), 20 << 20, true, true},
		{"progressive 4:2:0.jpg", jpegOf(0xc2, 0x22, 0x11, 0x11), 20 << 20, true, true},
		{"progressive 4:4:4.jpg", jpegOf(0xc2, 0x11, 0x11, 0x11), 20 << 20, false, false},
		{"rgba.png", pngOf(8, 6), 100 << 20, true, true},
		{"gray.png", pngOf(8, 0), 40 << 20, true, true},
		{"rgba16.png", pngOf(16, 6), 300 << 20, true, false},
		{"rgba.tif", tiffOf(image.NewRGBA(image.Rect(0, 0, 1, 1))), pixels * 4, true, true},
		{"rgba16.tif", tiffOf(image.NewRGBA64(image.Rect(0, 0, 1, 1))), pixels * 8, false, false},
		{"rgba.tga", tgaOf(), pixels * 4, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, c := range []struct {
				edge int
				fits bool
			}{{512, tc.thumb}, {1600, tc.review}} {
				cost := costOf(t, tc.data, tc.size, tc.name, c.edge)
				if fits := cost <= DefaultMemoryBudget; fits != c.fits {
					t.Errorf("at %d: costs %d MiB, fits the %d MiB default: %v, want %v",
						c.edge, cost>>20, DefaultMemoryBudget>>20, fits, c.fits)
				}
			}
		})
	}
}

// countingReader counts the bytes read through it.
type countingReader struct {
	r io.Reader
	n atomic.Int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n.Add(int64(n))
	return n, err
}

// A TIFF whose directory lies at the end of the file is not read into
// memory before the decode takes its share: only headerCap is, and the rest
// waits for a share the size of the file.
func TestDecodeScaled_ReadsALateHeaderOnlyUnderTheBudget(t *testing.T) {
	data := encoded(t, func(w io.Writer) error {
		return tiff.Encode(w, noisy(image.NewRGBA(image.Rect(0, 0, 1024, 1024))), nil)
	})
	if ifd := binary.LittleEndian.Uint32(data[4:]); ifd < headerCap {
		t.Fatalf("fixture's directory is at %d, inside headerCap", ifd)
	}
	useBudget(t, 64<<20)
	sem := budget.Load().sem
	if !sem.TryAcquire(64 << 20) {
		t.Fatal("budget already held")
	}
	r := &countingReader{r: bytes.NewReader(data)}
	done := make(chan error, 1)
	go func() {
		_, _, err := DecodeScaled(context.Background(), r, int64(len(data)), "late.tif", 512)
		done <- err
	}()
	time.Sleep(200 * time.Millisecond)
	if n := r.n.Load(); n > headerCap+4096 {
		t.Errorf("read %d bytes before taking a share, more than headerCap", n)
	}
	sem.Release(64 << 20)
	if err := <-done; err != nil {
		t.Fatalf("decode: %v", err)
	}
}

// A TIFF whose directory lies past headerCap still decodes when its size is
// unknown.
func TestDecodeScaled_LateHeaderWithoutASize(t *testing.T) {
	data := encoded(t, func(w io.Writer) error {
		return tiff.Encode(w, noisy(image.NewRGBA(image.Rect(0, 0, 1024, 1024))), nil)
	})
	img, format, err := DecodeScaled(context.Background(), bytes.NewReader(data), 0, "late.tif", 512)
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if format != "tiff" || img.Bounds().Dx() != 512 {
		t.Fatalf("got %s at %v, want tiff 512 wide", format, img.Bounds())
	}
}

// An EXR takes a share sized from its header, not the whole budget, so it
// decodes while other decodes hold part of the budget.
func TestDecodeScaled_EXRTakesOnlyItsShare(t *testing.T) {
	data := imagingtest.EXR(t)
	useBudget(t, 64<<20)
	sem := budget.Load().sem
	if !sem.TryAcquire(32 << 20) {
		t.Fatal("budget already held")
	}
	defer sem.Release(32 << 20)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := DecodeScaled(ctx, bytes.NewReader(data), int64(len(data)), "sky.exr", 512); err != nil {
		t.Fatalf("decode beside a held share: %v", err)
	}
}
