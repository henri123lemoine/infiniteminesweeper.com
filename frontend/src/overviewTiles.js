import {
  TILE_SIZE,
  planKey,
  plannedTiles,
  regionContains,
} from "./overviewGeometry.js";

const MAX_TILES = 400;
const MAX_FETCHES = 8;
const PLAN_INTERVAL_MS = 80;
const RETRY_MS = 2000;

const tileKey = (level, x, y) => `${level}/${x}/${y}`;

function createCanvas() {
  if (typeof OffscreenCanvas !== "undefined")
    return new OffscreenCanvas(TILE_SIZE, TILE_SIZE);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = TILE_SIZE;
  return canvas;
}

// Tiles are fetched over HTTP and kept current by patches from the game's
// WebSocket. `coveredFrom` is the revision since which a tile gets patches; a
// tile older than that may have missed some and is fetched again.
export class OverviewTiles {
  constructor(palette, subscribe, maxTiles = MAX_TILES) {
    this.palette = palette; // palette index -> RGBA
    this.subscribe = subscribe;
    this.maxTiles = maxTiles;
    this.onChange = null;
    this.tiles = new Map(); // least recently planned first
    this.wanted = [];
    this.live = [];
    this.plan = null;
    this.planKey = "";
    this.planTimer = null;
    this.retryTimer = null;
    this.subscriptionId = 0;
    this.fetches = 0;
    this.stats = { requests: 0, patches: 0 };
  }

  get(level, x, y) {
    const tile = this.tiles.get(tileKey(level, x, y));
    return tile?.loadedAt ? tile : null;
  }

  // Cheap to call on every frame: plans take effect at a limited rate.
  want(plan) {
    const key = planKey(plan);
    if (key === this.planKey) return;
    this.planKey = key;
    this.plan = plan;
    if (this.planTimer) return;
    const apply = () => {
      this.planTimer = null;
      if (!this.plan) return;
      this.applyPlan(this.plan);
      this.plan = null;
      this.planTimer = setTimeout(apply, PLAN_INTERVAL_MS);
    };
    apply();
  }

  prefetch({ live, backdrop }) {
    if (!this.onChange)
      this.applyPlan({ live: [], backdrop: [...backdrop, ...live] });
  }

  release() {
    clearTimeout(this.planTimer);
    this.planTimer = this.plan = null;
    this.planKey = "";
    this.applyPlan({ live: [], backdrop: [] });
  }

  applyPlan(plan) {
    this.wanted = plannedTiles(plan).map(({ level, x, y }) => {
      const key = tileKey(level, x, y);
      const tile = this.tiles.get(key) || {
        key,
        level,
        x,
        y,
        image: null, // stays null while unexplored
        loadedAt: 0,
        revision: -1,
        coveredFrom: null,
        etag: null,
        abort: null,
        missed: [],
        retryAt: 0,
      };
      this.tiles.delete(key);
      this.tiles.set(key, tile);
      return tile;
    });
    const wanted = new Set(this.wanted);
    for (const tile of this.tiles.values()) {
      if (wanted.has(tile)) continue;
      tile.abort?.abort();
      if (!tile.loadedAt || this.tiles.size > this.maxTiles) this.drop(tile);
    }
    // Subscribe before fetching, so that no change falls in between.
    const subscribe = this.live.length || plan.live.length;
    this.live = plan.live;
    if (subscribe) this.sendSubscription();
    this.fetchMore();
  }

  drop(tile) {
    this.tiles.delete(tile.key);
    tile.image?.close?.();
  }

  sendSubscription() {
    this.subscribe({ id: ++this.subscriptionId, regions: this.live });
  }

  onSubscribed({ id, revision }) {
    if (id !== this.subscriptionId) return;
    for (const tile of this.tiles.values()) {
      if (this.live.some((region) => regionContains(region, tile))) {
        tile.coveredFrom ??= revision;
      } else if (tile.coveredFrom != null) {
        if (tile.revision >= tile.coveredFrom) tile.revision = revision;
        tile.coveredFrom = null;
      }
    }
    this.fetchMore();
  }

  // Revisions restart with the server, so they mean nothing on a new connection.
  onConnected() {
    for (const tile of this.tiles.values()) {
      tile.abort?.abort();
      tile.revision = -1;
      tile.coveredFrom = null;
    }
    if (this.live.length) this.sendSubscription();
    this.fetchMore();
  }

  fetchMore() {
    clearTimeout(this.retryTimer);
    const now = performance.now();
    let retryAt = Infinity;
    for (const tile of this.wanted) {
      if (this.fetches >= MAX_FETCHES) return;
      if (tile.abort || tile.revision >= (tile.coveredFrom ?? 0)) continue;
      if (tile.retryAt > now) retryAt = Math.min(retryAt, tile.retryAt);
      else this.fetch(tile);
    }
    if (retryAt < Infinity)
      this.retryTimer = setTimeout(() => this.fetchMore(), retryAt - now);
  }

  async fetch(tile) {
    const abort = (tile.abort = new AbortController());
    this.fetches++;
    this.stats.requests++;
    try {
      const response = await fetch(`/overview/${tile.key}`, {
        cache: "no-cache",
        signal: abort.signal,
      });
      if (!response.ok) throw new Error(`overview tile: ${response.status}`);
      const revision = Number(response.headers.get("X-Overview-Revision"));
      const etag = response.headers.get("ETag");
      if (!tile.loadedAt || !etag || etag !== tile.etag) {
        const image =
          response.status === 204
            ? null
            : await createImageBitmap(await response.blob());
        if (abort.signal.aborted) {
          image?.close();
          return;
        }
        tile.image?.close?.();
        tile.image = image;
        tile.etag = etag;
        tile.loadedAt ||= performance.now();
      }
      if (abort.signal.aborted) return;
      tile.revision = revision;
      for (const patch of tile.missed)
        if (patch.revision > revision) this.paint(tile, patch.block);
      this.onChange?.();
    } catch {
      if (!abort.signal.aborted) tile.retryAt = performance.now() + RETRY_MS;
    } finally {
      this.fetches--;
      if (tile.abort === abort) {
        tile.abort = null;
        tile.missed = [];
      }
      this.fetchMore();
    }
  }

  onPatch({ level, revision, blocks }) {
    this.stats.patches++;
    const perTile = TILE_SIZE / Math.max(1, 64 >> level);
    for (const block of blocks) {
      const x = Math.floor(block.x / perTile);
      const y = Math.floor(block.y / perTile);
      const tile = this.tiles.get(tileKey(level, x, y));
      if (!tile) continue;
      if (tile.abort) tile.missed.push({ revision, block });
      if (tile.loadedAt && revision > tile.revision) this.paint(tile, block);
    }
    this.onChange?.();
  }

  paint(tile, { x, y, pixels }) {
    const side = Math.max(1, 64 >> tile.level);
    const perTile = TILE_SIZE / side;
    if (!tile.image?.getContext) {
      const canvas = createCanvas();
      const ctx = canvas.getContext("2d", { alpha: false });
      if (tile.image) {
        ctx.drawImage(tile.image, 0, 0);
        tile.image.close();
      } else {
        ctx.fillStyle = "#c0c0c0";
        ctx.fillRect(0, 0, TILE_SIZE, TILE_SIZE);
      }
      tile.image = canvas;
    }
    tile.etag = null;
    const ctx = tile.image.getContext("2d", { alpha: false });
    const data = ctx.createImageData(side, side);
    const rgba = new Uint32Array(data.data.buffer);
    for (let i = 0; i < rgba.length; i++)
      rgba[i] = this.palette[pixels?.[i] ?? 0];
    ctx.putImageData(
      data,
      (x - tile.x * perTile) * side,
      (y - tile.y * perTile) * side
    );
  }
}
