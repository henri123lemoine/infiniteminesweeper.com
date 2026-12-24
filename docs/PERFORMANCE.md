# Large-world performance

The September 2026 measurements use an August 9 local snapshot containing
12,633 revealed chunks, 37,001,574 revealed cells, 6,617,215 flags, and 6,140
players. The snapshot remains private and is not included in the repository.
The baseline is commit `539fcc0`. All measurements ran locally on an Apple M5
Max with Go 1.25.6 and `GOMAXPROCS=1`; these are not Fly capacity guarantees.

## Deployment constraints

Fly CLI inspection on September 4, 2026 confirmed one `shared-cpu-1x`,
512 MB RAM, region `ewr`, and a 1 GB persistent volume on machine
`0802e5da140e98`. Fly recorded an OOM kill at 20:30:35 PDT and an automatic
restart. During the later read-only inspection, the application had four
connections, about 281 MiB RSS, 247 MiB allocated Go heap, and 19,529 populated
chunks. The data volume was only 4% used (34 MiB). CPU credits were not measured.
No production load tests, configuration changes, or deployments were performed.

Fly's [shared CPU baseline](https://fly.io/docs/machines/cpu-performance/) is
6.25% per shared vCPU after burst credits are exhausted. A shared CPU is not a
full sustained core. The configured machine's volume has a documented
[4,000 IOPS / 16 MiB/s limit](https://fly.io/docs/volumes/overview/).

The app keeps its authoritative world in one process. Adding machines would
split players across independent worlds; horizontal scaling needs an explicit
shared-state design. `GOMAXPROCS=1` also intentionally restricts Go execution to
one core. If live metrics show sustained CPU throttling after these fixes,
evaluate a performance CPU before increasing player capacity.

`GOMEMLIMIT=350MiB` leaves runtime headroom in the configured 512 MB machine.
It is a [soft limit](https://go.dev/doc/gc-guide#Memory_limit), not an RSS cap or
protection against an arbitrarily large live world. Revisit it when resizing.

## Changes

- Keep up to 4,096 chunk subscriptions per player. The largest accepted view
  plus prefetch is 56 by 56 chunks; its four-chunk retention margin fits inside
  64 by 64. The old 1,536 cap evicted visible chunks, causing repeated snapshots
  even when the viewport did not move and leaving some visible cells unsubscribed.
- Grow each serialized flag group's cell slice according to that group's size.
  Reserving the entire chunk's flag count for every group multiplied memory by
  the number of different flags in the chunk.
- Share immutable flag slices with snapshots. Copy a chunk's flags on its next
  mutation, including WAL replay, while other mutable snapshot state is copied
  at capture time. The persisted format is unchanged.
- Build and compress overview patches once per matching subscription region and
  resolution. Recipients share immutable wire buffers.

## Results

| Measurement | Baseline | Optimized |
| --- | ---: | ---: |
| Live heap after loading snapshot and GC | 100.4 MiB | 88.1 MiB |
| Allocations per snapshot capture | 62.4 MiB | 9.46 MiB |
| Snapshot capture time, median of 3 | 8.48 ms | 2.73 ms |
| Snapshot load time, median of 3 | 1.80 s | 1.15 s |
| One overview update, 100 matching viewers | 238 microseconds | 49.8 microseconds |
| One overview update, 500 matching viewers | 964 microseconds | 78.3 microseconds |
| Heap sample with 100 simulated clients | 1,300 MiB | 211 MiB |
| CPU samples in a 20-second load profile | 18.31 CPU-seconds | 5.81 CPU-seconds |
| Reveal acknowledgement delay in the load probe | 592 ms | 4 ms |

The load scenario uses `tools/stress` with 100 clients, each requesting a
32-by-32-chunk viewport, panning, attempting reveals, and periodically opening
a minimap. This deliberately exercises large views. Heap is sampled five
seconds after launch, not a measured peak or RSS. CPU profiling follows for
20 seconds. This earlier optimized-server run used `GOMEMLIMIT=400MiB`; the baseline
used its existing configuration. The final proposal reduces the runtime limit
to 350 MiB after inspecting the live VM, which exposes about 459 MiB to Linux. A single additional gameplay probe measures
acknowledgement timing; it is not a latency percentile or a throughput test of
successful new reveals. Do not extrapolate these numbers directly to production.

## Full-screen map

The map is a pyramid of 256×256 px tiles. A pixel at level L averages 2^L × 2^L
cells, for L from 0 to 11, so the zoom limit (1/2048) and panning don't depend
on how far the world extends. Space without tiles is the grey of unexplored
cells. The corner minimap keeps its own subscription.

**Server.** Each explored chunk keeps its pixels for levels 2 to 6, about
350 bytes. Above that, one pixel covers several chunks; its color is a running
sum of theirs, updated in constant time per changed chunk. Unexplored chunks
don't count towards it, so that thin trails stay visible at any zoom. Levels 0
and 1 are rendered from cells. `GET /overview/{level}/{x}/{y}` returns a
paletted PNG with an ETag, or 204 where nothing is explored. Encoded tiles stay
in a 16 MiB LRU until one of their chunks changes. One tile is built at a time,
and the world lock is released between groups of blocks.

**Live updates.** The client subscribes to the tile ranges on screen and gets
changed blocks every 50 ms. Tiles and patches carry a revision: a tile older
than its subscription may have missed a patch and is revalidated.

**Client.** Two adjacent levels are drawn on top of each other with weights that
vary continuously with zoom, so there is no moment at which a level switches.
Until a tile arrives, coarser ones stand in for it; it then fades in over
160 ms. At most 8 requests run at once, nearest to the center first, and those
that scrolled away are aborted. Averages are plain sRGB means because browsers
scale images that way: with any other mean the brightness would shift between
levels.

Measured on a synthetic world of 69,329 chunks spanning about 75k × 284k cells,
with server and headless Chromium sharing one cloud VM:

| Measurement | Desktop, 1920×1080 | Phone, 390×844 at 3x |
| --- | ---: | ---: |
| Mean color change per 1/5-level zoom step, of 255 | 0.45 | 0.89 |
| Largest change above both neighbouring steps | 0.11 | 0.14 |
| Frame interval while sweeping all levels, p50 / p95 | 16.7 / 20.7 ms | 16.7 / 24.8 ms |
| Everything sharp after the sweep ends | 0.43 s | 0.44 s |

| Server measurement | |
| --- | ---: |
| Build and encode a tile: sparse / dense / unexplored | 1.2 ms / 9.7 ms / 4 µs |
| Refresh one changed chunk at all levels | 0.17 ms |
| Overview memory | 24 MB of chunk pixels, up to 16 MiB of tiles |
| 100 viewers sweeping all levels at once | 83,000 tiles in 4.3 s, p95 18 ms |
| Median / slowest unrelated request meanwhile | 11 / 92 ms |

Frame intervals come from headless Chromium without a GPU; they are neither
physical display timings nor production network measurements.

## Board

**Rendering.** The GPU holds one texel per cell in a wrapping texture, usually
2048×2048, and a shader looks up the cells under each pixel. A frame costs the
same at any zoom. Cell faces, numbers and flags have mipmaps, and pixels on a
cell border blend both cells, so shrinking them neither shimmers nor switches
between levels of detail. Changed chunks are uploaded within 4 ms per frame.

**Camera.** Wheel and keyboard set a goal that the camera eases towards with a
70 ms time constant. Frames draw straight from the camera; React state,
subscriptions and session storage follow every 100 ms.

**Loading.** Chunks that arrive together are applied within 4 ms per frame,
nearest to the center first. A chunk's mines are hashed in 32-bit halves, which
takes a third of the time of BigInt. Until a chunk is there, level 2 of the
map's tiles stands in for it and then cross-fades.

Both builds on the same Mac (120 Hz, headless Chromium with GPU, 80 ms round trip
to the server, copy of the real world); the phone case throttles the CPU 4×.
Main-thread time per frame, then the p99 / longest frame interval:

| Movement | Canvas 2D | WebGL |
| --- | ---: | ---: |
| Desktop, first zoom out | 2.5 ms, 17.4 / 33.3 ms | 0.6 ms, 9.3 / 9.4 ms |
| Desktop, pan zoomed out | 3.7 ms, 15.7 / 17.3 ms | 1.6 ms, 9.3 / 9.4 ms |
| Phone, first zoom out | 3.9 ms, 33.3 / 41.7 ms | 0.9 ms, 9.3 / 9.4 ms |
| Phone, zoom in and out | 4.6 ms, 16.8 / 25.0 ms | 1.1 ms, 9.3 / 9.4 ms |
| Phone, pan zoomed out | 5.3 ms, 17.3 / 17.5 ms | 2.4 ms, 9.3 / 9.4 ms |

`BASE_URL=http://localhost:8080 node frontend/tests/board-browser.mjs` repeats
the measurement.

## Reproduction and validation

Use a disposable copy of the snapshot for server runs; startup, gameplay, and
shutdown can write WAL and snapshots. `TestWorldMemory` only reads its snapshot.

```sh
IMS_BENCH_DATA_DIR=/path/to/snapshot-directory go test ./backend -run TestWorldMemory -v -count=3
go test ./backend -run '^$' -bench 'BenchmarkOverviewFanout|BenchmarkFlagSnapshot|BenchmarkOverviewTile' -benchmem -count=3
go test -tags=integration ./...
go test -race -tags=integration ./backend -run 'TestLargestView|TestChunkRegionFlag|TestSnapshotFlagsStay|TestOverview|TestFullTileMatches'
node frontend/tests/run-frontend-tests.mjs
node frontend/tests/unit-helpers.mjs
```

For the network load scenario, start the server using that disposable directory
and explicit local ports, then run `go run ./tools/stress -n 100 -url
ws://localhost:18088/ws`. Capture a 20-second profile from the optional
localhost-only `PPROF_PORT` endpoint. Run `frontend/tests/probe-latency.mjs` with
`REPO` set to the repository path and `WSURL` explicitly set to the local server.
That probe defaults to production if `WSURL` is omitted.

The map's browser test needs a local server with a large world. Create one, or use
a copy of a real snapshot:

```sh
IMS_SYNTHETIC_DATA_DIR=/tmp/world go test ./backend -run TestWriteSyntheticWorld -v
MODE=development DATA_DIR=/tmp/world go run ./backend
BASE_URL=http://localhost:8080 node frontend/tests/minimap-browser.mjs
```

It checks that no zoom step stands out from its neighbours, that the zoom limit
doesn't move the view, that space beyond the world is grey, and that patched
tiles equal freshly fetched ones; the bots of development mode provide the
changes. `SCREENSHOT_DIR` saves pictures, `VERBOSE=1` prints every zoom step.
Perform a manual gameplay check with `make go-run` before merging.
