package main

import (
	"fmt"
	"net/http"
	"runtime"
	"time"
	"unsafe"
)

// processStartTime is set in NewServer; used to expose ims_uptime_seconds.
var processStartTime = time.Now()

// handleMetrics serves a Prometheus text-format snapshot of process and
// app-level gauges. Intended for the dedicated metrics port (see fly.toml's
// [[metrics]] block) so the endpoint is reachable from fly's internal
// scraper but not from the public internet.
//
// Set up alerts in fly-metrics.net Grafana with:
//
//	go_goroutines > 500
//	fly_instance_memory_mem_used > 450 * 1024 * 1024
//	ims_snapshot_age_seconds > 3600
//	ims_wal_buffered_entries > 20000
func (s *Server) handleMetrics(w http.ResponseWriter, _ *http.Request) {
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)

	s.stateMu.RLock()
	chunks := len(s.chunks)
	chunkSubs := 0
	for _, set := range s.subs {
		chunkSubs += len(set)
	}
	miniSubs := 0
	for _, set := range s.minimapSubs {
		miniSubs += len(set)
	}
	miniTiles := len(s.minimapTiles)
	overviewSubs := len(s.overviewSubs)
	overviewChunkBytes := len(s.overviewChunks) * int(unsafe.Sizeof(overviewChunk{}))
	overviewCacheBytes := s.overviewCache.bytes
	s.stateMu.RUnlock()

	s.playersMu.RLock()
	players := len(s.players)
	s.playersMu.RUnlock()

	uptime := time.Since(processStartTime).Seconds()

	s.walMutex.Lock()
	walBuffered := len(s.walBuffer)
	s.walMutex.Unlock()
	// No snapshot yet (fresh world) counts from process start.
	snapshotAge := uptime
	if last := s.lastSnapshotUnix.Load(); last > 0 {
		snapshotAge = time.Since(time.Unix(last, 0)).Seconds()
	}

	w.Header().Set("Content-Type", "text/plain; version=0.0.4; charset=utf-8")

	type m struct {
		name, help, typ string
		value           uint64
	}
	for _, x := range []m{
		{"go_goroutines", "Number of goroutines that currently exist.", "gauge", uint64(runtime.NumGoroutine())},
		{"go_memstats_alloc_bytes", "Number of bytes allocated and still in use.", "gauge", ms.HeapAlloc},
		{"go_memstats_heap_inuse_bytes", "Bytes in in-use heap spans.", "gauge", ms.HeapInuse},
		{"go_memstats_sys_bytes", "Number of bytes obtained from the OS.", "gauge", ms.Sys},
		{"go_memstats_gc_cycles_total", "Number of completed GC cycles.", "counter", uint64(ms.NumGC)},
		{"ims_uptime_seconds", "Process uptime in seconds.", "gauge", uint64(uptime)},
		{"ims_snapshot_age_seconds", "Seconds since a snapshot was last saved or loaded; well past the snapshot interval means saves are failing.", "gauge", uint64(max(snapshotAge, 0))},
		{"ims_wal_flush_failures", "Consecutive failed WAL flushes; reveals are refused from 4.", "gauge", uint64(s.walFlushFailures.Load())},
		{"ims_auto_bans_total", "Ban entries the server added on its own (bots and ban evasion) since start.", "counter", s.autoBans.Load()},
		{"ims_wal_buffered_entries", "WAL entries not yet flushed; keeps growing while flushes fail.", "gauge", uint64(walBuffered)},
		{"ims_players_connected", "Currently connected players (including spectators).", "gauge", uint64(players)},
		{"ims_chunks_with_state", "Chunks with at least one revealed cell stored.", "gauge", uint64(chunks)},
		{"ims_chunk_subscriptions", "Total (player,chunk) subscription entries for live chunk updates.", "gauge", uint64(chunkSubs)},
		{"ims_minimap_subscriptions", "Total (player,chunk) minimap tile subscriptions.", "gauge", uint64(miniSubs)},
		{"ims_minimap_tiles_allocated", "Allocated minimap tile structs (one per chunk that has been dirty since last unsubscribe).", "gauge", uint64(miniTiles)},
		{"ims_overview_subscriptions", "Players receiving live overview patches.", "gauge", uint64(overviewSubs)},
		{"ims_overview_chunk_bytes", "Bytes in per-chunk overview pixels.", "gauge", uint64(overviewChunkBytes)},
		{"ims_overview_cache_bytes", "Bytes in encoded overview tiles.", "gauge", uint64(overviewCacheBytes)},
		{"ims_overview_tile_requests_total", "Overview tile requests served.", "counter", s.overviewTileRequests.Load()},
		{"ims_overview_patch_wire_bytes_total", "Compressed overview patch bytes enqueued to clients.", "counter", s.overviewPatchWireBytes.Load()},
	} {
		fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n%s %d\n", x.name, x.help, x.name, x.typ, x.name, x.value)
	}
}
