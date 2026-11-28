import { describe, expect, it } from "vitest";
import { jsonErrorOffset } from "../src/json.js";

/** mulberry32: a small seeded PRNG, so every run checks the same inputs. */
function prng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SAMPLE = `{
  "version": 1,
  "model": { "preset": "openrouter", "apiKey": "sk-or-123", "model": "a/b" },
  "transcription": { "kind": "openai-compatible", "baseUrl": "http://127.0.0.1:8000/v1", "model": "large-v3" },
  "list": [1, -2.5, 3e10, 0, true, false, null, "\\u00e9\\n", [], {}]
}`;
const PIECES = ['"', "'", ",", ":", "{", "}", "[", "]", " ", "\n", "\\", "-", "0", "1", ".", "e", "t", "x", "\u0001"];

/** V8's position for a syntax error, when its message gives one. */
function v8Position(text: string): number | undefined | "valid" {
  try {
    JSON.parse(text);
    return "valid";
  } catch (error) {
    const position = /position (\d+)/.exec((error as Error).message)?.[1];
    return position === undefined ? undefined : Number(position);
  }
}

describe("jsonErrorOffset", () => {
  it("returns -1 for valid JSON", () => {
    for (const text of [SAMPLE, "{}", "[]", " 1 ", '"x"', "null", "-0.5e+3", '{"a":[{"b":[]}]}']) {
      expect(jsonErrorOffset(text), text).toBe(-1);
    }
  });

  it("points at the first bad character", () => {
    expect(jsonErrorOffset('{"apiKey": sk-or-123}')).toBe(11);
    expect(jsonErrorOffset("{'kind': 1}")).toBe(1);
    expect(jsonErrorOffset("[1, 2,]")).toBe(6);
    expect(jsonErrorOffset('{"a": tru}')).toBe(9);
    expect(jsonErrorOffset('{"a": 1')).toBe(7); // ends early
    expect(jsonErrorOffset("")).toBe(0);
  });

  it("does not overflow the stack on deep nesting", () => {
    expect(jsonErrorOffset("[".repeat(100_000))).toBe(100_000);
  });

  it("agrees with JSON.parse on random edits of a config file", () => {
    const random = prng(20261127);
    let compared = 0;
    for (let run = 0; run < 5000; run++) {
      let text = SAMPLE;
      for (let edits = 1 + Math.floor(random() * 3); edits > 0; edits--) {
        const at = Math.floor(random() * (text.length + 1));
        const piece = PIECES[Math.floor(random() * PIECES.length)];
        const remove = Math.floor(random() * 3);
        text = text.slice(0, at) + piece + text.slice(at + remove);
      }
      const v8 = v8Position(text);
      const offset = jsonErrorOffset(text);
      if (v8 === "valid") {
        expect(offset, text).toBe(-1);
      } else {
        expect(offset, text).toBeGreaterThanOrEqual(0);
        expect(offset, text).toBeLessThanOrEqual(text.length);
        if (v8 !== undefined) {
          expect(offset, text).toBe(v8);
          compared++;
        }
      }
    }
    expect(compared).toBeGreaterThan(1000);
  });
});
