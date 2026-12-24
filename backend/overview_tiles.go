package main

import (
	"bytes"
	"container/list"
	"context"
	"image"
	"image/png"
	"net/http"
	"runtime"
	"strconv"
)

const overviewCacheMaxBytes = 16 << 20

type overviewTileID struct {
	level int
	x, y  int64
}

func overviewTileOf(cid ChunkID, level int) overviewTileID {
	const chunksPerTile = 2 // log2, at level 0
	return overviewTileID{level, cid.X >> (level + chunksPerTile), cid.Y >> (level + chunksPerTile)}
}

type overviewCacheEntry struct {
	id   overviewTileID
	file *staticFile // nil while the tile is being built
}

// overviewCache is an LRU of encoded tiles. A tile stays only while its pixels
// match the world. Guarded by stateMu.
type overviewCache struct {
	entries map[overviewTileID]*list.Element
	lru     list.List
	bytes   int
}

func (c *overviewCache) clear() {
	c.entries = make(map[overviewTileID]*list.Element)
	c.lru.Init()
	c.bytes = 0
}

func (c *overviewCache) get(id overviewTileID) *staticFile {
	element := c.entries[id]
	if element == nil {
		return nil
	}
	c.lru.MoveToFront(element)
	return element.Value.(*overviewCacheEntry).file
}

func (c *overviewCache) remove(id overviewTileID) {
	if element := c.entries[id]; element != nil {
		if file := element.Value.(*overviewCacheEntry).file; file != nil {
			c.bytes -= len(file.data)
		}
		c.lru.Remove(element)
		delete(c.entries, id)
	}
}

// reserve marks a tile as being built. If the world changes under it, the
// reservation is removed and fill drops the outdated result.
func (c *overviewCache) reserve(id overviewTileID) *list.Element {
	c.remove(id)
	element := c.lru.PushFront(&overviewCacheEntry{id: id})
	c.entries[id] = element
	return element
}

func (c *overviewCache) fill(element *list.Element, file *staticFile) {
	entry := element.Value.(*overviewCacheEntry)
	if c.entries[entry.id] != element {
		return
	}
	if file == nil {
		c.remove(entry.id)
		return
	}
	entry.file = file
	c.bytes += len(file.data)
	for c.bytes > overviewCacheMaxBytes {
		c.remove(c.lru.Back().Value.(*overviewCacheEntry).id)
	}
}

// renderOverviewTile returns nil for an unexplored tile. It takes the world
// lock for one group of blocks at a time so that gameplay can progress.
func (s *Server) renderOverviewTile(id overviewTileID) *image.Paletted {
	side := overviewBlockSide(id.level)
	blocks := overviewTileSide / side
	originX, originY := id.x*int64(blocks), id.y*int64(blocks)
	step := min(blocks, overviewGroup)
	if id.level < 2 {
		step = 4 // these blocks are rendered from cells, not looked up
	}
	var img *image.Paletted
	for y0 := 0; y0 < blocks; y0 += step {
		for x0 := 0; x0 < blocks; x0 += step {
			s.stateMu.RLock()
			group := ChunkID{X: (originX + int64(x0)) >> 5, Y: (originY + int64(y0)) >> 5}
			if s.overviewSumsAt(max(id.level, overviewChunkLevel) + 5)[group].chunks == 0 {
				s.stateMu.RUnlock()
				continue
			}
			for y := y0; y < y0+step; y++ {
				for x := x0; x < x0+step; x++ {
					pixels := s.overviewBlockLocked(id.level, ChunkID{X: originX + int64(x), Y: originY + int64(y)})
					if pixels == nil {
						continue
					}
					if img == nil {
						img = image.NewPaletted(image.Rect(0, 0, overviewTileSide, overviewTileSide), overviewColorPalette)
					}
					for row := range side {
						copy(img.Pix[(y*side+row)*overviewTileSide+x*side:], pixels[row*side:(row+1)*side])
					}
				}
			}
			s.stateMu.RUnlock()
			runtime.Gosched()
		}
	}
	return img
}

type pngBufferPool struct{ buffers chan *png.EncoderBuffer }

func (p pngBufferPool) Get() *png.EncoderBuffer {
	select {
	case b := <-p.buffers:
		return b
	default:
		return nil
	}
}

func (p pngBufferPool) Put(b *png.EncoderBuffer) {
	select {
	case p.buffers <- b:
	default:
	}
}

var overviewPNG = png.Encoder{
	CompressionLevel: png.BestSpeed,
	BufferPool:       pngBufferPool{make(chan *png.EncoderBuffer, 1)},
}

// overviewTileFile returns a tile and the revision its pixels are at least as
// new as. The file is nil if the tile is unexplored.
func (s *Server) overviewTileFile(ctx context.Context, id overviewTileID) (*staticFile, uint64, error) {
	s.stateMu.Lock()
	file, revision := s.overviewCache.get(id), s.overviewRevision
	s.stateMu.Unlock()
	if file != nil {
		return file, revision, nil
	}

	// One build at a time: the game has a single core.
	select {
	case s.overviewBuild <- struct{}{}:
		defer func() { <-s.overviewBuild }()
	case <-ctx.Done():
		return nil, 0, ctx.Err()
	}
	s.stateMu.Lock()
	file, revision = s.overviewCache.get(id), s.overviewRevision
	if file != nil {
		s.stateMu.Unlock()
		return file, revision, nil
	}
	reservation := s.overviewCache.reserve(id)
	s.stateMu.Unlock()

	var err error
	if img := s.renderOverviewTile(id); img != nil {
		var buf bytes.Buffer
		if err = overviewPNG.Encode(&buf, img); err == nil {
			file, err = newStaticFile("tile.png", buf.Bytes())
		}
	}
	s.stateMu.Lock()
	s.overviewCache.fill(reservation, file)
	s.stateMu.Unlock()
	return file, revision, err
}

func (s *Server) handleOverviewTile(w http.ResponseWriter, r *http.Request) {
	level, errLevel := strconv.Atoi(r.PathValue("level"))
	x, errX := strconv.ParseInt(r.PathValue("x"), 10, 32)
	y, errY := strconv.ParseInt(r.PathValue("y"), 10, 32)
	if errLevel != nil || errX != nil || errY != nil || level < 0 || level > overviewMaxLevel {
		http.NotFound(w, r)
		return
	}
	file, revision, err := s.overviewTileFile(r.Context(), overviewTileID{level, x, y})
	if err != nil {
		http.Error(w, "overview unavailable", http.StatusServiceUnavailable)
		return
	}
	s.overviewTileRequests.Add(1)
	w.Header().Set("X-Overview-Revision", strconv.FormatUint(revision, 10))
	if file == nil {
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusNoContent)
		return
	}
	serveStaticFile(w, r, "tile.png", file, "no-cache")
}
