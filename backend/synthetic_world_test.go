package main

import (
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

// syntheticWorld plays a world of roughly the live one's extent (75k × 284k
// cells): a dense center, long trails, and a clearing here and there.
func syntheticWorld(s *Server) {
	r := rand.New(rand.NewSource(1))
	clearing := func(cx, cy, radius float64) {
		flagID := uint32(r.Intn(60))
		phase := r.Float64() * 6
		inside := func(x, y float64) bool {
			dx, dy := x-cx, y-cy
			angle := math.Atan2(dy, dx)
			return math.Hypot(dx, dy) < radius*(1+0.25*math.Sin(3*angle+phase)+0.1*math.Sin(11*angle))
		}
		reach := int64(radius*1.4/ChunkSize) + 1
		center, _ := worldToChunk(int(cx), int(cy))
		for y := center.Y - reach; y <= center.Y+reach; y++ {
			for x := center.X - reach; x <= center.X+reach; x++ {
				cid := ChunkID{X: x, Y: y}
				gap := math.Hypot(float64(x*ChunkSize+32)-cx, float64(y*ChunkSize+32)-cy) - 46
				if s.chunks[cid] != nil || gap > radius*1.35 {
					continue
				}
				mines := s.getMineBitmap(cid)
				reveals, flags := ChunkBits{}, []FlagEntry(nil)
				for cell := range uint32(ChunkSize * ChunkSize) {
					if !inside(float64(x*ChunkSize+int64(cell%ChunkSize)), float64(y*ChunkSize+int64(cell/ChunkSize))) {
						continue
					}
					if mines[cell>>3]&(1<<(cell&7)) != 0 {
						flags = append(flags, FlagEntry{Cell: uint16(cell), FlagID: uint16(flagID), Owner: 1})
					} else {
						reveals[cell>>6] |= 1 << (cell & 63)
					}
				}
				if reveals != (ChunkBits{}) {
					s.chunks[cid] = &reveals
					s.flags[cid] = newChunkFlags(flags)
				}
			}
		}
	}
	for range 90 {
		clearing(r.NormFloat64()*1800, r.NormFloat64()*1800, 200+r.Float64()*900)
	}
	for trail := range 8 {
		heading := float64(trail)*math.Pi/4 + 0.3
		x, y := 0.0, 0.0
		for step := 0; step < 4000 && math.Abs(x) < 37000 && math.Abs(y) < 142000; step++ {
			angle := heading + math.Sin(y/9000+float64(trail)) + r.NormFloat64()*0.3
			radius := 40 + r.Float64()*50
			if r.Intn(150) == 0 {
				radius = 200 + r.Float64()*600
			}
			x += math.Cos(angle) * 40
			y += math.Sin(angle) * 120
			clearing(x, y, radius)
		}
	}
}

func TestWriteSyntheticWorld(t *testing.T) {
	dir := os.Getenv("IMS_SYNTHETIC_DATA_DIR")
	if dir == "" {
		t.Skip("set IMS_SYNTHETIC_DATA_DIR to an empty directory to write a test world there")
	}
	s := NewServer()
	syntheticWorld(s)
	data := s.captureSnapshotData()
	if err := writeSnapshotFile(filepath.Join(dir, "snapshot.gob.gz"), &data); err != nil {
		t.Fatal(err)
	}
	t.Logf("%d chunks", len(s.chunks))
}
