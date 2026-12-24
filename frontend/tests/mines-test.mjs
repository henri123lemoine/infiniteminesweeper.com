import assert from "node:assert/strict";
import { packCell } from "../src/cellStore.js";
import { applyReveals, buildMineMap } from "../src/mines.js";

const MASK = 0xffffffffffffffffn;
const splitmix64 = (state) => {
  state = (state + 0x9e3779b97f4a7c15n) & MASK;
  state = ((state ^ (state >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
  state = ((state ^ (state >> 27n)) * 0x94d049bb133111ebn) & MASK;
  return state ^ (state >> 31n);
};
const reference = (seed, density) =>
  Uint8Array.from({ length: 4096 }, (_, cell) =>
    Number(splitmix64((seed + BigInt(cell)) & MASK) % 100n) <
    Math.floor(density * 100)
      ? 1
      : 0
  );

let seed = 1n;
const seeds = [0n, 1n, 0xffffffffn, 0xfffffff0n, MASK, MASK - 100n, 1n << 63n];
for (let i = 0; i < 40; i++) seeds.push((seed = splitmix64(seed)));
for (const s of seeds)
  assert.deepEqual(buildMineMap(s, 0.27), reference(s, 0.27), `seed ${s}`);
assert.equal(Math.max(...buildMineMap(5n, 0)), 0);
assert.equal(Math.min(...buildMineMap(5n, 1)), 1);
console.log("OK  : mine maps match the 64-bit reference");

const maps = new Map();
for (let y = -1; y <= 1; y++)
  for (let x = -1; x <= 1; x++)
    maps.set(`${x},${y}`, buildMineMap(BigInt(100 + x * 3 + y), 0.3));
const mineAt = (x, y) => {
  const cx = Math.floor(x / 64);
  const cy = Math.floor(y / 64);
  return maps.get(`${cx},${cy}`)?.[(y - cy * 64) * 64 + x - cx * 64];
};
const bitmap = Uint8Array.from({ length: 512 }, (_, i) => (i * 73) & 255);
const check = () => {
  const cells = new Uint8Array(4096);
  const incomplete = new Set(
    applyReveals(cells, bitmap, (dx, dy) => maps.get(`${dx},${dy}`) ?? null)
  );
  for (let cell = 0; cell < 4096; cell++) {
    const x = cell % 64;
    const y = cell >> 6;
    let expected = 0;
    if (bitmap[cell >> 3] & (1 << (cell & 7))) {
      let count = 0;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++)
          if (dx || dy) count += mineAt(x + dx, y + dy) ?? NaN;
      const mine = mineAt(x, y) === 1;
      const unknown = !mine && Number.isNaN(count);
      expected = packCell(mine, mine ? 0 : unknown ? -1 : count);
      assert.equal(incomplete.has(cell), unknown);
    }
    assert.equal(cells[cell], expected, `cell ${cell}`);
  }
  return incomplete.size;
};
assert.equal(check(), 0);
maps.delete("1,0");
maps.delete("-1,-1");
assert.ok(check() > 0);
console.log("OK  : bulk reveals match cell-by-cell counting");
