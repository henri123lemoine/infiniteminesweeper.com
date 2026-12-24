package main

import (
	"time"

	pb "github.com/henri123lemoine/infiniteminesweeper.com/backend/gen/proto"
)

// The overview is a pyramid of 256×256 px tiles: a pixel at level L averages
// 2^L × 2^L cells. It is assembled from blocks, which are whole chunks up to
// overviewChunkLevel (one pixel per chunk) and single pixels above it.
const (
	overviewTileSide   = 256
	overviewChunkLevel = 6
	overviewMaxLevel   = 11

	// Sums extend past the served levels so that every overviewGroup of blocks
	// has one ancestor telling whether anything in it is explored.
	overviewGroup    = 32
	overviewTopLevel = overviewMaxLevel + 5

	maxOverviewRegions    = 4
	maxOverviewRegionSide = 64
)

// overviewChunk holds a chunk's pixels for levels 2 to 6.
type overviewChunk struct {
	mean   [3]uint8
	side1  [1]byte
	side2  [4]byte
	side4  [16]byte
	side8  [64]byte
	side16 [256]byte
}

func (c *overviewChunk) pixels(side int) []byte {
	switch side {
	case 1:
		return c.side1[:]
	case 2:
		return c.side2[:]
	case 4:
		return c.side4[:]
	case 8:
		return c.side8[:]
	case 16:
		return c.side16[:]
	}
	return nil
}

// overviewSum accumulates the means of the explored chunks under one pixel
// above overviewChunkLevel. Unexplored chunks don't dilute it, so thin trails
// stay visible at any zoom.
type overviewSum struct {
	r, g, b, chunks uint64
}

func overviewBlockSide(level int) int {
	return max(1, ChunkSize>>level)
}

func overviewBlockOf(cid ChunkID, level int) ChunkID {
	shift := max(0, level-overviewChunkLevel)
	return ChunkID{X: cid.X >> shift, Y: cid.Y >> shift}
}

func (s *Server) overviewSumsAt(level int) map[ChunkID]overviewSum {
	return s.overviewSums[level-overviewChunkLevel-1]
}

func (s *Server) setOverviewChunkLocked(cid ChunkID, chunk *overviewChunk) {
	old := s.overviewChunks[cid]
	if chunk == nil {
		delete(s.overviewChunks, cid)
	} else {
		s.overviewChunks[cid] = chunk
	}
	for level := overviewChunkLevel + 1; level <= overviewTopLevel; level++ {
		sums, id := s.overviewSumsAt(level), overviewBlockOf(cid, level)
		sum := sums[id]
		if old != nil {
			sum.r -= uint64(old.mean[0])
			sum.g -= uint64(old.mean[1])
			sum.b -= uint64(old.mean[2])
			sum.chunks--
		}
		if chunk != nil {
			sum.r += uint64(chunk.mean[0])
			sum.g += uint64(chunk.mean[1])
			sum.b += uint64(chunk.mean[2])
			sum.chunks++
		}
		if sum.chunks == 0 {
			delete(sums, id)
		} else {
			sums[id] = sum
		}
	}
}

// overviewBlockLocked returns a block's pixels, or nil if it is unexplored.
func (s *Server) overviewBlockLocked(level int, id ChunkID) []byte {
	if level > overviewChunkLevel {
		sum, ok := s.overviewSumsAt(level)[id]
		if !ok {
			return nil
		}
		return []byte{exploredOverviewColor(
			uint32(sum.r/sum.chunks), uint32(sum.g/sum.chunks), uint32(sum.b/sum.chunks),
		)}
	}
	if level >= 2 {
		if chunk := s.overviewChunks[id]; chunk != nil {
			return chunk.pixels(overviewBlockSide(level))
		}
		return nil
	}
	full := s.computeFullTileData(id)
	if full == nil || level == 0 {
		return full
	}
	return halveOverview(full)
}

func (s *Server) rebuildOverviewLocked() {
	s.overviewChunks = make(map[ChunkID]*overviewChunk, len(s.chunks)+len(s.flags))
	for i := range s.overviewSums {
		s.overviewSums[i] = make(map[ChunkID]overviewSum)
	}
	s.minimapCache16 = make(map[ChunkID][]byte, len(s.chunks)+len(s.flags))
	add := func(cid ChunkID) {
		if s.overviewChunks[cid] != nil {
			return
		}
		if full := s.computeFullTileData(cid); full != nil {
			s.setOverviewChunkLocked(cid, newOverviewChunk(full))
			s.minimapCache16[cid] = downsampleTo(cid, full, 16)
		}
	}
	for cid := range s.chunks {
		add(cid)
	}
	for cid := range s.flags {
		add(cid)
	}
	clear(s.overviewDirty)
	s.overviewCache.clear()
	s.overviewRevision++
}

func (s *Server) refreshOverviewDirtyLocked() []ChunkID {
	if len(s.overviewDirty) == 0 {
		return nil
	}
	s.overviewRevision++
	dirty := make([]ChunkID, 0, len(s.overviewDirty))
	for cid := range s.overviewDirty {
		dirty = append(dirty, cid)
		var chunk *overviewChunk
		if full := s.computeFullTileData(cid); full != nil {
			chunk = newOverviewChunk(full)
		}
		s.setOverviewChunkLocked(cid, chunk)
		for level := range overviewMaxLevel + 1 {
			s.overviewCache.remove(overviewTileOf(cid, level))
		}
	}
	clear(s.overviewDirty)
	return dirty
}

// overviewRegion is a rectangle of tiles at one level that a player sees.
type overviewRegion struct {
	level         int
	x, y          int64
	width, height int64
}

func (r overviewRegion) contains(t overviewTileID) bool {
	return t.level == r.level && t.x >= r.x && t.y >= r.y && t.x < r.x+r.width && t.y < r.y+r.height
}

func (s *Server) overviewPatchLocked(region overviewRegion, dirty []ChunkID) *pb.Msg {
	var blocks []*pb.OverviewBlock
	seen := make(map[ChunkID]struct{})
	for _, cid := range dirty {
		if !region.contains(overviewTileOf(cid, region.level)) {
			continue
		}
		id := overviewBlockOf(cid, region.level)
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		blocks = append(blocks, &pb.OverviewBlock{
			X: int32(id.X), Y: int32(id.Y), Pixels: s.overviewBlockLocked(region.level, id),
		})
	}
	if blocks == nil {
		return nil
	}
	return &pb.Msg{Payload: &pb.Msg_OverviewPatch{OverviewPatch: &pb.OverviewPatch{
		Level: uint32(region.level), Revision: s.overviewRevision, Blocks: blocks,
	}}}
}

func (s *Server) broadcastOverview() {
	type patch struct {
		msg     *pb.Msg
		players []*Player
	}
	s.stateMu.Lock()
	dirty := s.refreshOverviewDirtyLocked()
	if dirty == nil {
		s.stateMu.Unlock()
		return
	}
	patches := make(map[overviewRegion]*patch)
	for player, regions := range s.overviewSubs {
		for _, region := range regions {
			p := patches[region]
			if p == nil {
				p = &patch{msg: s.overviewPatchLocked(region, dirty)}
				patches[region] = p
			}
			p.players = append(p.players, player)
		}
	}
	s.stateMu.Unlock()

	for _, p := range patches {
		if p.msg == nil {
			continue
		}
		data := mustProto(p.msg)
		s.overviewPatchWireBytes.Add(uint64(len(data) * len(p.players)))
		for _, player := range p.players {
			sendOverview(player, data)
		}
	}
}

func (s *Server) runOverviewBroadcaster() {
	ticker := time.NewTicker(50 * time.Millisecond)
	defer ticker.Stop()
	for range ticker.C {
		s.broadcastOverview()
	}
}

// handleOverviewSubscribe replaces the regions a player gets patches for. The
// reply tells which revision patches start after, so that the client can
// refetch tiles older than that.
func (s *Server) handleOverviewSubscribe(player *Player, request *pb.OverviewSubscribe) {
	if len(request.Regions) > maxOverviewRegions {
		return
	}
	regions := make([]overviewRegion, 0, len(request.Regions))
	for _, r := range request.Regions {
		if r.Level > overviewMaxLevel || r.Width == 0 || r.Height == 0 ||
			r.Width > maxOverviewRegionSide || r.Height > maxOverviewRegionSide {
			return
		}
		regions = append(regions, overviewRegion{
			level: int(r.Level), x: int64(r.X), y: int64(r.Y), width: int64(r.Width), height: int64(r.Height),
		})
	}
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	if len(regions) == 0 {
		delete(s.overviewSubs, player)
		return
	}
	s.overviewSubs[player] = regions
	// Sent under the lock: no later patch may overtake it.
	sendOverview(player, mustProto(&pb.Msg{Payload: &pb.Msg_OverviewSubscribed{OverviewSubscribed: &pb.OverviewSubscribed{
		Id: request.Id, Revision: s.overviewRevision,
	}}}))
}

func sendOverview(player *Player, data []byte) {
	select {
	case <-player.done:
		return
	default:
	}
	select {
	case player.Send <- data:
	default:
		// A client that missed a patch must reconnect and resubscribe.
		if player.Conn != nil {
			player.Conn.Close()
		}
	}
}
