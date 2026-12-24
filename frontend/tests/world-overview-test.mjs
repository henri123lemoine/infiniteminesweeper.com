import assert from "node:assert/strict";
import {
  fitWorldOverview,
  usesWorldOverview,
  targetOverviewLOD,
  overviewRegionForView,
  OVERVIEW_MAX_PIXELS,
  OVERVIEW_MAX_SIDE,
} from "../src/overviewGeometry.js";

const world = {
  originX: -500,
  originY: -4200,
  widthChunks: 1200,
  heightChunks: 4500,
};
for (const [width, height] of [
  [1920, 1080],
  [3840, 2160],
  [390, 844],
  [16384, 8192],
]) {
  const view = fitWorldOverview(world, width, height);
  assert.ok(view.zoom < 0.125 && view.zoom > 0);
  assert.ok(view.x <= world.originX * 64 && view.y <= world.originY * 64);
  assert.ok(
    view.x + width / view.zoom >= (world.originX + world.widthChunks) * 64
  );
  assert.ok(
    view.y + height / view.zoom >= (world.originY + world.heightChunks) * 64
  );
  assert.ok(usesWorldOverview(view.zoom, width, height));
  for (const zoom of [0.005, 0.012, 0.018, 0.025, 0.04, 0.08, 0.125, 1]) {
    if (usesWorldOverview(zoom, width, height)) continue;
    const lod = targetOverviewLOD(zoom, width, height);
    const region = overviewRegionForView(
      { x: -12.1, y: 31.9, zoom },
      width,
      height,
      lod
    );
    assert.ok(
      region.widthChunks * region.heightChunks * lod * lod <=
        OVERVIEW_MAX_PIXELS
    );
    assert.ok(
      region.widthChunks * lod <= OVERVIEW_MAX_SIDE &&
        region.heightChunks * lod <= OVERVIEW_MAX_SIDE
    );
  }
}
console.log("OK  : full-world fitting and bounded regional crossover");
