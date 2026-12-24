import assert from "node:assert/strict";
import { Camera, easePlayers } from "../src/camera.js";

const near = (a, b, tolerance = 1e-6) =>
  assert.ok(Math.abs(a - b) <= tolerance, `${a} is not ${b}`);
const settle = (camera, ms = 8) => {
  let frames = 0;
  while (camera.step(ms)) assert.ok(++frames < 1000, "never settles");
};
const create = () =>
  new Camera({ x: 5000, y: -300, zoom: 1, minZoom: 0.1, maxZoom: 5 });

{
  const camera = create();
  const worldX = camera.x + 400;
  const worldY = camera.y + 250;
  let last = camera.zoom;
  camera.zoomBy(0.2, 400, 250);
  for (let i = 0; camera.step(8); i++) {
    assert.ok(camera.zoom < last, "zoom is monotonic");
    last = camera.zoom;
    near(camera.x + 400 / camera.zoom, worldX);
    near(camera.y + 250 / camera.zoom, worldY);
    assert.ok(i < 1000, "never settles");
  }
  near(camera.zoom, 0.2);
  camera.zoomBy(0.001, 0, 0);
  settle(camera);
  assert.equal(camera.zoom, 0.1);
  console.log("OK  : zooming keeps the cursor's point and stops at the limit");
}

{
  const slow = create();
  const fast = create();
  for (const camera of [slow, fast]) camera.zoomBy(3, 100, 100);
  for (let i = 0; i < 6; i++) fast.step(8);
  for (let i = 0; i < 3; i++) slow.step(16);
  near(slow.zoom, fast.zoom);
  near(slow.x, fast.x);
  console.log("OK  : easing doesn't depend on the frame rate");
}

{
  const camera = create();
  camera.zoomBy(0.5, 100, 100);
  camera.step(8);
  const worldX = camera.x + 100 / camera.zoom;
  camera.panBy(30, 0);
  settle(camera);
  near(camera.x + 130 / camera.zoom, worldX);
  camera.glideBy(64, 0);
  camera.glideBy(64, 32);
  const { x, y } = camera;
  settle(camera);
  near(camera.x, x + 128);
  near(camera.y, y + 32);
  console.log("OK  : panning during a zoom and gliding add up");
}

{
  const player = () => new Map([[1, { x: 0, y: 0, targetX: 10, targetY: 0 }]]);
  const once = player();
  const often = player();
  easePlayers(once, 0);
  easePlayers(once, 100);
  for (const now of [0, 0, 20, 20, 70, 100]) easePlayers(often, now);
  near(once.get(1).x, often.get(1).x);
  assert.ok(once.get(1).x > 0);
  console.log("OK  : several views can ease the same players");
}
