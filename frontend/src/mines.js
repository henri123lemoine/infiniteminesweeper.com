import { CELL_REVEALED, ADJ_UNKNOWN, CELL_MINE } from "./cellStore.js";

const SIDE = 64;
const CELLS = SIDE * SIDE;

let productHigh = 0;
let productLow = 0;

// Low 64 bits of (ah:al) * (bh:bl), on unsigned 32-bit halves.
function multiply(ah, al, bh, bl) {
  const a0 = al & 0xffff;
  const a1 = al >>> 16;
  const b0 = bl & 0xffff;
  const b1 = bl >>> 16;
  const low = a0 * b0;
  const middle = a1 * b0 + (low >>> 16);
  const cross = a0 * b1 + (middle & 0xffff);
  productLow = ((cross << 16) | (low & 0xffff)) >>> 0;
  productHigh =
    (a1 * b1 +
      Math.floor(middle / 0x10000) +
      Math.floor(cross / 0x10000) +
      Math.imul(ah, bl) +
      Math.imul(al, bh)) >>>
    0;
}

// Must match isMine in backend/game.go: splitmix64(seed + cell) % 100. Halves
// of 32 bits because BigInt is some 20 times slower.
export function buildMineMap(seed, density) {
  const mines = new Uint8Array(CELLS);
  const threshold = Math.floor(Math.max(0, Math.min(1, density)) * 100);
  const seedHigh = Number(seed >> 32n);
  const seedLow = Number(seed & 0xffffffffn);
  for (let cell = 0; cell < CELLS; cell++) {
    let low = seedLow + cell + 0x7f4a7c15;
    let high = (seedHigh + 0x9e3779b9 + Math.floor(low / 0x100000000)) >>> 0;
    low >>>= 0;
    multiply(
      high ^ (high >>> 30),
      (low ^ ((low >>> 30) | (high << 2))) >>> 0,
      0xbf58476d,
      0x1ce4e5b9
    );
    high = productHigh;
    low = productLow;
    multiply(
      high ^ (high >>> 27),
      (low ^ ((low >>> 27) | (high << 5))) >>> 0,
      0x94d049bb,
      0x133111eb
    );
    high = productHigh;
    low = productLow;
    low = (low ^ ((low >>> 31) | (high << 1))) >>> 0;
    high = (high ^ (high >>> 31)) >>> 0;
    // 2^32 % 100 === 96
    mines[cell] = ((high % 100) * 96 + (low % 100)) % 100 < threshold ? 1 : 0;
  }
  return mines;
}

const PADDED = SIDE + 2;
const UNKNOWN = 16; // more than eight mines can add up to
const padded = new Uint8Array(PADDED * PADDED);

// Marks the cells of a reveal bitmap in `cells`. `mapAt(dx, dy)` returns the
// mine map of a neighboring chunk, or null. Returns the cells whose number
// depends on a map that is missing.
export function applyReveals(cells, bitmap, mapAt) {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const mines = mapAt(dx, dy);
      const x0 = dx < 0 ? SIDE - 1 : 0;
      const x1 = dx > 0 ? 0 : SIDE - 1;
      const y0 = dy < 0 ? SIDE - 1 : 0;
      const y1 = dy > 0 ? 0 : SIDE - 1;
      for (let y = y0; y <= y1; y++)
        for (let x = x0; x <= x1; x++)
          padded[(dy * SIDE + y + 1) * PADDED + dx * SIDE + x + 1] = mines
            ? mines[y * SIDE + x]
            : UNKNOWN;
    }
  }
  const incomplete = [];
  for (let cell = 0; cell < CELLS; cell++) {
    if (!(bitmap[cell >> 3] & (1 << (cell & 7)))) continue;
    const at = ((cell >> 6) + 1) * PADDED + (cell & 63) + 1;
    if (padded[at] === 1) {
      cells[cell] = CELL_REVEALED | CELL_MINE;
      continue;
    }
    const count =
      padded[at - PADDED - 1] +
      padded[at - PADDED] +
      padded[at - PADDED + 1] +
      padded[at - 1] +
      padded[at + 1] +
      padded[at + PADDED - 1] +
      padded[at + PADDED] +
      padded[at + PADDED + 1];
    if (count < UNKNOWN && padded[at] !== UNKNOWN) {
      cells[cell] = CELL_REVEALED | count;
    } else {
      cells[cell] = CELL_REVEALED | ADJ_UNKNOWN;
      incomplete.push(cell);
    }
  }
  return incomplete;
}
