// Drives the full-screen map against a local server, ideally one that runs a
// large world (see docs/PERFORMANCE.md).
import assert from "node:assert/strict";
import { chromium, devices } from "playwright";

const base = new URL(process.env.BASE_URL || "http://localhost:8080");
if (!["localhost", "127.0.0.1"].includes(base.hostname))
  throw new Error("this test requires a local server");
base.searchParams.set("benchmark", "1");
const MIN_ZOOM = 2 ** -11;
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR;

const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];

async function openMap(page) {
  await page.goto(base.href);
  await page.getByRole("button", { name: "Minimap", exact: true }).click();
  await page.waitForFunction(() => window.__minimap);
}

// Everything on screen is loaded, verified and opaque.
const settle = (page) =>
  page.waitForFunction(
    () => {
      const { animating, overviewTiles: t } = window.__minimap;
      const current = t.wanted.every((tile) => tile.loadedAt && !tile.abort);
      return !animating && !t.plan && !t.fetches && t.wanted.length && current;
    },
    null,
    { polling: 30, timeout: 20000 }
  );

const wheel = (page, deltaY) =>
  page.getByTestId("overview-minimap").evaluate((canvas, deltaY) => {
    const rect = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY,
        clientX: rect.x + rect.width / 2,
        clientY: rect.y + rect.height / 2,
        bubbles: true,
        cancelable: true,
      })
    );
  }, deltaY);

const exploredPixels = (page) =>
  page.getByTestId("overview-minimap").evaluate((canvas) => {
    const { data } = canvas
      .getContext("2d")
      .getImageData(0, 0, canvas.width, canvas.height);
    let count = 0;
    for (let i = 0; i < data.length; i += 4)
      if (data[i] !== 192 || data[i + 1] !== 192 || data[i + 2] !== 192)
        count++;
    return count;
  });

// Steps through all zoom levels and compares each picture with the previous
// one, over the same part of the world. A level switch would stand out.
async function measureContinuity(page) {
  const changes = [];
  const perLevel = 5;
  for (let step = 0; ; step++) {
    const { zoom, change } = await page
      .getByTestId("overview-minimap")
      .evaluate(
        (canvas, shrink) => {
          const small = new OffscreenCanvas(48, 48);
          const ctx = small.getContext("2d", { willReadFrequently: true });
          ctx.imageSmoothingQuality = "high";
          const side = Math.min(canvas.width, canvas.height) * 0.8;
          const s = window.__previous ? side * shrink : side;
          const sample = (s) => {
            ctx.drawImage(
              canvas,
              (canvas.width - s) / 2,
              (canvas.height - s) / 2,
              s,
              s,
              0,
              0,
              48,
              48
            );
            return ctx.getImageData(0, 0, 48, 48).data;
          };
          const now = sample(s);
          let change = 0;
          if (window.__previous)
            for (let i = 0; i < now.length; i++)
              change += Math.abs(now[i] - window.__previous[i]);
          window.__previous = sample(side);
          return {
            zoom: window.__minimap.view.zoom,
            change: change / (48 * 48 * 3),
          };
        },
        2 ** (-1 / perLevel)
      );
    if (step) changes.push({ zoom, change });
    if (zoom <= MIN_ZOOM * 1.01) break;
    await wheel(page, Math.LN2 / perLevel / 0.0007 / 2.5);
    await page.waitForTimeout(40);
    await settle(page);
  }
  return changes;
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
});
try {
  const only = process.argv[2];
  const cases = [
    ["desktop", { viewport: { width: 1920, height: 1080 } }],
    ["phone", devices["iPhone 13"]],
  ];
  for (const [name, options] of cases) {
    if (only && only !== name) continue;
    const context = await browser.newContext(options);
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openMap(page);
    await settle(page);
    const shot = async (label) =>
      SCREENSHOT_DIR &&
      page
        .getByTestId("overview-minimap")
        .screenshot({ path: `${SCREENSHOT_DIR}/${name}-${label}.png` });
    await shot("open");

    // Every level blends into the next.
    const changes = await measureContinuity(page);
    if (process.env.VERBOSE)
      for (const { zoom, change } of changes)
        console.log(name, `1/${(1 / zoom).toFixed(2)}`, change.toFixed(2));
    // Magnified cells change more per step, but a pop would stick out from both
    // of its neighbours.
    const all = changes.map(({ change }) => change);
    const pops = all
      .slice(1, -1)
      .map((change, i) => change - Math.max(all[i], all[i + 2]));
    const pop = Math.max(...pops);
    console.log(
      `${name}: change per zoom step: median ${percentile(all, 0.5).toFixed(2)}, ` +
        `largest pop ${pop.toFixed(2)} at 1/${(1 / changes[pops.indexOf(pop) + 1].zoom).toFixed(1)}`
    );
    assert.ok(pop < 0.5, "a level switch is visible");

    // The zoom limit doesn't depend on the world, nor does it move the view.
    const before = await page.evaluate(() => window.__minimap.view);
    await wheel(page, 5000);
    await page.waitForTimeout(150);
    assert.deepEqual(await page.evaluate(() => window.__minimap.view), before);
    assert.ok((await exploredPixels(page)) > 20, "the world is not visible");
    await shot("whole-world");

    // Panning on past the world only shows unexplored space.
    const box = await page.getByTestId("overview-minimap").boundingBox();
    for (let i = 0; i < 3; i++) {
      await page.mouse.move(box.x + 10, box.y + 10);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 10, box.y + box.height - 10, {
        steps: 8,
      });
      await page.mouse.up();
    }
    await settle(page);
    assert.ok((await exploredPixels(page)) < 5, "unexpected pixels in space");
    assert.equal(
      await page.evaluate(() => window.__minimap.view.zoom),
      MIN_ZOOM
    );

    // A fast sweep across all levels, without waiting for anything.
    await openMap(page);
    await settle(page);
    const sweep = await page
      .getByTestId("overview-minimap")
      .evaluate(async (canvas) => {
        const rect = canvas.getBoundingClientRect();
        const { stats } = window.__minimap.overviewTiles;
        const requests = stats.requests;
        const frames = [];
        let last = performance.now();
        for (let i = 0; i < 240; i++) {
          await new Promise(requestAnimationFrame);
          const now = performance.now();
          frames.push(now - last);
          last = now;
          canvas.dispatchEvent(
            new WheelEvent("wheel", {
              deltaY: i < 120 ? 45 : -45,
              clientX: rect.x + rect.width / 2,
              clientY: rect.y + rect.height / 2,
              cancelable: true,
            })
          );
        }
        return { frames, requests: stats.requests - requests };
      });
    const started = Date.now();
    await settle(page);
    console.log(
      `${name}: sweep: frames p50 ${percentile(sweep.frames, 0.5).toFixed(1)} ms, ` +
        `p95 ${percentile(sweep.frames, 0.95).toFixed(1)} ms; ` +
        `${sweep.requests} requests; settled ${Date.now() - started} ms later`
    );

    // Patched tiles look the same as freshly fetched ones.
    const patched = await page.evaluate(async () => {
      const { overviewTiles } = window.__minimap;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const pixels = (image) => {
        const canvas = new OffscreenCanvas(256, 256);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, 256, 256).data;
      };
      let checked = 0;
      let different = 0;
      for (const tile of overviewTiles.wanted) {
        if (!tile.image?.getContext) continue;
        const response = await fetch(`/overview/${tile.key}`);
        const fresh = pixels(await createImageBitmap(await response.blob()));
        await new Promise((resolve) => setTimeout(resolve, 150));
        checked++;
        if (pixels(tile.image).some((v, i) => v !== fresh[i])) different++;
      }
      return { patches: overviewTiles.stats.patches, checked, different };
    });
    console.log(`${name}: live updates:`, patched);
    assert.equal(patched.different, 0, "patched tiles differ");

    if (options.hasTouch) {
      // Pinch, lift one finger, and go on panning with the other.
      const view = await page
        .getByTestId("overview-minimap")
        .evaluate(async (canvas) => {
          const touches = (points) =>
            points.map(
              ([clientX, clientY], identifier) =>
                new Touch({ identifier, target: canvas, clientX, clientY })
            );
          const send = (type, points) =>
            canvas.dispatchEvent(
              new TouchEvent(type, {
                touches: touches(points),
                bubbles: true,
                cancelable: true,
              })
            );
          const from = window.__minimap.view.zoom;
          send("touchstart", [
            [100, 300],
            [300, 300],
          ]);
          send("touchmove", [
            [150, 300],
            [250, 300],
          ]);
          send("touchend", [[150, 300]]);
          canvas.dispatchEvent(
            new PointerEvent("pointermove", {
              clientX: 180,
              clientY: 330,
              bubbles: true,
            })
          );
          await new Promise((resolve) => setTimeout(resolve, 100));
          return { ...window.__minimap.view, from };
        });
      assert.ok(Math.abs(view.zoom / view.from - 0.5) < 0.01, "pinch zoom");
      assert.ok(Number.isFinite(view.x) && Number.isFinite(view.y));
    }
    assert.deepEqual(errors, []);
    console.log(`${name}: OK`);
    await context.close();
  }
} finally {
  await browser.close();
}
