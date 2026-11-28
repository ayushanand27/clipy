import { readdirSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { detectSilences, extractAudio, readWavInfo, readWavSlice } from "../src/audio.js";
import { transcribe } from "../src/index.js";
import { ff, hasFfmpeg, tempDir } from "./helpers.js";

const dir = tempDir();
const video = join(dir, "clip.mp4");
const gappy = join(dir, "gappy.m4a");
const silentVideo = join(dir, "silent.mp4");

beforeAll(() => {
  if (!hasFfmpeg) return;
  // 3 s of 48 kHz stereo tone with a small video track.
  ff(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=3", "-ac", "2", "-shortest", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", video]);
  // tone 2 s, silence 2 s, tone 2 s
  ff([
    "-f", "lavfi", "-i", "sine=frequency=300:duration=2",
    "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono:d=2",
    "-f", "lavfi", "-i", "sine=frequency=300:duration=2",
    "-filter_complex", "[0:a]aresample=44100[a];[2:a]aresample=44100[c];[a][1:a][c]concat=n=3:v=0:a=1",
    "-c:a", "aac", gappy,
  ]);
  ff(["-f", "lavfi", "-i", "color=c=red:s=64x64:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", silentVideo]);
});

describe("extractAudio", () => {
  const prev = process.env.CLIPY_FFMPEG;
  afterEach(() => {
    if (prev === undefined) delete process.env.CLIPY_FFMPEG;
    else process.env.CLIPY_FFMPEG = prev;
  });

  it.runIf(hasFfmpeg)("turns a video into 16 kHz mono 16-bit WAV", async () => {
    const out = join(dir, "clip.wav");
    await extractAudio(video, out);
    const info = await readWavInfo(out);
    expect(info).toMatchObject({ sampleRate: 16000, channels: 1, bitsPerSample: 16 });
    expect(info.durationSec).toBeGreaterThan(2.9);
    expect(info.durationSec).toBeLessThan(3.2);
    const slice = await readWavSlice(out, info, 1, 0.5);
    expect(slice.readUInt32LE(40)).toBe(16000);
  });

  it("says clearly when ffmpeg is missing", async () => {
    process.env.CLIPY_FFMPEG = "/nonexistent/ffmpeg";
    await expect(extractAudio(video, join(dir, "x.wav"))).rejects.toThrow(/ffmpeg was not found/);
  });

  it.runIf(hasFfmpeg)("says clearly when the file has no audio", async () => {
    await expect(extractAudio(silentVideo, join(dir, "y.wav"))).rejects.toThrow(/no audio track/);
  });

  it("can be cancelled", async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(extractAudio(video, join(dir, "z.wav"), ac.signal)).rejects.toThrow(/cancelled/);
  });
});

describe.runIf(hasFfmpeg)("detectSilences", () => {
  it("finds the silent stretch", async () => {
    const wav = join(dir, "gappy.wav");
    await extractAudio(gappy, wav);
    const spans = await detectSilences(wav);
    expect(spans.length).toBeGreaterThanOrEqual(1);
    const mid = spans.find((s) => s.startSec > 1.5 && s.endSec < 4.5);
    expect(mid).toBeDefined();
    expect(mid!.endSec - mid!.startSec).toBeGreaterThan(1.5);
  });
});

describe.runIf(hasFfmpeg)("transcribe with transcription off", () => {
  it("returns no segments and one gap over the file, and cleans up its temp folder", async () => {
    // os.tmpdir() reads TMPDIR on Linux and macOS, but TEMP and then TMP on
    // Windows, so point all three at the scratch folder.
    const tmpVars = ["TMPDIR", "TEMP", "TMP"] as const;
    const prevTmp = tmpVars.map((name) => process.env[name]);
    const scratch = tempDir();
    for (const name of tmpVars) process.env[name] = scratch;
    const stages: string[] = [];
    let r;
    try {
      expect(tmpdir()).toBe(scratch);
      r = await transcribe(video, { kind: "none" }, { onProgress: (p) => stages.push(p.stage) });
    } finally {
      tmpVars.forEach((name, i) => {
        const prev = prevTmp[i];
        if (prev === undefined) delete process.env[name];
        else process.env[name] = prev;
      });
    }
    expect(r.segments).toEqual([]);
    expect(r.engine).toBe("none");
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0]).toMatchObject({ startMs: 0, reason: "transcription off" });
    expect(r.gaps[0].endMs).toBeGreaterThan(2900);
    expect(stages).toContain("extract");
    expect(readdirSync(scratch)).toEqual([]);
  });
});

describe("a file ffmpeg cannot open", () => {
  const prev = process.env.CLIPY_FFMPEG;
  afterEach(() => {
    if (prev === undefined) delete process.env.CLIPY_FFMPEG;
    else process.env.CLIPY_FFMPEG = prev;
  });

  const missing = join(dir, "missing.mp4");
  const text = join(dir, "notes.txt");
  const folder = join(dir, "a-folder");
  writeFileSync(text, "just some words\n");
  mkdirSync(folder, { recursive: true });

  // A hosted kind fails at extraction, before any request; "none" fails while probing.
  const kinds = [
    { kind: "none" },
    { kind: "openai-compatible", baseUrl: "http://127.0.0.1:9", apiKey: "k", model: "m" },
  ] as const;

  for (const config of kinds) {
    it(`says the file does not exist (${config.kind})`, async () => {
      await expect(transcribe(missing, config)).rejects.toThrow(`${missing} does not exist`);
    });

    it(`says the file is not a video or audio file (${config.kind})`, async () => {
      await expect(transcribe(text, config)).rejects.toThrow(`${text} is not a video or audio file`);
    });

    it(`says the path is a folder (${config.kind})`, async () => {
      await expect(transcribe(folder, config)).rejects.toThrow(`${folder} is a folder`);
    });
  }

  /** An ffmpeg stand-in that prints `line` to stderr and fails, for causes that are hard to set up for real. */
  function fakeFfmpeg(line: string): string {
    const bin = join(tempDir(), "ffmpeg");
    writeFileSync(bin, `#!/bin/sh\necho '${line}' >&2\nexit 1\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  it.skipIf(process.platform === "win32")("says the file cannot be opened for lack of permission", async () => {
    process.env.CLIPY_FFMPEG = fakeFfmpeg("Error opening input files: Permission denied");
    for (const config of kinds) {
      await expect(transcribe(video, config)).rejects.toThrow(`${video} cannot be opened: permission denied`);
    }
  });

  it.skipIf(process.platform === "win32")("says a folder is a folder when ffmpeg reports it as permission denied, as on Windows", async () => {
    process.env.CLIPY_FFMPEG = fakeFfmpeg("Error opening input files: Permission denied");
    for (const config of kinds) {
      await expect(transcribe(folder, config)).rejects.toThrow(`${folder} is a folder`);
    }
  });

  it.skipIf(process.platform === "win32")("reads the cause in older ffmpeg's format too", async () => {
    // ffmpeg before 6 prints "<input>: <reason>" with no "Error opening input" line.
    process.env.CLIPY_FFMPEG = fakeFfmpeg(`file:${folder}: Is a directory`);
    for (const config of kinds) {
      await expect(transcribe(folder, config)).rejects.toThrow(`${folder} is a folder`);
    }
  });

  it.skipIf(process.platform === "win32")("keeps the generic message for any other failure and never shows ffmpeg's output", async () => {
    process.env.CLIPY_FFMPEG = fakeFfmpeg("Error opening input files: something-else-SECRET");
    const offErr = await transcribe(video, { kind: "none" }).catch((e: Error) => e);
    expect((offErr as Error).message).toBe(`ffmpeg could not read ${video}`);
    const hostedErr = await transcribe(video, kinds[1]).catch((e: Error) => e);
    expect((hostedErr as Error).message).toBe(`ffmpeg could not read the audio in ${video} (exit 1)`);
    expect((offErr as Error).message + (hostedErr as Error).message).not.toContain("SECRET");
  });

  it.skipIf(process.platform === "win32")("does not blame the input for a problem with the output", async () => {
    process.env.CLIPY_FFMPEG = fakeFfmpeg("[out#0 @ 0x1] Error opening output /tmp/x.wav: Permission denied");
    await expect(extractAudio(video, join(dir, "w.wav"))).rejects.toThrow(`ffmpeg could not read the audio in ${video} (exit 1)`);
  });
});
