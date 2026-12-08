package imaging

import (
	"image"
	"sync/atomic"

	"golang.org/x/image/draw"
	"golang.org/x/sync/semaphore"
)

// DefaultMemoryBudget is the memory every decode in the process may hold at
// once, unless SetMemoryBudget says otherwise.
const DefaultMemoryBudget int64 = 1 << 30

// memoryBudget is the memory decodes share. A decode takes its estimated
// cost from it before allocating, and gives it back once only the scaled
// image is left, so decodes past the budget wait instead of running at once.
type memoryBudget struct {
	size int64
	sem  *semaphore.Weighted
}

var budget atomic.Pointer[memoryBudget]

func init() { SetMemoryBudget(DefaultMemoryBudget) }

// SetMemoryBudget sets the bytes that every decode in the process may hold at
// once. An image that needs more than all of it is refused with ErrTooLarge.
// Call it at startup, before any decode: a decode already holding its share
// returns it to the budget it took it from.
func SetMemoryBudget(bytes int64) {
	budget.Store(&memoryBudget{size: bytes, sem: semaphore.NewWeighted(bytes)})
}

// costSlack covers the decoder's own buffers, such as a PNG's rows, which do
// not grow with the image, and the header read before the decode: up to
// headerCap, in a buffer that may have doubled past it.
const costSlack = 1<<20 + 2*headerCap

// decodeCost estimates the bytes decoding h and scaling it to maxEdge hold
// at their peak. The decoded image lives throughout. Beside it, the decoder
// first holds its transient and held buffers, then the scaler holds its
// buffer and the scaled image. A quarter more covers the garbage a decode makes faster
// than the collector frees it, as decoders that read a pixel at a time do.
func decodeCost(h header, maxEdge int) int64 {
	w, ht := int64(h.width), int64(h.height)
	pixels := w * ht
	var scaling int64
	if tw, th := scaledSize(h.width, h.height, maxEdge); tw != h.width || th != h.height {
		// draw's kernel scalers hold four float64s for each pixel of a
		// buffer the target's width by the source's height.
		scaling = int64(tw)*ht*32 + int64(tw)*int64(th)*4
	}
	peak := pixels*h.imageBytes + max(pixels*h.transientBytes+h.heldBytes, scaling)
	return peak*5/4 + costSlack
}

// scaledSize is w×h scaled so its longer edge is maxEdge, keeping its aspect
// ratio. An image already within maxEdge keeps its size: upscaling a small
// icon only blurs it.
func scaledSize(w, h, maxEdge int) (int, int) {
	if w <= maxEdge && h <= maxEdge {
		return w, h
	}
	var tw, th int
	if w >= h {
		tw, th = maxEdge, h*maxEdge/w
	} else {
		tw, th = w*maxEdge/h, maxEdge
	}
	return max(tw, 1), max(th, 1)
}

// scale returns src scaled so its longer edge is at most maxEdge.
func scale(src image.Image, maxEdge int) image.Image {
	b := src.Bounds()
	tw, th := scaledSize(b.Dx(), b.Dy(), maxEdge)
	if tw == b.Dx() && th == b.Dy() {
		return src
	}
	dst := image.NewRGBA(image.Rect(0, 0, tw, th))
	draw.CatmullRom.Scale(dst, dst.Bounds(), src, b, draw.Over, nil)
	return dst
}
