#!/usr/bin/env node
/**
 * Record a private virtual display (Xvfb) for 5 seconds with @clipy/capture.
 *
 * Linux only: needs Xvfb and an ffmpeg with x11grab and libx264
 * (Debian/Ubuntu: `sudo apt-get install ffmpeg xvfb xauth`). Build the
 * package once, then run from the repository root:
 *
 *   pnpm --filter @clipy/capture build
 *   node examples/record-virtual-display.mjs [out.mp4]
 *
 * Prints the file, its duration and how many interaction events (pointer
 * moves and clicks) the sidecar saw: on an empty display nothing moves the
 * pointer, so that is 1, its starting position. The display is stopped on
 * every path: success, a failed start or recording, and Ctrl+C (which stops
 * early and keeps what was recorded; a second Ctrl+C quits at once).
 */
import { tmpdir } from "node:os";
import { join } from "node:path";

const SECONDS = 5;

let capture;
try {
  capture = await import(new URL("../packages/capture/dist/index.js", import.meta.url).href);
} catch (err) {
  if (err?.code !== "ERR_MODULE_NOT_FOUND" || !String(err.url ?? err.message).includes("dist/index.js")) throw err;
  console.error("build @clipy/capture first: pnpm --filter @clipy/capture build");
  process.exit(1);
}
const { startCapture, startVirtualDisplay } = capture;

const outPath = process.argv[2] ?? join(tmpdir(), `clipy-virtual-display-${Date.now()}.mp4`);

// Ctrl+C or SIGTERM: stop recording now. A second one quits; the package
// still stops Xvfb and ffmpeg as the process exits.
let interrupt = () => {};
const interrupted = new Promise((resolve) => {
  interrupt = resolve;
});
let signals = 0;
const onSignal = () => {
  if (++signals > 1) process.exit(130);
  interrupt();
};
process.on("SIGINT", onSignal);
process.on("SIGTERM", onSignal);

let display = null;
try {
  display = await startVirtualDisplay({ width: 1280, height: 720 });
  console.log(`virtual display ${display.display} started (Xvfb pid ${display.pid})`);
  for (const w of display.warnings) console.warn(`warning: ${w}`);

  // maxSeconds makes ffmpeg stop by itself after exactly that long.
  const session = await startCapture({ outPath, xDisplay: display.display, maxSeconds: SECONDS });
  console.log(`recording ${display.display} for ${SECONDS} s...`);
  // `ended` also resolves if ffmpeg fails early; stop() then says why.
  await Promise.race([session.ended, interrupted]);
  const result = await session.stop();

  console.log(`file: ${result.path}`);
  console.log(`duration: ${(result.durationMs / 1000).toFixed(2)} s`);
  console.log(`interaction events: ${result.interactions.length}`);
  for (const w of result.warnings) console.warn(`warning: ${w}`);
} catch (err) {
  console.error(`recording failed: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  if (display) {
    await display.stop();
    console.log(`virtual display ${display.display} stopped`);
  }
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);
  if (signals > 0 && process.exitCode === undefined) process.exitCode = 130;
}
