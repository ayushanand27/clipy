#!/usr/bin/env node
/**
 * Plans the key moments of the synthetic flare sample with the rules alone:
 * no model provider, so nothing leaves the machine.
 *
 * Build the packages first, then run from the repository root:
 *
 *   pnpm build
 *   node examples/plan-moments.mjs
 *
 * The input is built the same way packages/moments/test/planMoments.test.ts
 * builds it, which is also how the desktop app builds it from a recording.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "packages/moments/dist/index.js");
const samplePath = join(root, "packages/moments/test/fixtures/flare-sample.json");

if (!existsSync(dist)) {
  console.error("packages/moments/dist is missing. Run `pnpm build` at the repository root first.");
  process.exit(1);
}
const { planMoments } = await import(pathToFileURL(dist).href);

const sample = JSON.parse(readFileSync(samplePath, "utf8"));

/** The planner input for a recording sidecar: only the fields the planner reads. */
function plannerInput(sample) {
  const keys = ["kind", "time_ms", "x", "y", "button", "key_code", "delta_x", "delta_y", "active"];
  const interactions = sample.events.map((e) => Object.fromEntries(keys.filter((k) => k in e).map((k) => [k, e[k]])));
  const { x, y, width, height, output_width, output_height } = sample.capture;
  return {
    schemaVersion: 2,
    durationMs: sample.durationMs,
    transcript: sample.transcript,
    interactions,
    clickElements: sample.click_elements,
    interactionSelection: "bounded sample; full stream retained locally",
    capture: { x, y, width, height, output_width, output_height },
  };
}

/** 20223 -> "0:20.223" */
function clock(ms) {
  const total = Math.round(ms);
  const minutes = Math.floor(total / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

// No provider: rules only.
const { plan, planner } = await planMoments(plannerInput(sample));
const moments = plan.moments;

console.log(`planner: ${planner}, ${moments.length} moment${moments.length === 1 ? "" : "s"}`);
for (const m of moments) {
  console.log(`${clock(m.timestamp_ms).padStart(9)}  ${String(m.source ?? "").padEnd(6)}  ${m.reason}`);
}
