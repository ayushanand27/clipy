import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { readWavInfo, readWavSlice, wavFromPcm, type WavInfo } from "../src/audio.js";
import { tempDir } from "./helpers.js";

// Every WAV here is built in memory, so none of these tests needs ffmpeg.

const dir = tempDir("clipy-wav-test-");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function writeWav(buf: Buffer): string {
  const path = join(dir, `${n++}.wav`);
  writeFileSync(path, buf);
  return path;
}

/** `samples` 16-bit samples where sample i is i (wrapped), so every slice can be checked. */
function ramp(samples: number): Buffer {
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE((i % 65536) - 32768, i * 2);
  return pcm;
}

/** A RIFF chunk: id, little-endian length, body and the pad byte an odd length needs. */
function chunk(id: string, body: Buffer, len = body.length): Buffer {
  const head = Buffer.alloc(8);
  head.write(id, 0, "ascii");
  head.writeUInt32LE(len, 4);
  return Buffer.concat([head, body, Buffer.alloc(body.length % 2)]);
}

/** A RIFF/WAVE file holding the given chunks, in order. */
function riff(...chunks: Buffer[]): Buffer {
  return chunk("RIFF", Buffer.concat([Buffer.from("WAVE", "ascii"), ...chunks]));
}

/** The fmt chunk wavFromPcm writes (16 kHz mono 16-bit PCM). */
const fmt16k = wavFromPcm(Buffer.alloc(0)).subarray(12, 36);

/** wavFromPcm's output with the data chunk's length field replaced. */
function withDataLength(pcm: Buffer, len: number): Buffer {
  const buf = wavFromPcm(pcm);
  buf.writeUInt32LE(len, 40);
  return buf;
}

describe("readWavInfo", () => {
  it("reads a plain file", async () => {
    const info = await readWavInfo(writeWav(wavFromPcm(ramp(16000 * 2))));
    expect(info).toEqual({ sampleRate: 16000, channels: 1, bitsPerSample: 16, dataOffset: 44, dataBytes: 64000, durationSec: 2 });
  });

  it("reads the sample rate wavFromPcm was given", async () => {
    const info = await readWavInfo(writeWav(wavFromPcm(ramp(8000), 8000)));
    expect(info.sampleRate).toBe(8000);
    expect(info.durationSec).toBe(1);
  });

  it("skips an odd-length LIST chunk before fmt, padding byte included", async () => {
    const list = chunk("LIST", Buffer.from("INFOx", "ascii"));
    expect(list.length).toBe(8 + 5 + 1);
    const pcm = ramp(1600);
    const info = await readWavInfo(writeWav(riff(list, fmt16k, chunk("data", pcm))));
    expect(info.dataOffset).toBe(12 + list.length + fmt16k.length + 8);
    expect(info.dataBytes).toBe(pcm.length);
    expect(info.durationSec).toBeCloseTo(0.1, 10);
  });

  it("trusts the file size when the data length is the 0xFFFFFFFF placeholder", async () => {
    const pcm = ramp(16000);
    const info = await readWavInfo(writeWav(withDataLength(pcm, 0xffffffff)));
    expect(info.dataBytes).toBe(pcm.length);
    expect(info.durationSec).toBe(1);
  });

  it("trusts the file size when the data length runs past the end", async () => {
    const pcm = ramp(16000);
    const info = await readWavInfo(writeWav(withDataLength(pcm, pcm.length + 1000)));
    expect(info.dataBytes).toBe(pcm.length);
  });

  it("reads a data length of 0 as no audio, even with bytes after it", async () => {
    // Today's behaviour: only a length longer than the file (such as the
    // 0xFFFFFFFF placeholder) falls back to the file size. A writer that leaves
    // the length at 0 until it finishes would read as 0 s here (see the pull
    // request for whether that is right).
    const info = await readWavInfo(writeWav(withDataLength(ramp(16000), 0)));
    expect(info.dataBytes).toBe(0);
    expect(info.durationSec).toBe(0);
  });

  it("rejects a file that is not RIFF", async () => {
    const notRiff = wavFromPcm(ramp(100));
    notRiff.write("RIFX", 0, "ascii");
    const path = writeWav(notRiff);
    await expect(readWavInfo(path)).rejects.toThrow(`${path} is not a WAV file`);
    await expect(readWavInfo(writeWav(Buffer.from("hello")))).rejects.toThrow(/is not a WAV file/);
  });

  it("rejects a data chunk that comes before fmt", async () => {
    const path = writeWav(riff(chunk("data", ramp(100)), fmt16k));
    await expect(readWavInfo(path)).rejects.toThrow(`${path} has no PCM data chunk`);
  });

  it("rejects a file with fmt but no data chunk", async () => {
    const path = writeWav(riff(fmt16k));
    await expect(readWavInfo(path)).rejects.toThrow(`${path} has no PCM data chunk`);
  });
});

describe("readWavSlice", () => {
  const pcm = ramp(16000 * 3);
  const path = writeWav(wavFromPcm(pcm));
  let info: WavInfo;

  /** The PCM bytes of a slice, after its 44-byte header. */
  async function slice(startSec: number, durSec: number): Promise<Buffer> {
    info ??= await readWavInfo(path);
    const wav = await readWavSlice(path, info, startSec, durSec);
    expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
    return wav.subarray(44);
  }

  it("cuts the asked-for range", async () => {
    expect((await slice(1, 0.5)).equals(pcm.subarray(32000, 48000))).toBe(true);
  });

  it("clamps a range that runs past the end", async () => {
    expect((await slice(2.5, 10)).equals(pcm.subarray(80000))).toBe(true);
  });

  it("gives an empty WAV for a range that starts past the end", async () => {
    expect((await slice(5, 1)).length).toBe(0);
  });

  it("clamps a start before 0 to the first sample", async () => {
    expect((await slice(-1, 1.5)).equals(pcm.subarray(0, 16000))).toBe(true);
  });

  it("gives an empty WAV for a range that ends before 0", async () => {
    expect((await slice(-2, 1)).length).toBe(0);
  });
});
