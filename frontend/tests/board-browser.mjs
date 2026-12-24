// Measures how smoothly the board zooms and pans against a local server,
// ideally one that runs a large world (see docs/PERFORMANCE.md).
import { chromium, devices } from "playwright";

const base = new URL(process.env.BASE_URL || "http://localhost:8080");
if (!["localhost", "127.0.0.1"].includes(base.hostname))
  throw new Error("this test requires a local server");
base.pathname = process.env.LOCATION || "/@0,0";
base.searchParams.set("benchmark", "1");
// Octaves per wheel unit, over ln 2; matches onWheel and onZoom.
const WHEEL_RATE = Number(process.env.WHEEL_RATE || 0.0007 * 1.6);
const SCREENSHOT_DIR = process.env.SCREENSHOT_DIR;

const percentile = (values, p) =>
  [...values].sort((a, b) => a - b)[Math.floor((values.length - 1) * p)];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function measure(page, cdp, name, label, act) {
  const busy = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find((m) => m.name === "TaskDuration").value * 1000;
  };
  await page.evaluate(() => {
    const bench = (window.__bench = { frames: [], tasks: [], on: true });
    let last = performance.now();
    const step = (now) => {
      bench.frames.push(now - last);
      last = now;
      if (bench.on) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    bench.observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) bench.tasks.push(entry.duration);
    });
    bench.observer.observe({ type: "longtask" });
  });
  const before = await busy();
  await act();
  const spent = (await busy()) - before;
  const { frames, tasks } = await page.evaluate(async () => {
    window.__bench.on = false;
    await new Promise((resolve) => setTimeout(resolve, 50));
    window.__bench.observer.disconnect();
    return window.__bench;
  });
  frames.shift();
  const ms = (value) => value.toFixed(1).padStart(6);
  console.log(
    `${name} ${label}`.padEnd(30),
    `frame p50 ${ms(percentile(frames, 0.5))}  p95 ${ms(percentile(frames, 0.95))}` +
      `  p99 ${ms(percentile(frames, 0.99))}  max ${ms(Math.max(...frames))}` +
      `  | busy/frame ${ms(spent / frames.length)}` +
      `  | long tasks ${tasks.length} (${Math.round(tasks.reduce((a, b) => a + b, 0))} ms)`
  );
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_PATH,
  args: process.env.CHROMIUM_ARGS?.split(" "),
});
try {
  const cases = [
    [
      "desktop",
      { viewport: { width: 1728, height: 1080 }, deviceScaleFactor: 2 },
      1,
    ],
    ["phone", { ...devices["iPhone 13"], defaultBrowserType: undefined }, 4],
  ];
  for (const [name, options, slowdown] of cases) {
    if (process.argv[2] && process.argv[2] !== name) continue;
    const context = await browser.newContext(options);
    await context.addInitScript(() => localStorage.setItem("helpSeen", "1"));
    const page = await context.newPage();
    page.on("pageerror", (error) => {
      console.error(error);
      process.exitCode = 1;
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send("Performance.enable");
    await page.goto(base.href);
    await page.waitForTimeout(1500);
    await page
      .getByPlaceholder("Your name")
      .fill(`bench${Math.random().toString(36).slice(2, 10)}`);
    await page.getByRole("button", { name: "Join Game" }).click();
    await page.locator(".home-backdrop").waitFor({ state: "detached" });
    await sleep(1500);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: slowdown });

    const { width, height } = options.viewport;
    const shot = async (label) =>
      SCREENSHOT_DIR &&
      page.screenshot({ path: `${SCREENSHOT_DIR}/${name}-${label}.png` });
    const zoom = (octaves, ms) =>
      page.evaluate(
        ([deltaY, ms, clientX, clientY]) =>
          new Promise((resolve) => {
            const target = document.elementFromPoint(clientX, clientY);
            let sent = 0;
            const start = performance.now();
            const step = () => {
              const share = Math.min(1, (performance.now() - start) / ms);
              target.dispatchEvent(
                new WheelEvent("wheel", {
                  deltaY: deltaY * (share - sent),
                  clientX,
                  clientY,
                  bubbles: true,
                  cancelable: true,
                })
              );
              sent = share;
              if (share < 1) requestAnimationFrame(step);
              else setTimeout(resolve, 100);
            };
            requestAnimationFrame(step);
          }),
        [(-octaves * Math.LN2) / WHEEL_RATE, ms, width / 2, height / 2]
      );
    const drag = async (dx, dy, ms) => {
      const x = width / 2 - dx / 2;
      const y = height / 2 - dy / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      const steps = Math.round(ms / 8);
      for (let i = 1; i <= steps; i++) {
        await Promise.all([
          page.mouse.move(x + (dx * i) / steps, y + (dy * i) / steps),
          sleep(8),
        ]);
      }
      await page.mouse.up();
    };

    await shot("start");
    await measure(page, cdp, name, "zoom out, cold", async () => {
      await zoom(-3.4, 1200);
      await sleep(1500);
    });
    await shot("zoomed-out");
    await measure(page, cdp, name, "zoom in and out", async () => {
      for (let i = 0; i < 2; i++) {
        await zoom(3.4, 1200);
        await zoom(-3.4, 1200);
      }
    });
    await measure(page, cdp, name, "pan, zoomed out", async () => {
      for (let i = 0; i < 3; i++) await drag(-width * 0.8, -height * 0.4, 600);
    });
    await shot("panned");
    await zoom(2.2, 600);
    await sleep(500);
    await shot("middle");
    await measure(page, cdp, name, "pan, middle zoom", async () => {
      for (let i = 0; i < 3; i++) await drag(width * 0.8, height * 0.4, 600);
    });
    await context.close();
  }
} finally {
  await browser.close();
}
