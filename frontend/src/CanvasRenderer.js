import { CHUNK } from "./useGameState.js";
import { drawSprite } from "./sprites/index.js";
import { CELL_SIZE, drawCell, drawNumber } from "./cellArt.js";
import { CELL_REVEALED, CELL_MINE, cellAdjacency } from "./cellStore.js";

// Effective px/cell thresholds for LOD switching
const MINIMAL_RENDERING_THRESHOLD = 5; // below this: minimal cached chunks
const FULL_QUALITY_THRESHOLD = 20; // above this: per-cell rendering

// Chunk rasters are cached at the smallest px-per-cell bucket >= the current
// zoom, so blits never upscale and a screenful of cache stays ~constant
// memory at any zoom.
const RASTER_BUCKETS = [20, 10, 5];
// Per-bucket LRU caps, each ~2 screenfuls on a large retina display.
const RASTER_CACHE_CAP = { 20: 12, 10: 40, 5: 160 };
const CELL_STAMP_CACHE_CAP = 100;
// Max time per frame spent rasterizing chunk canvases. Chunks over budget
// draw a stale raster or the blank placeholder and finish on later frames.
const RASTER_BUDGET_MS = 6;

// Stands in for BoardRenderer where WebGL is missing.
export class CanvasRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.canvasSizeRef = { w: 0, h: 0, dpr: 1 };
    // bucket -> ("cx,cy" -> { canvas, version })
    this.chunkCaches = new Map(RASTER_BUCKETS.map((b) => [b, new Map()]));
    // Pre-rendered per-resolution number glyphs
    this.stampCache = new Map();
    this.cellStampCache = new Map();
  }

  _makeCanvas(w, h) {
    return typeof OffscreenCanvas !== "undefined"
      ? new OffscreenCanvas(w, h)
      : Object.assign(document.createElement("canvas"), {
          width: w,
          height: h,
        });
  }

  _stamp(key, w, h, draw) {
    let c = this.stampCache.get(key);
    if (!c) {
      c = this._makeCanvas(w, h);
      const ctx = c.getContext("2d");
      ctx.imageSmoothingEnabled = false;
      draw(ctx);
      this.stampCache.set(key, c);
    }
    return c;
  }

  _numberGlyph(size, n) {
    return this._stamp(`num,${size},${n}`, size, size, (ctx) =>
      drawNumber(ctx, 0, 0, size, n)
    );
  }

  _cellStamp(cellSize, effectiveSize, packed, isFlagged) {
    const isRevealed = (packed & CELL_REVEALED) !== 0 && !isFlagged;
    const adj = isRevealed ? cellAdjacency(packed) : 0;
    const kind = isRevealed ? `r${packed & CELL_MINE ? "m" : adj}` : "u";
    const key = `cell,${effectiveSize},${kind}`;
    let stamp = this.cellStampCache.get(key);
    if (!stamp) {
      stamp = document.createElement("canvas");
      stamp.width = effectiveSize;
      stamp.height = effectiveSize;
      const stampCtx = stamp.getContext("2d");
      const scale = effectiveSize / cellSize;
      stampCtx.setTransform(scale, 0, 0, scale, 0, 0);
      drawCell(stampCtx, 0, 0, cellSize, isRevealed);
      if (isRevealed && !(packed & CELL_MINE) && adj > 0) {
        drawNumber(stampCtx, 0, 0, cellSize, adj);
      }
      this.cellStampCache.set(key, stamp);
      this._evictIfNeeded(this.cellStampCache, CELL_STAMP_CACHE_CAP);
    }
    return stamp;
  }

  // Simple LRU touch and evict helpers
  _touch(cache, key) {
    const v = cache.get(key);
    if (!v) return;
    cache.delete(key);
    cache.set(key, v);
  }
  _evictIfNeeded(cache, cap) {
    while (cache.size > cap) {
      const oldestKey = cache.keys().next().value;
      cache.delete(oldestKey);
    }
  }

  // Rasterizes a chunk at `size` px per cell. Flat colors only — the beveled
  // texture resamples differently every frame while zooming, which reads as
  // crawling in undiscovered areas. Bevels are a LOD0 luxury.
  _rasterizeChunk(cx, cy, refs, size) {
    const { revealedCells, flaggedCells } = refs;
    const off = this._makeCanvas(CHUNK * size, CHUNK * size);
    const ctx = off.getContext("2d");
    ctx.imageSmoothingEnabled = false;

    ctx.fillStyle = "#c0c0c0";
    ctx.fillRect(0, 0, off.width, off.height);

    const st = revealedCells.chunk(`${cx},${cy}`);
    const flags = flaggedCells.chunk(`${cx},${cy}`);
    for (let ly = 0; ly < CHUNK; ly++) {
      for (let lx = 0; lx < CHUNK; lx++) {
        const cell = ly * CHUNK + lx;
        const packed = st ? st[cell] : 0;
        const flagForCell = flags?.get(cell);
        const isFlagged = flagForCell !== undefined;
        const dx = lx * size;
        const dy = ly * size;

        if (isFlagged) {
          this.drawSprite(ctx, flagForCell, dx, dy, size, size);
          continue;
        }
        if ((packed & CELL_REVEALED) === 0) continue;

        ctx.fillStyle = "#e0e0e0";
        ctx.fillRect(dx, dy, size, size);
        const adj = cellAdjacency(packed);
        if (packed & CELL_MINE) {
          this.drawSprite(ctx, "mine", dx, dy, size, size);
        } else if (adj > 0) {
          ctx.drawImage(this._numberGlyph(size, adj), dx, dy);
        }
      }
    }
    return off;
  }

  /**
   * @param {CanvasRenderingContext2D} ctx
   * @param {number|string} spriteID uint32 from server OR direct key/string
   */
  drawSprite(ctx, spriteID, dx, dy, dw, dh) {
    drawSprite(ctx, spriteID, dx, dy, dw, dh);
  }

  // LOD0 (close-up) cell rendering from the packed cell byte. Flag sprites
  // are drawn by the caller.
  renderCell(
    ctx,
    screenX,
    screenY,
    cellSize,
    effectiveSize,
    packed,
    isFlagged
  ) {
    const isRevealed = (packed & CELL_REVEALED) !== 0 && !isFlagged;
    ctx.drawImage(
      this._cellStamp(cellSize, effectiveSize, packed, isFlagged),
      screenX,
      screenY,
      cellSize,
      cellSize
    );
    if (!isRevealed) return;

    if (packed & CELL_MINE) {
      this.drawSprite(ctx, "mine", screenX, screenY, cellSize, cellSize);
    }
  }

  // Main Canvas Rendering
  // Returns whether another frame is needed.
  render({
    camera,
    width,
    height,
    pixelRatio: dpr,
    revealedCells,
    flaggedCells,
    chunkVersions,
    players,
  }) {
    const { canvas, ctx } = this;
    const { zoom } = camera;
    ctx.imageSmoothingEnabled = false;

    // Only resize canvas when necessary
    if (
      width !== this.canvasSizeRef.w ||
      height !== this.canvasSizeRef.h ||
      dpr !== this.canvasSizeRef.dpr
    ) {
      // Round, not truncate: with a fractional dpr, truncating leaves the
      // backing store a device pixel short of the container.
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      this.canvasSizeRef = { w: width, h: height, dpr };
    }

    // Apply zoom and DPR scaling
    ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, 0, 0);

    const effPx = CELL_SIZE * zoom * dpr;

    // Thresholds are in effective pixels per cell (module-level constants)
    const LOD =
      effPx < MINIMAL_RENDERING_THRESHOLD
        ? 2
        : effPx < FULL_QUALITY_THRESHOLD
          ? 1
          : 0;

    // Clear background
    ctx.fillStyle = "#c0c0c0";
    // Always clear the visible viewport in logical (pre-zoom) units
    // The current transform is only a scale; the visible logical viewport is [0, width/zoom] x [0, height/zoom]
    ctx.fillRect(0, 0, width / zoom, height / zoom);

    // Calculate visible world coordinates
    const startWorldX = Math.floor(camera.x / CELL_SIZE);
    const startWorldY = Math.floor(camera.y / CELL_SIZE);
    const endWorldX = Math.ceil((camera.x + width / zoom) / CELL_SIZE);
    const endWorldY = Math.ceil((camera.y + height / zoom) / CELL_SIZE);

    // At close zoom (LOD 0), draw per-cell with beveled tiles and high detail
    if (LOD === 0) {
      let curCx = null;
      let curCy = null;
      let curSt = null;
      let curFlags = null;
      for (let worldY = startWorldY; worldY <= endWorldY; worldY++) {
        for (let worldX = startWorldX; worldX <= endWorldX; worldX++) {
          const screenX = worldX * CELL_SIZE - camera.x;
          const screenY = worldY * CELL_SIZE - camera.y;

          const chunkX = Math.floor(worldX / CHUNK);
          const chunkY = Math.floor(worldY / CHUNK);
          const cell =
            (worldY - chunkY * CHUNK) * CHUNK + worldX - chunkX * CHUNK;
          if (chunkX !== curCx || chunkY !== curCy) {
            curCx = chunkX;
            curCy = chunkY;
            curSt = revealedCells.chunk(`${chunkX},${chunkY}`);
            curFlags = flaggedCells.chunk(`${chunkX},${chunkY}`);
          }
          const packed = curSt ? curSt[cell] : 0;

          const flagForCell = curFlags?.get(cell);
          const isFlagged = flagForCell !== undefined;

          this.renderCell(
            ctx,
            screenX,
            screenY,
            CELL_SIZE,
            Math.max(1, Math.round(effPx)),
            packed,
            isFlagged
          );

          if (isFlagged) {
            this.drawSprite(
              ctx,
              flagForCell,
              screenX,
              screenY,
              CELL_SIZE,
              CELL_SIZE
            );
          }
        }
      }

      ctx.globalAlpha = 0.5;
      for (const player of players.values()) {
        this.drawSprite(
          ctx,
          player.flagId || 0,
          player.x * CELL_SIZE - camera.x,
          player.y * CELL_SIZE - camera.y,
          CELL_SIZE,
          CELL_SIZE
        );
      }
      ctx.globalAlpha = 1;
      return false;
    }

    // Render by chunks using cache
    const startCX = Math.floor(startWorldX / CHUNK);
    const startCY = Math.floor(startWorldY / CHUNK);
    const endCX = Math.floor((endWorldX - 1) / CHUNK);
    const endCY = Math.floor((endWorldY - 1) / CHUNK);

    const refs = { revealedCells, flaggedCells };

    // Smallest raster resolution that never upscales at the current zoom.
    let bucket = RASTER_BUCKETS[RASTER_BUCKETS.length - 1];
    for (const b of RASTER_BUCKETS) {
      if (b >= effPx) bucket = b;
    }
    const cache = this.chunkCaches.get(bucket);
    const frameStart = performance.now();
    let rerenderNeeded = false;

    // Floor the cap at this frame's need: if eviction ever removes a chunk
    // still on screen, visible chunks re-raster and re-evict each other
    // every frame — the whole screen flashes in waves.
    let neededInView = 0;
    for (let cy = startCY; cy <= endCY; cy++) {
      for (let cx = startCX; cx <= endCX; cx++) {
        if ((chunkVersions.get(`${cx},${cy}`) || 0) > 0) {
          neededInView++;
        }
      }
    }
    const cacheCap = Math.max(
      RASTER_CACHE_CAP[bucket],
      Math.ceil(neededInView * 1.25) + 4
    );

    // Snap tile rects to whole device pixels: fractional shared edges are
    // anti-aliased independently per drawImage and drift as zoom changes,
    // which reads as the world "jiggling".
    const scale = dpr * zoom;
    const snapToDevicePixel = (v) => Math.round(v * scale) / scale;

    for (let cy = startCY; cy <= endCY; cy++) {
      for (let cx = startCX; cx <= endCX; cx++) {
        const key = `${cx},${cy}`;
        const version = chunkVersions.get(key) || 0;

        // Untouched chunks are exactly the background fill; skip.
        if (version === 0) continue;

        let entry = cache.get(key);
        if (!entry || entry.version !== version) {
          if (performance.now() - frameStart <= RASTER_BUDGET_MS) {
            entry = {
              canvas: this._rasterizeChunk(cx, cy, refs, bucket),
              version,
            };
            cache.set(key, entry);
            this._evictIfNeeded(cache, cacheCap);
          } else {
            // Over budget: stale raster (or background) now, finish next frame
            rerenderNeeded = true;
          }
        } else {
          this._touch(cache, key);
        }
        if (!entry) continue;

        const chunkScreenX = snapToDevicePixel(
          cx * CHUNK * CELL_SIZE - camera.x
        );
        const chunkScreenY = snapToDevicePixel(
          cy * CHUNK * CELL_SIZE - camera.y
        );
        ctx.drawImage(
          entry.canvas,
          0,
          0,
          entry.canvas.width,
          entry.canvas.height,
          chunkScreenX,
          chunkScreenY,
          CHUNK * CELL_SIZE,
          CHUNK * CELL_SIZE
        );
      }
    }

    return rerenderNeeded;
  }
}
