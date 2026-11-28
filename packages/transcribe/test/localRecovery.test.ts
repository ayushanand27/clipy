/**
 * How transcribeLocal contains a native crash, with a fake speech engine
 * (fixtures/fake-engine.cjs) in place of sherpa-onnx: no model download, a
 * few seconds in all. The fake model folder's model file says what the
 * engine does (see the fixture).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { transcribeLocal } from "../src/local.js";
import { modelStatus } from "../src/models.js";
import { audioInput, tempDir } from "./helpers.js";

const ENGINE = fileURLToPath(new URL("./fixtures/fake-engine.cjs", import.meta.url));
const PIECE_FAILED = "the local model could not transcribe this part";
const EVERY_PART = "Local transcription failed on every part of this recording.";

interface Fake {
  root: string;
  marker: string;
  loads: string;
  /** How many children loaded the engine. */
  children(): number;
}

/** A fake installed english-fast model folder whose model file tells the fake engine what to do. */
function fakeModel(mode: string, extra: Record<string, unknown> = {}): Fake {
  const root = tempDir();
  const dir = join(root, "english-fast");
  mkdirSync(dir);
  const marker = join(root, "crashed.marker");
  const loads = join(root, "loads.txt");
  writeFileSync(join(dir, "model.int8.onnx"), JSON.stringify({ mode, marker, loads, ...extra }));
  writeFileSync(join(dir, "tokens.txt"), "a 0\n");
  writeFileSync(join(dir, ".installed.json"), JSON.stringify({ version: "parakeet-tdt-ctc-110m-en-int8-1" }));
  expect(modelStatus("english-fast", root).installed).toBe(true);
  return {
    root,
    marker,
    loads,
    children: () => (existsSync(loads) ? readFileSync(loads, "utf8").split("\n").filter(Boolean).length : 0),
  };
}

/** 600 s with a pause every 120 s: five pieces for english-fast. */
async function fivePieces() {
  return audioInput(
    600,
    [1, 2, 3, 4].map((k) => ({ startSec: k * 120 - 1, endSec: k * 120 + 1 })),
  );
}

function expectRisingToOne(progress: number[]) {
  expect(progress.length).toBeGreaterThan(0);
  for (let i = 1; i < progress.length; i++) expect(progress[i]).toBeGreaterThanOrEqual(progress[i - 1]);
  expect(progress.at(-1)).toBe(1);
  expect(progress.every((f) => f >= 0 && f <= 1)).toBe(true);
}

describe("transcribeLocal crash recovery (fake engine)", () => {
  it("transcribes every piece when nothing crashes", async () => {
    const fake = fakeModel("ok");
    const input = await fivePieces();
    const r = await transcribeLocal(input, "english-fast", fake.root, ENGINE);
    expect(r.gaps).toEqual([]);
    // Every piece's part of the timeline has words.
    for (let k = 0; k < 5; k++) expect(r.segments.some((s) => s.startMs >= k * 120_000 && s.startMs < (k + 1) * 120_000)).toBe(true);
    expect(r.engine).toBe("local:english-fast");
    expect(fake.children()).toBe(1);
    expectRisingToOne(input.progress);
  });

  it("records a piece whose decode crashed once as the only gap, and restarts for the rest", async () => {
    const fake = fakeModel("crash-once", { crashOn: 2 });
    const input = await fivePieces();
    const r = await transcribeLocal(input, "english-fast", fake.root, ENGINE);
    expect(existsSync(fake.marker)).toBe(true);
    expect(fake.children()).toBe(2);
    expect(r.gaps).toHaveLength(1);
    const [gap] = r.gaps;
    expect(gap.reason).toBe(PIECE_FAILED);
    // The second piece: owns the timeline around the first and second pauses.
    expect(gap.startMs).toBeGreaterThanOrEqual(110_000);
    expect(gap.endMs).toBeLessThanOrEqual(250_000);
    // Pieces 1, 3, 4 and 5 still produce their segments; none starts inside the gap.
    expect(r.segments.every((s) => s.startMs < gap.startMs || s.startMs >= gap.endMs)).toBe(true);
    for (const k of [0, 2, 3, 4]) expect(r.segments.some((s) => s.startMs >= k * 120_000 && s.startMs < (k + 1) * 120_000)).toBe(true);
    expectRisingToOne(input.progress);
  });

  it("fails on every part when every decode crashes, one piece per child", async () => {
    const fake = fakeModel("crash-always");
    const input = await fivePieces();
    await expect(transcribeLocal(input, "english-fast", fake.root, ENGINE)).rejects.toThrow(EVERY_PART);
    // Each child gets one piece further: five pieces, five children.
    expect(fake.children()).toBe(5);
    for (let i = 1; i < input.progress.length; i++) expect(input.progress[i]).toBeGreaterThanOrEqual(input.progress[i - 1]);
  });

  it("rejects with the load error when the engine throws while loading", async () => {
    const fake = fakeModel("throw-load");
    const err = await transcribeLocal(await fivePieces(), "english-fast", fake.root, ENGINE).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    // First line of the engine's message only.
    expect((err as Error).message).toBe("Local transcription failed: the speech model could not be loaded: fake engine: bad weights");
    expect(fake.children()).toBe(1);
  });

  it(
    "gives up after three children when the engine dies while loading",
    async () => {
      const fake = fakeModel("die-load");
      await expect(transcribeLocal(await fivePieces(), "english-fast", fake.root, ENGINE)).rejects.toThrow(EVERY_PART);
      expect(fake.children()).toBe(3);
    },
    15_000,
  );

  it("retries in a fresh child when the first one dies while loading, and loses nothing", async () => {
    const fake = fakeModel("ok", { dieOnLoads: [1] });
    const input = await fivePieces();
    const r = await transcribeLocal(input, "english-fast", fake.root, ENGINE);
    expect(fake.children()).toBe(2);
    expect(r.gaps).toEqual([]);
    for (let k = 0; k < 5; k++) expect(r.segments.some((s) => s.startMs >= k * 120_000 && s.startMs < (k + 1) * 120_000)).toBe(true);
    expectRisingToOne(input.progress);
  });

  it(
    "keeps the pieces done before the engine starts dying while loading, and still ends progress at 1",
    async () => {
      // The first child crashes on its second decode; every child after it dies while loading.
      const fake = fakeModel("crash-once", { crashOn: 2, dieOnLoads: [2, 3, 4, 5, 6] });
      const input = await fivePieces();
      const r = await transcribeLocal(input, "english-fast", fake.root, ENGINE);
      // One child that got somewhere, then three that got nowhere.
      expect(fake.children()).toBe(4);
      expect(r.gaps).toHaveLength(4);
      expect(r.gaps.every((g) => g.reason === PIECE_FAILED)).toBe(true);
      expect(r.segments.length).toBeGreaterThan(0);
      expect(r.segments.every((s) => s.startMs < 120_000)).toBe(true);
      expectRisingToOne(input.progress);
    },
    15_000,
  );

  it("fails on every part when a one-piece recording crashes on its only decode", async () => {
    // The only piece fails and is not retried in a new child.
    const fake = fakeModel("crash-once", { crashOn: 1 });
    await expect(transcribeLocal(await audioInput(20), "english-fast", fake.root, ENGINE)).rejects.toThrow(EVERY_PART);
    expect(fake.children()).toBe(1);
  });
});
