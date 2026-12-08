package imaging

import (
	"bytes"
	"context"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"runtime/debug"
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
	}
	for name, data := range files {
		for _, maxEdge := range []int{512, 1600} {
			_, h, _, _, err := readHeader(bytes.NewReader(data), name)
			if err != nil {
				t.Fatalf("%s: header: %v", name, err)
			}
			cost := decodeCost(h, maxEdge)
			// The heap is sampled, and garbage the collector is yet to free
			// lands in it unevenly. The lower of two runs is nearer what is
			// live.
			peak := uint64(1<<63 - 1)
			for range 2 {
				var derr error
				peak = min(peak, imagingtest.PeakHeap(func() {
					_, _, derr = DecodeScaled(context.Background(), bytes.NewReader(data), name, maxEdge)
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
	_, h, _, _, err := readHeader(bytes.NewReader(data), "a.png")
	if err != nil {
		t.Fatal(err)
	}
	cost := decodeCost(h, 512)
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
		_, _, err := DecodeScaled(context.Background(), pr, "a.png", 512)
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
	if _, _, err := DecodeScaled(ctx, bytes.NewReader(data), "b.png", 512); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("second decode while the budget is held: got %v, want it to wait", err)
	}

	close(resume)
	if err := <-first; err != nil {
		t.Fatalf("first decode: %v", err)
	}
	if _, _, err := DecodeScaled(context.Background(), bytes.NewReader(data), "b.png", 512); err != nil {
		t.Fatalf("second decode once the budget is free: %v", err)
	}
}

// An image that needs more than the whole budget is refused at once rather
// than waiting for memory that can never be free.
func TestDecodeScaled_RefusesAnImageOverTheWholeBudget(t *testing.T) {
	useBudget(t, 1<<20)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, _, err := DecodeScaled(ctx, bytes.NewReader(pngOf(t, 1024, 1024)), "big.png", 512); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("got %v, want ErrTooLarge", err)
	}
}
