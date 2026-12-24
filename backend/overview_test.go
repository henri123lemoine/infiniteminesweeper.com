package main

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"

	pb "github.com/henri123lemoine/infiniteminesweeper.com/backend/gen/proto"
)

func overviewTestChunk(seed uint32) *ChunkBits {
	bits := &ChunkBits{}
	for i := seed % 11; i < 4096; i += 17 + seed%7 {
		bits[i>>6] |= 1 << (i & 63)
	}
	return bits
}

func overviewTestServer(chunks ...ChunkID) *Server {
	s := NewServer()
	for i, cid := range chunks {
		s.chunks[cid] = overviewTestChunk(uint32(i))
	}
	s.rebuildOverviewLocked()
	return s
}

func overviewGet(s *Server, path, etag string) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /overview/{level}/{x}/{y}", s.handleOverviewTile)
	r := httptest.NewRequest("GET", "/overview/"+path, nil)
	r.Header.Set("If-None-Match", etag)
	w := httptest.NewRecorder()
	mux.ServeHTTP(w, r)
	return w
}

func overviewDecode(t *testing.T, w *httptest.ResponseRecorder) *image.Paletted {
	t.Helper()
	img, err := png.Decode(bytes.NewReader(w.Body.Bytes()))
	if err != nil {
		t.Fatalf("status %d: %v", w.Code, err)
	}
	return img.(*image.Paletted)
}

func TestOverviewTilesPlaceBlocksAtEveryLevel(t *testing.T) {
	chunks := []ChunkID{{0, 0}, {-1, -1}, {-130, 77}, {900, -4000}}
	s := overviewTestServer(chunks...)
	for level := range overviewMaxLevel + 1 {
		for _, cid := range chunks {
			tile := overviewTileOf(cid, level)
			img := overviewDecode(t, overviewGet(s, fmt.Sprintf("%d/%d/%d", level, tile.x, tile.y), ""))
			if img.Rect.Dx() != overviewTileSide || img.Rect.Dy() != overviewTileSide {
				t.Fatalf("level %d: tile is %v", level, img.Rect)
			}
			block, side := overviewBlockOf(cid, level), overviewBlockSide(level)
			want := s.overviewBlockLocked(level, block)
			x := int(block.X)*side - int(tile.x)*overviewTileSide
			y := int(block.Y)*side - int(tile.y)*overviewTileSide
			for i, index := range want {
				if got := img.ColorIndexAt(x+i%side, y+i/side); got != index {
					t.Fatalf("level %d chunk %v pixel %d = %d, want %d", level, cid, i, got, index)
				}
			}
			if level >= overviewChunkLevel && overviewPaletteRGB[want[0]] == overviewPaletteRGB[mmUnseen] {
				t.Fatalf("level %d hides the isolated chunk %v", level, cid)
			}
		}
	}
}

func TestOverviewUnexploredAndInvalidTiles(t *testing.T) {
	s := overviewTestServer(ChunkID{})
	for path, want := range map[string]int{
		"0/5000/5000": http.StatusNoContent, "5/-400/3": http.StatusNoContent,
		"11/2147483647/-2147483648": http.StatusNoContent,
		"12/0/0":                    http.StatusNotFound, "-1/0/0": http.StatusNotFound,
		"3/99999999999/0": http.StatusNotFound, "3/a/0": http.StatusNotFound,
	} {
		if w := overviewGet(s, path, ""); w.Code != want {
			t.Errorf("%s = %d, want %d", path, w.Code, want)
		}
	}
	if len(s.overviewCache.entries) != 0 || s.overviewCache.bytes != 0 {
		t.Fatal("unexplored tiles took up cache space")
	}
}

func TestOverviewTileCacheFollowsTheWorld(t *testing.T) {
	cid := ChunkID{X: 3, Y: 2}
	s := overviewTestServer(cid, ChunkID{X: 5000})
	first := overviewGet(s, "4/0/0", "")
	etag := first.Header().Get("ETag")
	if w := overviewGet(s, "4/0/0", etag); w.Code != http.StatusNotModified {
		t.Fatalf("unchanged tile = %d", w.Code)
	}

	// A change elsewhere advances the revision, but keeps the tile.
	s.setCellFlagged(ChunkID{X: 5000}, 9, 11, 1, &map[ChunkID][]*pb.FlagPlacement{})
	s.broadcastOverview()
	w := overviewGet(s, "4/0/0", etag)
	if w.Code != http.StatusNotModified || w.Header().Get("X-Overview-Revision") != strconv.FormatUint(s.overviewRevision, 10) {
		t.Fatalf("status %d at revision %s, want 304 at %d", w.Code, w.Header().Get("X-Overview-Revision"), s.overviewRevision)
	}

	for cell := range uint32(2048) {
		s.setCellFlagged(cid, cell, 11, 1, &map[ChunkID][]*pb.FlagPlacement{})
	}
	s.broadcastOverview()
	if w := overviewGet(s, "4/0/0", etag); w.Code != http.StatusOK {
		t.Fatalf("changed tile = %d", w.Code)
	}
}

func TestOverviewChangeDuringBuildIsNotCached(t *testing.T) {
	cid := ChunkID{}
	s := overviewTestServer(cid)
	id := overviewTileOf(cid, 3)
	reservation := s.overviewCache.reserve(id)
	s.overviewDirty[cid] = struct{}{}
	s.refreshOverviewDirtyLocked()
	s.overviewCache.fill(reservation, &staticFile{data: []byte("outdated")})
	if s.overviewCache.get(id) != nil || s.overviewCache.bytes != 0 {
		t.Fatal("a tile built from a previous world was cached")
	}
}

func TestOverviewCacheStaysWithinBudget(t *testing.T) {
	c := &overviewCache{}
	c.clear()
	file := &staticFile{data: make([]byte, overviewCacheMaxBytes/4)}
	for x := range int64(6) {
		c.fill(c.reserve(overviewTileID{x: x}), file)
		c.get(overviewTileID{x: 0})
	}
	if c.bytes > overviewCacheMaxBytes || len(c.entries) != 4 || c.lru.Len() != 4 {
		t.Fatalf("%d bytes in %d entries", c.bytes, len(c.entries))
	}
	if c.get(overviewTileID{x: 0}) == nil || c.get(overviewTileID{x: 1}) != nil {
		t.Fatal("eviction ignored recent use")
	}
}

func TestOverviewStopsWaitingForAbortedRequests(t *testing.T) {
	s := overviewTestServer(ChunkID{})
	s.overviewBuild <- struct{}{}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, _, err := s.overviewTileFile(ctx, overviewTileID{}); err == nil {
		t.Fatal("aborted request was rendered")
	}
}

func TestOverviewIncrementalUpdatesMatchRebuild(t *testing.T) {
	chunks := []ChunkID{{0, 0}, {1, 0}, {-40, 9}, {700, -3000}}
	s := overviewTestServer(chunks...)
	for i, cid := range chunks {
		for cell := range uint32(300 * (i + 1)) {
			s.setCellFlagged(cid, cell, 11+cell%8, 1, &map[ChunkID][]*pb.FlagPlacement{})
		}
	}
	delete(s.chunks, chunks[1])
	delete(s.flags, chunks[1])
	s.overviewDirty[chunks[1]] = struct{}{}
	s.refreshOverviewDirtyLocked()
	got, sums := s.overviewChunks, s.overviewSums
	s.rebuildOverviewLocked()
	if len(got) != len(s.overviewChunks) {
		t.Fatalf("%d chunks, want %d", len(got), len(s.overviewChunks))
	}
	for cid, chunk := range s.overviewChunks {
		if *got[cid] != *chunk {
			t.Errorf("chunk %v differs from a rebuild", cid)
		}
	}
	for i := range sums {
		if len(sums[i]) != len(s.overviewSums[i]) {
			t.Errorf("sums %d: %d entries, want %d", i, len(sums[i]), len(s.overviewSums[i]))
		}
		for id, sum := range s.overviewSums[i] {
			if sums[i][id] != sum {
				t.Errorf("sum %d %v = %v, want %v", i, id, sums[i][id], sum)
			}
		}
	}
}

func overviewSubscriber(s *Server, regions ...*pb.OverviewRegion) *Player {
	p := &Player{Send: make(chan []byte, 16), done: make(chan struct{})}
	s.handleOverviewSubscribe(p, &pb.OverviewSubscribe{Id: 7, Regions: regions})
	return p
}

func TestOverviewPatchesFollowSubscribedRegions(t *testing.T) {
	cid := ChunkID{X: -2, Y: 3}
	s := overviewTestServer(cid)
	near := &pb.OverviewRegion{Level: 3, X: -1, Y: 0, Width: 2, Height: 2}
	coarse := &pb.OverviewRegion{Level: 8, X: -1, Y: 0, Width: 1, Height: 1}
	a, b := overviewSubscriber(s, near, coarse), overviewSubscriber(s, near)
	outside := overviewSubscriber(s, &pb.OverviewRegion{Level: 3, X: 5, Y: 5, Width: 1, Height: 1})
	for _, p := range []*Player{a, b, outside} {
		ack := decodePBMsg(t, <-p.Send).GetOverviewSubscribed()
		if ack == nil || ack.Id != 7 || ack.Revision != s.overviewRevision {
			t.Fatalf("subscription reply %v", ack)
		}
	}
	s.setCellFlagged(cid, 5, 11, 2, &map[ChunkID][]*pb.FlagPlacement{})
	s.setCellFlagged(ChunkID{X: -1, Y: 3}, 5, 11, 2, &map[ChunkID][]*pb.FlagPlacement{})
	s.broadcastOverview()
	if len(a.Send) != 2 || len(b.Send) != 1 || len(outside.Send) != 0 {
		t.Fatalf("patches sent: %d, %d, %d", len(a.Send), len(b.Send), len(outside.Send))
	}
	for len(a.Send) > 0 {
		patch := decodePBMsg(t, <-a.Send).GetOverviewPatch()
		want := map[uint32]int{3: 2, 8: 1}[patch.Level]
		if patch.Revision != s.overviewRevision || len(patch.Blocks) != want {
			t.Fatalf("level %d patch has %d blocks at revision %d", patch.Level, len(patch.Blocks), patch.Revision)
		}
		for _, block := range patch.Blocks {
			if !bytes.Equal(block.Pixels, s.overviewBlockLocked(int(patch.Level), ChunkID{int64(block.X), int64(block.Y)})) {
				t.Fatal("patch differs from the world")
			}
		}
	}

	s.handleOverviewSubscribe(b, &pb.OverviewSubscribe{})
	if _, subscribed := s.overviewSubs[b]; subscribed {
		t.Fatal("empty subscription kept a player subscribed")
	}
	for _, bad := range []*pb.OverviewRegion{
		{Level: overviewMaxLevel + 1, Width: 1, Height: 1}, {Width: 1}, {Width: maxOverviewRegionSide + 1, Height: 1},
	} {
		if p := overviewSubscriber(s, bad); len(p.Send) != 0 || s.overviewSubs[p] != nil {
			t.Fatalf("accepted region %v", bad)
		}
	}
}

func TestOverviewAveragesColor(t *testing.T) {
	checkers := make([]byte, ChunkSize*ChunkSize)
	bottomEdge := bytes.Repeat([]byte{mmEmpty0}, ChunkSize*ChunkSize)
	for i := range checkers {
		checkers[i] = byte((i/ChunkSize + i) & 1)
		if i/ChunkSize >= 60 {
			bottomEdge[i] = mmMine
		}
	}
	chunk := newOverviewChunk(checkers)
	want := halveOverview(checkers)[0]
	if c := overviewPaletteRGB[want]; c[0] < 100 || c[0] > 0xc0 {
		t.Fatalf("mixed cells average to %v", c)
	}
	for _, side := range []int{1, 2, 4, 8, 16} {
		for _, index := range chunk.pixels(side) {
			if index != want {
				t.Fatalf("side %d: equal mixtures differ", side)
			}
		}
	}
	edge := newOverviewChunk(bottomEdge).pixels(16)
	if edge[0] != mmEmpty0 || edge[255] != mmMine {
		t.Fatal("uniform blocks changed color")
	}
}

func overviewBenchWorld(chunks int) *Server {
	s := NewServer()
	for i := range chunks {
		s.setOverviewChunkLocked(ChunkID{X: int64(i%1174) - 587, Y: int64(i*79%4445) - 2222}, &overviewChunk{mean: [3]uint8{220, 220, 220}})
	}
	return s
}

func BenchmarkOverviewTile(b *testing.B) {
	s := overviewBenchWorld(55000)
	dense := NewServer()
	for i := range int64(65536) {
		dense.setOverviewChunkLocked(ChunkID{X: i % 256, Y: i / 256}, &overviewChunk{side1: [1]byte{byte(i % 200)}})
	}
	run := func(name string, s *Server, id overviewTileID) {
		b.Run(name, func(b *testing.B) {
			b.ReportAllocs()
			for b.Loop() {
				s.overviewCache.clear()
				if _, _, err := s.overviewTileFile(context.Background(), id); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
	run("sparse-level5", s, overviewTileID{level: 5})
	run("sparse-level11", s, overviewTileID{level: 11})
	run("dense-level6", dense, overviewTileID{level: 6})
	run("unexplored-level6", s, overviewTileID{6, 1000, 1000})
	cells := NewServer()
	for i := range int64(64) {
		cells.chunks[ChunkID{X: i % 8, Y: i / 8}] = overviewTestChunk(uint32(i))
	}
	cells.rebuildOverviewLocked()
	run("cells-level0", cells, overviewTileID{})
	run("cells-level1", cells, overviewTileID{level: 1})
}
