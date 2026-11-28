#!/usr/bin/env node
/**
 * Transcribes a video or audio file on this machine and prints the segments.
 *
 * Install the dependencies and build the packages first, then run from the
 * repository root:
 *
 *   pnpm install --frozen-lockfile
 *   pnpm build
 *   node examples/transcribe-file.mjs some.mp4          # on-device model, nothing leaves the machine
 *   node examples/transcribe-file.mjs some.mp4 --none   # no transcript: prints the gap instead
 *
 * The first local run downloads the english-fast model (about 104 MB, free,
 * one time) into the default model folder, and every later run reuses it.
 * Needs ffmpeg and ffprobe on the PATH.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MODEL = "english-fast";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "packages/transcribe/dist/index.js");

const args = process.argv.slice(2);
const none = args.includes("--none");
const files = args.filter((a) => !a.startsWith("--"));
if (files.length !== 1 || args.some((a) => a.startsWith("--") && a !== "--none")) {
  console.error("Usage: node examples/transcribe-file.mjs <video-or-audio-file> [--none]");
  process.exit(2);
}
const file = files[0];
if (!existsSync(file)) {
  console.error(`No such file: ${file}`);
  process.exit(2);
}

if (!existsSync(dist)) {
  console.error("packages/transcribe/dist is missing. Run `pnpm install --frozen-lockfile && pnpm build` at the repository root first.");
  process.exit(1);
}
const { transcribe, downloadModel, modelStatus, LOCAL_MODELS } = await import(pathToFileURL(dist).href);

/** 83_456 -> "1:23.456" */
function clock(ms) {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  return `${minutes}:${String(seconds).padStart(2, "0")}.${String(total % 1000).padStart(3, "0")}`;
}

/** One progress line per stage step of 10 %, so piped output stays short. */
function progress() {
  const shown = new Map();
  return ({ stage, fraction }) => {
    const step = Math.floor(fraction * 10);
    if (shown.get(stage) === step) return;
    shown.set(stage, step);
    console.error(`${stage} ${step * 10}%`);
  };
}

let config;
if (none) {
  config = { kind: "none" };
} else {
  const status = modelStatus(MODEL);
  if (!status.installed) {
    const mb = Math.round(LOCAL_MODELS[MODEL].sizeBytes / 1_000_000);
    console.error(`Downloading the ${MODEL} model (${mb} MB, free, one time) to ${status.dir}`);
    const onProgress = progress();
    await downloadModel(MODEL, { onProgress: (fraction) => onProgress({ stage: "download", fraction }) });
  }
  config = { kind: "local", model: MODEL };
}

const result = await transcribe(file, config, { onProgress: progress() });

console.log(`engine: ${result.engine}${result.language ? `, language: ${result.language}` : ""}`);
// Segments and gaps in time order, so a gap shows where it falls in the recording.
const lines = [
  ...result.segments.map((s) => ({ at: s.startMs, text: `[${clock(s.startMs)} - ${clock(s.endMs)}] ${s.text}` })),
  ...result.gaps.map((g) => ({ at: g.startMs, text: `gap [${clock(g.startMs)} - ${clock(g.endMs)}] ${g.reason}` })),
].sort((a, b) => a.at - b.at);
for (const line of lines) console.log(line.text);
if (result.segments.length === 0 && result.gaps.length === 0) console.log("No speech found.");
