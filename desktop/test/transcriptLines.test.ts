import { describe, expect, it } from "vitest";
import { groupTranscriptLines, type TranscriptLineSegment } from "../src/lib/transcriptLines";

/** One recognizer token per word, `step` ms apart, each `length` ms long. */
function tokens(words: string[], start = 0, step = 300, length = 250): TranscriptLineSegment[] {
  return words.map((text, i) => ({ startMs: start + i * step, endMs: start + i * step + length, text }));
}

describe("groupTranscriptLines", () => {
  it("returns no lines for no segments or only blank ones", () => {
    expect(groupTranscriptLines([])).toEqual([]);
    expect(groupTranscriptLines(tokens([" ", ""]))).toEqual([]);
  });

  it("folds word tokens into one line with spaces", () => {
    expect(groupTranscriptLines(tokens(["so", "this", "is", "the", "plan"]))).toEqual([
      { startMs: 0, endMs: 1450, text: "so this is the plan" },
    ]);
  });

  it("attaches punctuation tokens to the word before them", () => {
    expect(groupTranscriptLines(tokens(["well", ",", "it", "works", "!"]))).toEqual([
      { startMs: 0, endMs: 1450, text: "well, it works!" },
    ]);
  });

  it("starts a new line after the end of a sentence", () => {
    expect(groupTranscriptLines(tokens(["Done.", "Next", "one"]))).toEqual([
      { startMs: 0, endMs: 250, text: "Done." },
      { startMs: 300, endMs: 850, text: "Next one" },
    ]);
  });

  it("starts a new line after a pause of 700 ms or more", () => {
    const segments = [
      { startMs: 0, endMs: 200, text: "first" },
      { startMs: 899, endMs: 1000, text: "same" },
      { startMs: 1700, endMs: 1800, text: "second" },
    ];
    expect(groupTranscriptLines(segments)).toEqual([
      { startMs: 0, endMs: 1000, text: "first same" },
      { startMs: 1700, endMs: 1800, text: "second" },
    ]);
  });

  it("caps a line at 14 seconds of unbroken speech", () => {
    // One short word a second, 100 ms apart: no pause and no width break.
    const lines = groupTranscriptLines(tokens(Array.from({ length: 30 }, () => "a"), 0, 1000, 900));
    expect(lines.map((line) => [line.startMs, line.endMs])).toEqual([
      [0, 13_900],
      [14_000, 27_900],
      [28_000, 29_900],
    ]);
    expect(lines.map((line) => line.text.split(" ").length)).toEqual([14, 14, 2]);
  });

  it("caps a line at about two rows of text", () => {
    const words = Array.from({ length: 40 }, (_, i) => `word${i}`);
    const lines = groupTranscriptLines(tokens(words, 0, 10, 5));
    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) expect(line.text.length).toBeLessThanOrEqual(90);
    expect(lines.map((line) => line.text).join(" ")).toBe(words.join(" "));
  });

  it("joins scripts that do not space their words without spaces", () => {
    expect(groupTranscriptLines(tokens(["你", "好", "世", "界"])).map((line) => line.text)).toEqual(["你好世界"]);
    expect(groupTranscriptLines(tokens(["今日", "は", "OK"])).map((line) => line.text)).toEqual(["今日はOK"]);
  });

  it("keeps the spaces in Korean", () => {
    expect(groupTranscriptLines(tokens(["안녕", "세계"])).map((line) => line.text)).toEqual(["안녕 세계"]);
  });

  it("counts full-width glyphs as two columns when capping a line", () => {
    const lines = groupTranscriptLines(tokens(Array.from({ length: 60 }, () => "語"), 0, 10, 5));
    expect(lines.map((line) => line.text.length)).toEqual([45, 15]);
  });

  it("never gives a line an end before its start", () => {
    expect(groupTranscriptLines([{ startMs: 500, endMs: 100, text: "odd" }])).toEqual([
      { startMs: 500, endMs: 500, text: "odd" },
    ]);
  });
});
