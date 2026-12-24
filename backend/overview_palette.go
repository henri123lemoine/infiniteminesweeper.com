package main

import "math"

const overviewColorBase = 20

// Averages of board colors are light; these levels are spread accordingly.
var overviewColorLevels = [...]uint8{40, 110, 155, 185, 210, 235}

var overviewPaletteRGB = func() [256][3]uint8 {
	palette := [256][3]uint8{
		0:  {0xc0, 0xc0, 0xc0},
		1:  {0x20, 0x20, 0x20},
		2:  {0xe0, 0xe0, 0xe0},
		3:  {0xe9, 0xec, 0xff},
		4:  {0xe9, 0xff, 0xea},
		5:  {0xff, 0xe9, 0xea},
		6:  {0xec, 0xec, 0xff},
		7:  {0xff, 0xf0, 0xea},
		8:  {0xd4, 0xff, 0xf2},
		9:  {0xf0, 0xe4, 0xff},
		10: {0xdc, 0xdc, 0xdc},
		11: {0xe3, 0x1c, 0x1c},
		12: {0x22, 0xc5, 0x5e},
		13: {0x21, 0x66, 0xf3},
		14: {0xf5, 0x9e, 0x0b},
		15: {0xff, 0x6b, 0x2c},
		16: {0xa8, 0x55, 0xf7},
		17: {0x06, 0xb6, 0xd4},
		18: {0xff, 0x69, 0xb4},
		19: {0x00, 0x00, 0x00},
	}
	for r, red := range overviewColorLevels {
		for g, green := range overviewColorLevels {
			for b, blue := range overviewColorLevels {
				palette[overviewColorBase+r*36+g*6+b] = [3]uint8{red, green, blue}
			}
		}
	}
	return palette
}()

// overviewNearest maps colors, at 6 bits per channel, to the closest palette index.
var overviewNearest = func() *[1 << 18]byte {
	table := new([1 << 18]byte)
	for i := range table {
		r, g, b := i>>12<<2|2, i>>6&63<<2|2, i&63<<2|2
		best := math.MaxInt
		for index, c := range overviewPaletteRGB {
			dr, dg, db := r-int(c[0]), g-int(c[1]), b-int(c[2])
			if d := dr*dr + dg*dg + db*db; d < best {
				best, table[i] = d, byte(index)
			}
		}
	}
	return table
}()

func nearestOverviewColor(r, g, b uint32) byte {
	return overviewNearest[r>>2<<12|g>>2<<6|b>>2]
}

// exploredOverviewColor never returns the color of unexplored space, so that
// sparsely explored chunks stay visible.
func exploredOverviewColor(r, g, b uint32) byte {
	index := nearestOverviewColor(r, g, b)
	if overviewPaletteRGB[index] == overviewPaletteRGB[mmUnseen] {
		return mmEmpty0
	}
	return index
}

type overviewColorSum [3]uint32

func (s *overviewColorSum) add(o overviewColorSum) {
	s[0] += o[0]
	s[1] += o[1]
	s[2] += o[2]
}

// Plain sRGB averages, because that is how browsers scale images: the map
// would change brightness between levels otherwise.
func (s overviewColorSum) mean(cells uint32) (r, g, b uint32) {
	return (s[0] + cells/2) / cells, (s[1] + cells/2) / cells, (s[2] + cells/2) / cells
}

var overviewPaletteSums = func() (sums [256]overviewColorSum) {
	for i, c := range overviewPaletteRGB {
		sums[i] = overviewColorSum{uint32(c[0]), uint32(c[1]), uint32(c[2])}
	}
	return
}()

// newOverviewChunk averages a chunk's cells once and derives every coarser
// size from the exact sums.
func newOverviewChunk(full []byte) *overviewChunk {
	const side = 16
	var sums [side * side]overviewColorSum
	for i, index := range full {
		sums[i/ChunkSize/4*side+i%ChunkSize/4].add(overviewPaletteSums[index])
	}
	chunk := &overviewChunk{}
	cells := uint32(16)
	for n := side; ; n /= 2 {
		out := chunk.pixels(n)
		for i := range out {
			out[i] = nearestOverviewColor(sums[i].mean(cells))
		}
		if n == 1 {
			break
		}
		for i := range n * n / 4 {
			x, y := i%(n/2)*2, i/(n/2)*2
			sum := sums[y*n+x]
			sum.add(sums[y*n+x+1])
			sum.add(sums[(y+1)*n+x])
			sum.add(sums[(y+1)*n+x+1])
			sums[i] = sum
		}
		cells *= 4
	}
	r, g, b := sums[0].mean(cells)
	chunk.mean = [3]uint8{uint8(r), uint8(g), uint8(b)}
	chunk.side1[0] = exploredOverviewColor(r, g, b)
	return chunk
}

// halveOverview renders a chunk at half resolution, for level 1.
func halveOverview(full []byte) []byte {
	const side = ChunkSize / 2
	out := make([]byte, side*side)
	for i := range out {
		at := i/side*2*ChunkSize + i%side*2
		sum := overviewPaletteSums[full[at]]
		sum.add(overviewPaletteSums[full[at+1]])
		sum.add(overviewPaletteSums[full[at+ChunkSize]])
		sum.add(overviewPaletteSums[full[at+ChunkSize+1]])
		out[i] = nearestOverviewColor(sum.mean(4))
	}
	return out
}
