package main

import (
	"bytes"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestWorldOverviewSparseAndCached(t *testing.T) {
	s := NewServer()
	// Larger than the live world's bounding box; also cover negative coordinates.
	for _, cid := range []ChunkID{{X: -500, Y: -5000}, {X: 800, Y: 5000}} {
		s.overviewTiles[cid] = &overviewTile{LOD1: [1]byte{2}}
	}
	rec := httptest.NewRecorder()
	s.handleWorldOverview(rec, httptest.NewRequest("GET", "/overview/world.png", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "image/png" {
		t.Fatalf("response %d %s", rec.Code, rec.Header().Get("Content-Type"))
	}
	if rec.Header().Get("X-Overview-Origin-X") != "-500" || rec.Header().Get("X-Overview-Origin-Y") != "-5000" {
		t.Fatal("incorrect world origin")
	}
	scale := s.worldOverview.chunksPerPixel
	if scale <= 1 {
		t.Fatal("large world did not select a coarser level")
	}
	img, err := png.Decode(bytes.NewReader(rec.Body.Bytes()))
	if err != nil {
		t.Fatal(err)
	}
	paletted := img.(*image.Paletted)
	w, h := img.Bounds().Dx(), img.Bounds().Dy()
	if w > worldOverviewMaxSide || h > worldOverviewMaxSide || w*h > worldOverviewMaxPixels ||
		int64(w)*scale < 1301 || int64(h)*scale < 10001 {
		t.Fatalf("world coverage or bounds incorrect: %dx%d at scale %d", w, h, scale)
	}
	if paletted.ColorIndexAt(0, 0) == 0 || paletted.ColorIndexAt(w-1, h-1) == 0 ||
		paletted.ColorIndexAt(w/2, h/2) != 0 {
		t.Fatal("sparse endpoints lost or empty space filled")
	}
	etag := rec.Header().Get("ETag")
	s.overviewTiles[ChunkID{X: 10000, Y: 10000}] = &overviewTile{LOD1: [1]byte{3}}
	req := httptest.NewRequest("GET", "/overview/world.png", nil)
	req.Header.Set("If-None-Match", etag)
	rec = httptest.NewRecorder()
	s.handleWorldOverview(rec, req)
	if rec.Code != http.StatusNotModified {
		t.Fatalf("cached snapshot not reused: %d", rec.Code)
	}
	s.worldOverview.builtAt = time.Now().Add(-worldOverviewTTL)
	rec = httptest.NewRecorder()
	s.handleWorldOverview(rec, req)
	if rec.Code != http.StatusOK || rec.Header().Get("ETag") == etag {
		t.Fatal("newly explored bounds not incorporated after refresh")
	}
}

func TestWorldOverviewEmptyAndExtreme(t *testing.T) {
	s := NewServer()
	img, _, scale := s.worldOverviewImage()
	if img.Bounds().Dx() != 1 || img.Bounds().Dy() != 1 || scale != 1 {
		t.Fatal("empty world must remain navigable")
	}
	s.overviewTiles[ChunkID{X: -1_000_000, Y: -1_000_000}] = &overviewTile{LOD1: [1]byte{0}}
	s.overviewTiles[ChunkID{X: 1_000_000, Y: 1_000_000}] = &overviewTile{LOD1: [1]byte{2}}
	img, _, scale = s.worldOverviewImage()
	if len(img.Pix) > worldOverviewMaxPixels || img.Pix[0] == 0 || img.Pix[len(img.Pix)-1] == 0 {
		t.Fatal("extreme world exceeded budget or lost isolated occupied chunks")
	}
}

func BenchmarkWorldOverview55kChunks(b *testing.B) {
	s := NewServer()
	for i := range 55000 {
		cid := ChunkID{X: int64(i%1174) - 587, Y: int64(i*79%4445) - 2222}
		s.overviewTiles[cid] = &overviewTile{LOD1: [1]byte{byte(2 + i%8)}}
	}
	b.Run("cold", func(b *testing.B) {
		b.ReportAllocs()
		for range b.N {
			s.worldOverview.builtAt = time.Time{}
			if _, _, _, err := s.worldOverviewFile(); err != nil {
				b.Fatal(err)
			}
		}
	})
	b.Run("cached", func(b *testing.B) {
		b.ReportAllocs()
		for range b.N {
			if _, _, _, err := s.worldOverviewFile(); err != nil {
				b.Fatal(err)
			}
		}
	})
}
