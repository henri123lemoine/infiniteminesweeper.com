import assert from "node:assert/strict";
import {
  MAX_LEVEL,
  MIN_ZOOM,
  levelsForScale,
  planTiles,
  plannedTiles,
  regionContains,
} from "../src/overviewGeometry.js";
import { OverviewTiles } from "../src/overviewTiles.js";

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

// How much each level contributes never jumps, not even when the pair changes.
{
  const weights = (scale) => {
    const { fine, coarse, weight, needsFine } = levelsForScale(scale);
    const result = new Array(MAX_LEVEL + 1).fill(0);
    result[coarse] += 1 - weight;
    result[fine] += weight;
    assert.ok(needsFine || weight === 0);
    return result;
  };
  let previous = weights(8);
  for (let depth = -3; depth <= MAX_LEVEL; depth += 0.01) {
    const now = weights(2 ** -depth);
    now.forEach((w, i) => assert.ok(Math.abs(w - previous[i]) < 0.05));
    previous = now;
  }
}

// Every screen is covered at every zoom, within the server's limits.
for (const [width, height, ratio] of [
  [390, 844, 3],
  [1920, 1080, 1],
  [3840, 2160, 2],
  [7680, 4320, 2],
])
  for (let zoom = 8; zoom >= MIN_ZOOM; zoom *= 0.83) {
    const view = { x: -1e6 - 0.3, y: 12345.6, zoom };
    const plan = planTiles(view, width, height, ratio);
    assert.ok(plan.live.length <= 4);
    assert.ok(plannedTiles(plan).length <= 700);
    for (const region of [...plan.live, ...plan.backdrop]) {
      const { level } = region;
      const tile = (x, y) => ({
        level,
        x: Math.floor(x / (256 * 2 ** level)),
        y: Math.floor(y / (256 * 2 ** level)),
      });
      const right = view.x + (width - 1) / zoom;
      const bottom = view.y + (height - 1) / zoom;
      assert.ok(regionContains(region, tile(view.x, view.y)));
      assert.ok(regionContains(region, tile(right, bottom)));
    }
  }

globalThis.createImageBitmap = async (blob) => ({ blob, close() {} });
globalThis.OffscreenCanvas = class {
  painted = [];
  getContext() {
    return {
      drawImage() {},
      fillRect() {},
      createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
      putImageData: ({ data }, x, y) => this.painted.push([data[0], x, y]),
    };
  }
};

function setup() {
  const requests = [];
  globalThis.fetch = (url, { signal }) =>
    new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")));
      const respond = async (
        revision,
        status = 200,
        etag = `"${revision}"`
      ) => {
        resolve({
          ok: status < 300,
          status,
          headers: new Headers({ "X-Overview-Revision": revision, ETag: etag }),
          blob: async () => url,
        });
        await flush();
      };
      requests.push({ url, signal, respond });
    });
  const subscriptions = [];
  const palette = Uint32Array.from({ length: 256 }, (_, i) => i);
  const tiles = new OverviewTiles(palette, (s) => subscriptions.push(s));
  tiles.onChange = () => {};
  return { tiles, requests, subscriptions };
}
const region = (x, y = 0, level = 7) => ({ level, x, y, width: 1, height: 1 });
const patch = (revision, index, x = 3) => ({
  level: 7,
  revision,
  blocks: [{ x, y: 5, pixels: [index] }],
});

// A tile that is older than its subscription is fetched again; a newer one isn't.
{
  const { tiles, requests, subscriptions } = setup();
  tiles.applyPlan({ live: [region(0)], backdrop: [] });
  assert.equal(requests.length, 1);
  await requests[0].respond(5);
  tiles.onSubscribed({ id: subscriptions[0].id, revision: 7 });
  assert.equal(requests.length, 2, "may have missed revisions 6 and 7");
  await requests[1].respond(7);
  assert.equal(requests.length, 2);
  assert.ok(tiles.get(7, 0, 0));

  // Patches apply once, in order, and never to other tiles.
  tiles.onPatch(patch(7, 9));
  assert.ok(tiles.get(7, 0, 0).image.blob, "already part of the image");
  tiles.onPatch(patch(8, 9));
  tiles.onPatch(patch(8, 9, 300));
  assert.deepEqual(tiles.get(7, 0, 0).image.painted, [[9, 3, 5]]);

  // Leaving the screen ends coverage; coming back checks for changes.
  tiles.applyPlan({ live: [region(9)], backdrop: [] });
  tiles.onSubscribed({ id: subscriptions.at(-1).id, revision: 8 });
  await requests.at(-1).respond(8, 204);
  assert.equal(tiles.get(7, 9, 0).image, null, "unexplored");
  tiles.applyPlan({ live: [region(0)], backdrop: [] });
  const count = requests.length;
  tiles.onSubscribed({ id: subscriptions.at(-1).id, revision: 8 });
  assert.equal(requests.length, count, "nothing changed meanwhile");
  tiles.applyPlan({ live: [region(9)], backdrop: [] });
  tiles.onSubscribed({ id: subscriptions.at(-1).id, revision: 8 });
  tiles.applyPlan({ live: [region(0)], backdrop: [] });
  tiles.onSubscribed({ id: subscriptions.at(-1).id, revision: 11 });
  assert.equal(requests.at(-1).url, "/overview/7/0/0");

  // A new connection invalidates revisions but keeps the pictures.
  await requests.at(-1).respond(11);
  const subscribed = subscriptions.length;
  tiles.onConnected();
  assert.equal(subscriptions.length, subscribed + 1);
  assert.ok(tiles.get(7, 0, 0));
  assert.equal(requests.at(-1).signal.aborted, false);
  tiles.release();
  assert.deepEqual(subscriptions.at(-1).regions, []);
}

// A patch that overtakes the response it belongs after is not lost.
{
  const { tiles, requests, subscriptions } = setup();
  tiles.applyPlan({ live: [region(0)], backdrop: [] });
  tiles.onSubscribed({ id: subscriptions[0].id, revision: 1 });
  tiles.onPatch(patch(2, 4));
  tiles.onPatch(patch(3, 6));
  await requests[0].respond(2);
  assert.deepEqual(tiles.get(7, 0, 0).image.painted, [[6, 3, 5]]);
  assert.equal(requests.length, 1);
}

// Requests are limited, aborted once unwanted, and retried later on failure.
{
  const { tiles, requests } = setup();
  const wide = { level: 5, x: 0, y: 0, width: 10, height: 10 };
  tiles.applyPlan({ live: [], backdrop: [wide] });
  assert.equal(requests.length, 8);
  tiles.applyPlan({ live: [], backdrop: [region(0)] });
  await flush();
  assert.ok(requests.slice(0, 8).every((r) => r.signal.aborted));
  assert.equal(requests.length, 9);
  await requests[8].respond(0, 503);
  assert.equal(requests.length, 9);
  assert.equal(tiles.get(7, 0, 0), null);
  assert.ok(tiles.retryTimer);
  tiles.release();
  clearTimeout(tiles.retryTimer);
}

console.log("Overview tile checks passed");
