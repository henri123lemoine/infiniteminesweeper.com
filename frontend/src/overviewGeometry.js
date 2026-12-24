// The map is a pyramid of square tiles: a pixel at level L spans 2^L cells.
export const TILE_SIZE = 256;
export const MAX_LEVEL = 11;
export const MIN_ZOOM = 2 ** -MAX_LEVEL;
export const MAX_ZOOM = 8;

const MAX_REGION_SIDE = 64;
// Screens with more pixels than this use slightly coarser tiles.
const DETAIL_PIXELS = 4 << 20;

export function detailRatio(width, height, pixelRatio) {
  return Math.min(pixelRatio, 2, Math.sqrt(DETAIL_PIXELS / (width * height)));
}

// Picks the two levels around a scale, in pixels per cell. `weight` is how much
// of the finer one shows; it varies continuously, so levels never switch.
export function levelsForScale(scale) {
  const depth = Math.max(0, -Math.log2(scale));
  const fine = Math.min(MAX_LEVEL, Math.floor(depth));
  if (fine === MAX_LEVEL)
    return { fine, coarse: fine, weight: 1, needsFine: true };
  const t = Math.min(1, Math.max(0, (depth - fine - 0.2) / 0.4));
  return {
    fine,
    coarse: fine + 1,
    weight: 1 - t * t * (3 - 2 * t),
    needsFine: depth - fine < 0.8, // a head start for zooming in
  };
}

export function visibleRegion(level, view, width, height, margin = 0) {
  const span = TILE_SIZE * 2 ** level;
  const x = Math.floor(view.x / span) - margin;
  const y = Math.floor(view.y / span) - margin;
  const right = Math.ceil((view.x + width / view.zoom) / span) + margin;
  const bottom = Math.ceil((view.y + height / view.zoom) / span) + margin;
  return {
    level,
    x,
    y,
    width: Math.min(MAX_REGION_SIDE, Math.max(1, right - x)),
    height: Math.min(MAX_REGION_SIDE, Math.max(1, bottom - y)),
  };
}

export function regionContains(region, { level, x, y }) {
  return (
    level === region.level &&
    x >= region.x &&
    y >= region.y &&
    x < region.x + region.width &&
    y < region.y + region.height
  );
}

function regionTiles({ level, x, y, width, height }) {
  const middleX = x + (width - 1) / 2;
  const middleY = y + (height - 1) / 2;
  const distance = (tile) => Math.hypot(tile.x - middleX, tile.y - middleY);
  return Array.from({ length: width * height }, (_, i) => ({
    level,
    x: x + (i % width),
    y: y + Math.floor(i / width),
  })).sort((a, b) => distance(a) - distance(b));
}

// `live` regions are the ones on screen; `backdrop` holds a few coarser tiles
// that stand in for anything not loaded yet.
export function planTiles(view, width, height, pixelRatio) {
  const scale = view.zoom * detailRatio(width, height, pixelRatio);
  const { fine, coarse, needsFine } = levelsForScale(scale);
  const live = [visibleRegion(coarse, view, width, height, 1)];
  if (needsFine && fine !== coarse)
    live.push(visibleRegion(fine, view, width, height));
  const backdrop = [];
  for (let level = MAX_LEVEL; level > coarse; level -= 2)
    backdrop.push(visibleRegion(level, view, width, height));
  if (coarse < MAX_LEVEL && backdrop.at(-1).level !== coarse + 1)
    backdrop.push(visibleRegion(coarse + 1, view, width, height));
  return { live, backdrop };
}

export function planKey({ live, backdrop }) {
  return [...live, ...backdrop]
    .map((r) => `${r.level}:${r.x},${r.y},${r.width},${r.height}`)
    .join(" ");
}

export function plannedTiles({ live, backdrop }) {
  return [...backdrop, ...live].flatMap(regionTiles);
}
