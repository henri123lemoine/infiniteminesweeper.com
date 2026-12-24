import assert from "node:assert/strict";
import { chromium } from "playwright";

const base = new URL(process.env.BASE_URL || "http://localhost:18088");
if (!["localhost", "127.0.0.1"].includes(base.hostname))
  throw new Error("world overview test requires a local server");
base.searchParams.set("benchmark", "1");
const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_PATH
    ? { executablePath: process.env.CHROMIUM_PATH }
    : {}),
});
try {
  for (const viewport of [
    { width: 1920, height: 1080 },
    { width: 390, height: 844 },
  ]) {
    const page = await browser.newPage({ viewport });
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(base.href);
    await page.getByRole("button", { name: "Minimap", exact: true }).click();
    const root = page.getByTestId("overview-minimap");
    await root.waitFor();
    const canvas = root.locator("canvas");
    await page.waitForFunction(() => window.__minimapBenchmark?.worldBounds);
    const wheel = (deltaY) =>
      canvas.evaluate((element, deltaY) => {
        const rect = element.getBoundingClientRect();
        element.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY,
            clientX: rect.x + rect.width / 2,
            clientY: rect.y + rect.height / 2,
            bubbles: true,
            cancelable: true,
          })
        );
      }, deltaY);
    await wheel(40000);
    await page.waitForFunction(
      () => window.__minimapBenchmark?.worldMode && window.__minimapPaint?.ready
    );
    const result = await page.evaluate(() => ({
      ...window.__minimapBenchmark,
      width: document.querySelector('[data-testid="overview-minimap"]')
        .clientWidth,
      height: document.querySelector('[data-testid="overview-minimap"]')
        .clientHeight,
    }));
    assert.ok(
      result.minZoom < 0.125,
      "fixture needs a world larger than the old zoom limit"
    );
    assert.equal(result.view.zoom, result.minZoom);
    assert.ok(result.view.x <= result.worldBounds.originX * 64);
    assert.ok(result.view.y <= result.worldBounds.originY * 64);
    assert.ok(
      result.view.x + result.width / result.view.zoom >=
        (result.worldBounds.originX + result.worldBounds.widthChunks) * 64
    );
    assert.ok(
      result.view.y + result.height / result.view.zoom >=
        (result.worldBounds.originY + result.worldBounds.heightChunks) * 64
    );
    const colored = await canvas.evaluate((element) => {
      const pixels = element
        .getContext("2d")
        .getImageData(0, 0, element.width, element.height).data;
      let n = 0;
      for (let i = 0; i < pixels.length; i += 4)
        if (pixels[i] !== 192 || pixels[i + 1] !== 192 || pixels[i + 2] !== 192)
          n++;
      return n;
    });
    assert.ok(colored > 20, "world map did not draw visible pixels");
    await page.waitForTimeout(400);
    const requestsBefore = await root.getAttribute("data-request-count");
    const box = await canvas.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      box.x + box.width / 2 + 30,
      box.y + box.height / 2 + 20,
      { steps: 4 }
    );
    await page.mouse.up();
    await page.waitForTimeout(600);
    assert.equal(
      await root.getAttribute("data-request-count"),
      requestsBefore,
      "wide pan must not fetch regional snapshots"
    );
    await wheel(40000);
    await wheel(-18000);
    await page.waitForFunction(
      () =>
        !window.__minimapBenchmark?.worldMode &&
        window.__minimapBenchmark?.targetReady
    );
    if (viewport.width < 500) {
      await canvas.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        const touches = (distance) =>
          [-1, 1].map(
            (side, identifier) =>
              new Touch({
                identifier,
                target: element,
                clientX: x + (side * distance) / 2,
                clientY: y,
              })
          );
        const dispatch = (type, list) =>
          element.dispatchEvent(
            new TouchEvent(type, {
              touches: list,
              targetTouches: list,
              changedTouches: list,
              bubbles: true,
              cancelable: true,
            })
          );
        for (let i = 0; i < 3; i++) {
          dispatch("touchstart", touches(180));
          dispatch("touchmove", touches(2));
          dispatch("touchend", []);
        }
      });
      await page.waitForFunction(
        () =>
          window.__minimapBenchmark?.worldMode &&
          window.__minimapBenchmark?.view.zoom ===
            window.__minimapBenchmark?.minZoom &&
          window.__minimapPaint?.ready
      );
      console.log("OK: mobile pinch reaches full-world fit");
    }
    assert.deepEqual(errors, []);
    console.log(
      `OK: ${viewport.width}x${viewport.height} fit, pan, and return to detail; ${colored} non-background pixels`
    );
    await page.close();
  }
} finally {
  await browser.close();
}
