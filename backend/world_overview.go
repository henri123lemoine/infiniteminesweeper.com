package main

import (
	"bytes"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"strconv"
	"sync"
	"time"
)

const (
	worldOverviewTTL       = 30 * time.Second
	worldOverviewMaxSide   = 2048
	worldOverviewMaxPixels = 1 << 20
)

type worldOverviewCache struct {
	mu             sync.Mutex
	builtAt        time.Time
	file           *staticFile
	origin         ChunkID
	chunksPerPixel int64
}

type worldOverviewColor struct {
	r, g, b, count uint64
}

// Only occupied chunks contribute: a distant narrow trail must remain visible.
func (s *Server) worldOverviewImage() (*image.Paletted, ChunkID, int64) {
	s.stateMu.RLock()
	minX, minY, maxX, maxY, ok := s.overviewBoundsLocked()
	if !ok {
		minX, minY, maxX, maxY = 0, 0, 0, 0
	}
	spanX, spanY := maxX-minX+1, maxY-minY+1
	scale := int64(1)
	width, height := spanX, spanY
	for width > worldOverviewMaxSide || height > worldOverviewMaxSide || width*height > worldOverviewMaxPixels {
		scale *= 2
		width, height = (spanX-1)/scale+1, (spanY-1)/scale+1
	}
	origin := ChunkID{X: minX, Y: minY}
	img := image.NewPaletted(image.Rect(0, 0, int(width), int(height)), overviewColorPalette)
	if scale == 1 {
		for cid, tile := range s.overviewTiles {
			img.Pix[(cid.Y-minY)*width+cid.X-minX] = visibleWorldColor(tile.LOD1[0])
		}
		s.stateMu.RUnlock()
		return img, origin, scale
	}

	// Copy the palette values before aggregating so the game lock stays short.
	type chunkColor struct {
		index int64
		color byte
	}
	chunks := make([]chunkColor, 0, len(s.overviewTiles))
	for cid, tile := range s.overviewTiles {
		index := ((cid.Y-minY)/scale)*width + (cid.X-minX)/scale
		chunks = append(chunks, chunkColor{index, tile.LOD1[0]})
	}
	s.stateMu.RUnlock()

	colors := make(map[int64]worldOverviewColor, min(len(chunks), int(width*height)))
	for _, chunk := range chunks {
		c := colors[chunk.index]
		rgb := overviewPaletteRGB[chunk.color]
		c.r += uint64(overviewToFilterSpace[rgb[0]])
		c.g += uint64(overviewToFilterSpace[rgb[1]])
		c.b += uint64(overviewToFilterSpace[rgb[2]])
		c.count++
		colors[chunk.index] = c
	}
	for index, c := range colors {
		img.Pix[index] = visibleWorldColor(quantizeOverviewColor(
			overviewFromFilterSpace[c.r/c.count],
			overviewFromFilterSpace[c.g/c.count],
			overviewFromFilterSpace[c.b/c.count],
		))
	}
	return img, origin, scale
}

func visibleWorldColor(index byte) byte {
	if overviewPaletteRGB[index] == overviewPaletteRGB[0] {
		return 2
	}
	return index
}

func (s *Server) worldOverviewFile() (*staticFile, ChunkID, int64, error) {
	c := &s.worldOverview
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.file != nil && time.Since(c.builtAt) < worldOverviewTTL {
		return c.file, c.origin, c.chunksPerPixel, nil
	}
	img, origin, scale := s.worldOverviewImage()
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, img); err != nil {
		return nil, ChunkID{}, 0, err
	}
	file, err := newStaticFile("world.png", buf.Bytes())
	if err != nil {
		return nil, ChunkID{}, 0, err
	}
	// Metadata and pixels must share a validator even if identical pixels move.
	file.etag += fmt.Sprintf("-%d-%d-%d", origin.X, origin.Y, scale)
	c.file, c.origin, c.chunksPerPixel, c.builtAt = file, origin, scale, time.Now()
	return file, origin, scale, nil
}

func (s *Server) handleWorldOverview(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	file, origin, scale, err := s.worldOverviewFile()
	if err != nil {
		http.Error(w, "world overview unavailable", http.StatusInternalServerError)
		return
	}
	w.Header().Set("X-Overview-Origin-X", strconv.FormatInt(origin.X, 10))
	w.Header().Set("X-Overview-Origin-Y", strconv.FormatInt(origin.Y, 10))
	w.Header().Set("X-Overview-Chunks-Per-Pixel", strconv.FormatInt(scale, 10))
	serveStaticFile(w, r, "world.png", file, "public, max-age=30")
}
