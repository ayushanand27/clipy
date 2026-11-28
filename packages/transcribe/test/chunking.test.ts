import { describe, expect, it } from "vitest";
import {
  clampSegments,
  groupTokensIntoSegments,
  groupWordsIntoSegments,
  mergePieces,
  parseSilencedetectOutput,
  planChunks,
  speechSecIn,
  tokensInCore,
  trimToSpeech,
  wordJoinerFor,
  type ChunkPlan,
  type SilenceSpan,
} from "../src/chunking.js";
import { LOCAL_CHUNKING } from "../src/local.js";

/** Every piece fits the limit, cores tile [0, total) without gaps or overlap. */
function assertTiles(plan: ChunkPlan[], total: number, maxSec: number) {
  expect(plan.length).toBeGreaterThan(0);
  for (const p of plan) {
    expect(p.extractDurSec).toBeLessThanOrEqual(maxSec + 1e-9);
    expect(p.extractStartSec).toBeGreaterThanOrEqual(0);
    expect(p.extractStartSec + p.extractDurSec).toBeLessThanOrEqual(total + 1e-9);
  }
  expect(plan[0].keepStartSec).toBe(-Infinity);
  expect(plan[plan.length - 1].keepEndSec).toBe(Infinity);
  for (let i = 0; i + 1 < plan.length; i++) {
    expect(plan[i].keepEndSec).toBe(plan[i + 1].keepStartSec);
    // The core sits inside the extracted audio.
    expect(plan[i + 1].keepStartSec).toBeGreaterThanOrEqual(plan[i + 1].extractStartSec);
    expect(plan[i].keepEndSec).toBeLessThanOrEqual(plan[i].extractStartSec + plan[i].extractDurSec + 1e-9);
  }
}

describe("parseSilencedetectOutput", () => {
  it("reads spans and closes one left open at the end", () => {
    const out = [
      "[silencedetect @ 0x1] silence_start: 1.5",
      "[silencedetect @ 0x1] silence_end: 2.75 | silence_duration: 1.25",
      "[silencedetect @ 0x1] silence_start: -0.01",
      "[silencedetect @ 0x1] silence_end: 0.4 | silence_duration: 0.41",
      "[silencedetect @ 0x1] silence_start: 9",
    ].join("\n");
    expect(parseSilencedetectOutput(out, 10)).toEqual([
      { startSec: 1.5, endSec: 2.75 },
      { startSec: 0, endSec: 0.4 },
      { startSec: 9, endSec: 10 },
    ]);
    expect(parseSilencedetectOutput(out)).toHaveLength(2);
  });

  it("reads times ffmpeg prints in exponent notation", () => {
    // ffmpeg prints these with %g, so a value under 0.0001 has an exponent.
    const [span] = parseSilencedetectOutput("silence_start: 1.5e-05\nsilence_end: 2.5 | silence_duration: 2.49998");
    expect(span.startSec).toBeCloseTo(1.5e-5, 10);
    expect(span.endSec).toBe(2.5);
  });

  it("reads a negative start in exponent notation as 0", () => {
    expect(parseSilencedetectOutput("silence_start: -6.25e-05\nsilence_end: 1 | silence_duration: 1.0000625")).toEqual([
      { startSec: 0, endSec: 1 },
    ]);
  });

  it("reads an end and a duration in exponent notation", () => {
    // An end line with no start: the start is the end minus the duration.
    const [span] = parseSilencedetectOutput("silence_end: 1.2e+03 | silence_duration: 2E+02");
    expect(span).toEqual({ startSec: 1000, endSec: 1200 });
    const [small] = parseSilencedetectOutput("silence_end: 8e-05 | silence_duration: 6.25e-05");
    expect(small.startSec).toBeCloseTo(1.75e-5, 10);
    expect(small.endSec).toBeCloseTo(8e-5, 10);
  });

  it("reads Windows line endings (CRLF), as ffmpeg on Windows writes them", () => {
    const lines = [
      "[silencedetect @ 0x1] silence_start: 1.5",
      "[silencedetect @ 0x1] silence_end: 2.75 | silence_duration: 1.25",
      "[silencedetect @ 0x1] silence_start: 4",
      "[silencedetect @ 0x1] silence_end: 5.5 | silence_duration: 1.5",
      "[silencedetect @ 0x1] silence_start: 9",
    ];
    const lf = parseSilencedetectOutput(lines.join("\n"), 10);
    const crlf = parseSilencedetectOutput(lines.join("\r\n") + "\r\n", 10);
    expect(crlf).toEqual([
      { startSec: 1.5, endSec: 2.75 },
      { startSec: 4, endSec: 5.5 },
      { startSec: 9, endSec: 10 },
    ]);
    expect(crlf).toEqual(lf);
  });

  it("clamps a negative silence_start to 0", () => {
    expect(parseSilencedetectOutput("silence_start: -0.25\r\nsilence_end: 1.5 | silence_duration: 1.75")).toEqual([{ startSec: 0, endSec: 1.5 }]);
    // A silence left open from a negative start is closed at the end, from 0.
    expect(parseSilencedetectOutput("silence_start: -0.25", 3)).toEqual([{ startSec: 0, endSec: 3 }]);
  });

  it("takes the start of an end line with no start as end minus duration", () => {
    expect(parseSilencedetectOutput("silence_end: 4.5 | silence_duration: 1.25")).toEqual([{ startSec: 3.25, endSec: 4.5 }]);
    // Clamped at 0 when the duration reaches back past the start of the file.
    expect(parseSilencedetectOutput("silence_end: 0.5 | silence_duration: 0.75")).toEqual([{ startSec: 0, endSec: 0.5 }]);
    // An end line only uses the start that comes right before it.
    expect(
      parseSilencedetectOutput(
        ["silence_start: 1", "silence_end: 2 | silence_duration: 1", "silence_end: 6 | silence_duration: 0.5"].join("\r\n"),
      ),
    ).toEqual([
      { startSec: 1, endSec: 2 },
      { startSec: 5.5, endSec: 6 },
    ]);
  });

  it("drops a zero-length span", () => {
    expect(parseSilencedetectOutput("silence_start: 2\r\nsilence_end: 2 | silence_duration: 0")).toEqual([]);
    expect(parseSilencedetectOutput("silence_end: 3 | silence_duration: 0")).toEqual([]);
    // A silence left open exactly at the end of the file is not closed.
    expect(parseSilencedetectOutput("silence_start: 10", 10)).toEqual([]);
    // The spans around a zero-length one are kept.
    expect(
      parseSilencedetectOutput(
        [
          "silence_start: 1",
          "silence_end: 2 | silence_duration: 1",
          "silence_start: 3",
          "silence_end: 3 | silence_duration: 0",
          "silence_start: 4",
          "silence_end: 5 | silence_duration: 1",
        ].join("\r\n"),
      ),
    ).toEqual([
      { startSec: 1, endSec: 2 },
      { startSec: 4, endSec: 5 },
    ]);
  });
});

describe("planChunks", () => {
  const parakeet = LOCAL_CHUNKING["english-fast"];

  it("keeps a recording that fits as one piece", () => {
    const plan = planChunks([], 170, parakeet);
    expect(plan).toEqual([{ index: 0, extractStartSec: 0, extractDurSec: 170, keepStartSec: -Infinity, keepEndSec: Infinity, hardCut: false }]);
    expect(planChunks([], 0, parakeet)).toEqual([]);
  });

  it("cuts inside the silence nearest the target", () => {
    const silences: SilenceSpan[] = [
      { startSec: 60, endSec: 61 },
      { startSec: 127, endSec: 129 }, // mid 128, nearest 130
      { startSec: 150, endSec: 151 },
      { startSec: 259, endSec: 261 }, // mid 260
    ];
    const plan = planChunks(silences, 400, parakeet);
    assertTiles(plan, 400, parakeet.maxSec);
    expect(plan[0].keepEndSec).toBe(128);
    expect(plan[1].keepEndSec).toBe(260);
    expect(plan.every((p) => !p.hardCut)).toBe(true);
    // Overlap on both sides of a cut.
    expect(plan[1].extractStartSec).toBe(125.5);
    expect(plan[1].extractDurSec).toBeCloseTo(260 + 2.5 - 125.5);
  });

  it("cuts mid-audio when there is no silence, and still never exceeds the limit", () => {
    const plan = planChunks([], 3600, parakeet);
    assertTiles(plan, 3600, parakeet.maxSec);
    expect(plan.every((p) => p.hardCut)).toBe(true);
    expect(plan.length).toBe(Math.ceil(3600 / 130));
  });

  it("ignores a silence outside the reachable window", () => {
    // Only silence at 179.5 s: beyond the first piece's core limit (177.5 s).
    const plan = planChunks([{ startSec: 179, endSec: 180 }], 300, parakeet);
    assertTiles(plan, 300, parakeet.maxSec);
    expect(plan[0].hardCut).toBe(true);
    expect(plan[0].keepEndSec).toBe(130);
  });

  it("keeps Whisper pieces under 30 s with no overlap", () => {
    const opts = LOCAL_CHUNKING.multilingual;
    const silences: SilenceSpan[] = [];
    for (let t = 7; t < 600; t += 9) silences.push({ startSec: t, endSec: t + 0.6 });
    const plan = planChunks(silences, 600, opts);
    assertTiles(plan, 600, opts.maxSec);
    for (const p of plan) {
      expect(p.extractDurSec).toBeLessThan(30);
      if (p.index > 0) expect(p.extractStartSec).toBe(p.keepStartSec);
    }
  });

  it("holds the limit across many random silence layouts", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    for (let run = 0; run < 200; run++) {
      const total = 30 + rnd() * 4000;
      const silences: SilenceSpan[] = [];
      for (let t = rnd() * 50; t < total; t += 5 + rnd() * 300) silences.push({ startSec: t, endSec: t + 0.4 + rnd() * 3 });
      for (const opts of Object.values(LOCAL_CHUNKING)) assertTiles(planChunks(silences, total, opts), total, opts.maxSec);
    }
  });
});

describe("speechSecIn and trimToSpeech", () => {
  const silences = [
    { startSec: 0, endSec: 2 },
    { startSec: 5, endSec: 6 },
    { startSec: 9, endSec: 12 },
  ];
  it("measures speech between silences", () => {
    expect(speechSecIn(silences, 0, 10)).toBe(6);
    expect(speechSecIn(silences, 9.5, 11)).toBe(0);
  });
  it("trims silence off both edges", () => {
    expect(trimToSpeech(silences, 1, 10)).toEqual({ startSec: 2, endSec: 9 });
    expect(trimToSpeech(silences, 3, 4)).toEqual({ startSec: 3, endSec: 4 });
  });
});

describe("mergePieces", () => {
  it("offsets each piece, keeps each overlapped segment once, and never overlaps", () => {
    const plan = planChunks([{ startSec: 129, endSec: 131 }], 250, LOCAL_CHUNKING["english-fast"]);
    expect(plan).toHaveLength(2);
    const [a, b] = plan;
    expect(a.keepEndSec).toBe(130);
    const merged = mergePieces([
      {
        plan: a,
        segments: [
          { start: 0.5, end: 3, text: "hello there" },
          { start: 127, end: 129.5, text: "end of first" },
          { start: 131, end: 132, text: "dup seen by first" }, // centre 131.5, belongs to b
        ],
      },
      {
        plan: b, // extract starts at 127.5
        segments: [
          { start: 0, end: 1.5, text: "end of first" }, // 127.5..129, centre in a's core: dropped
          { start: 3.5, end: 4.5, text: "dup seen by first" }, // 131..132
          { start: 10, end: 12, text: "later" },
        ],
      },
    ]);
    expect(merged).toEqual([
      { startMs: 500, endMs: 3000, text: "hello there" },
      { startMs: 127000, endMs: 129500, text: "end of first" },
      { startMs: 131000, endMs: 132000, text: "dup seen by first" },
      { startMs: 137500, endMs: 139500, text: "later" },
    ]);
  });

  it("nudges overlapping segments apart", () => {
    const plan = planChunks([], 10, LOCAL_CHUNKING["english-fast"]);
    const merged = mergePieces([{ plan: plan[0], segments: [{ start: 1, end: 3, text: "a" }, { start: 2.5, end: 4, text: "b" }] }]);
    expect(merged[1]).toEqual({ startMs: 3000, endMs: 4000, text: "b" });
  });

  it("stays sorted, never overlaps and stays inside the recording across many random layouts", () => {
    // mulberry32: a small seeded PRNG, so a failing seed can be replayed.
    const mulberry32 = (seed: number) => {
      let a = seed >>> 0;
      return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
      };
    };
    for (let seed = 1; seed <= 300; seed++) {
      const rnd = mulberry32(seed);
      const total = 1 + rnd() * 3000;
      const silences: SilenceSpan[] = [];
      for (let t = rnd() * 50; t < total; t += 3 + rnd() * 200) silences.push({ startSec: t, endSec: t + 0.2 + rnd() * 3 });
      for (const opts of Object.values(LOCAL_CHUNKING)) {
        const plan = planChunks(silences, total, opts);
        // Made-up segments over each piece's whole audio, overlap included:
        // some overlap each other, a few run backwards or have no text.
        const pieces = plan.map((p) => {
          const segments = [];
          for (let k = Math.floor(rnd() * 12); k > 0; k--) {
            const start = rnd() * p.extractDurSec;
            const end = rnd() < 0.1 ? start - rnd() : Math.min(p.extractDurSec, start + rnd() * 6);
            segments.push({ start, end, text: rnd() < 0.05 ? "  " : `w${k}` });
          }
          return { plan: p, segments };
        });
        const merged = mergePieces(pieces);
        // One expect per layout keeps hundreds of seeds fast; the message names the seed and segment.
        const totalMs = Math.round(total * 1000);
        const bad = merged.findIndex(
          (s, i) =>
            s.startMs < 0 ||
            s.endMs < s.startMs ||
            s.endMs > totalMs ||
            (i > 0 && (s.startMs < merged[i - 1].startMs || s.startMs < merged[i - 1].endMs)),
        );
        expect(bad, `seed ${seed}, ${plan.length} pieces, segment ${bad}: ${JSON.stringify(merged.slice(Math.max(0, bad - 1), bad + 1))}`).toBe(-1);
      }
    }
  });
});

describe("clampSegments", () => {
  it("leaves segments inside the audio as they are", () => {
    const segs = [
      { start: 0, end: 1.5, text: "a" },
      { start: 2, end: 4, text: "b" },
    ];
    expect(clampSegments(segs, 4)).toEqual(segs);
  });

  it("moves a start below 0 up to 0 and an end past the audio back to its end", () => {
    expect(
      clampSegments(
        [
          { start: -0.2, end: 1, text: "early" },
          { start: 0.5, end: 30, text: "late" },
        ],
        4,
      ),
    ).toEqual([
      { start: 0, end: 1, text: "early" },
      { start: 0.5, end: 4, text: "late" },
    ]);
  });

  it("drops segments that lie wholly outside the audio", () => {
    expect(
      clampSegments(
        [
          { start: -2, end: -0.5, text: "before" },
          { start: -1, end: 0, text: "ends at 0" },
          { start: 4, end: 5, text: "starts at the end" },
          { start: 9, end: 12, text: "after" },
          { start: 1, end: 2, text: "kept" },
        ],
        4,
      ),
    ).toEqual([{ start: 1, end: 2, text: "kept" }]);
  });

  it("keeps a zero-length segment inside the audio", () => {
    expect(clampSegments([{ start: 2, end: 2, text: "tick" }], 4)).toEqual([{ start: 2, end: 2, text: "tick" }]);
  });

  it("treats an end before the start as a zero-length segment at the start", () => {
    expect(clampSegments([{ start: 3, end: 1, text: "backwards" }], 4)).toEqual([{ start: 3, end: 3, text: "backwards" }]);
  });

  it("drops segments with times that are not finite numbers", () => {
    expect(
      clampSegments(
        [
          { start: Number.NaN, end: 1, text: "nan" },
          { start: 0, end: Number.POSITIVE_INFINITY, text: "inf" },
          { start: 0, end: 1, text: "ok" },
        ],
        4,
      ),
    ).toEqual([{ start: 0, end: 1, text: "ok" }]);
  });
});

describe("grouping", () => {
  it("groups tokens at pauses", () => {
    const segs = groupTokensIntoSegments([" Hello", " world", ".", " Next", " one"], [0.1, 0.4, 0.6, 2.0, 2.3]);
    expect(segs.map((s) => s.text)).toEqual(["Hello world.", "Next one"]);
    expect(segs[0].start).toBe(0.1);
    expect(segs[1].start).toBe(2.0);
    expect(segs[0].end).toBeLessThanOrEqual(segs[1].start);
  });

  it("keeps a full stop emitted after the pause with its sentence", () => {
    const segs = groupTokensIntoSegments([" Done", ".", " Next"], [1.0, 2.5, 2.6]);
    expect(segs.map((s) => s.text)).toEqual(["Done.", "Next"]);
    expect(segs[0].end).toBeCloseTo(1.4);
  });

  it("only splits a long run where a word starts", () => {
    const tokens = [" a"];
    const ts = [0];
    for (let i = 1; i <= 40; i++) {
      tokens.push(i === 37 ? "x" : " w");
      ts.push(i * 0.5);
    }
    const segs = groupTokensIntoSegments(tokens, ts);
    // At 18.5 s the token "x" continues a word, so the split waits for " w" at 19 s.
    expect(segs.map((s) => s.text)).toEqual([`a${" w".repeat(36)}x`, "w w w"]);
  });

  it("assigns each token to the piece whose core holds it", () => {
    const [a, b] = planChunks([{ startSec: 129, endSec: 131 }], 250, LOCAL_CHUNKING["english-fast"]);
    // A sentence running across the cut at 130 s, seen by both pieces.
    const fromA = tokensInCore(a, [" one", " two", " three"], [128, 129.5, 131]);
    const fromB = tokensInCore(b, [" one", " two", " three"], [128 - 127.5, 129.5 - 127.5, 131 - 127.5]);
    expect(fromA).toEqual([{ token: " one", t: 128 }, { token: " two", t: 129.5 }]);
    expect(fromB).toEqual([{ token: " three", t: 131 }]);
  });

  it("groups words at sentence ends and pauses", () => {
    const words = [
      { start: 0, end: 0.5, text: "This" },
      { start: 0.5, end: 1, text: "is" },
      { start: 1, end: 3.2, text: "first." },
      { start: 3.3, end: 3.6, text: "Then" },
      { start: 3.6, end: 4, text: "more" },
      { start: 6, end: 6.5, text: "after" },
      { start: 6.5, end: 7, text: "pause" },
    ];
    expect(groupWordsIntoSegments(words)).toEqual([
      { start: 0, end: 3.2, text: "This is first." },
      { start: 3.3, end: 4, text: "Then more" },
      { start: 6, end: 7, text: "after pause" },
    ]);
  });

  describe("sentence ends", () => {
    /** Two words, the first ending at 3.2 s, so a sentence end there breaks. */
    const twoWords = (first: string) =>
      groupWordsIntoSegments([
        { start: 0, end: 3.2, text: first },
        { start: 3.3, end: 3.6, text: "next" },
      ]).map((s) => s.text);

    it("still breaks after a plain full stop", () => {
      expect(twoWords("done.")).toEqual(["done.", "next"]);
    });

    it("breaks after an ellipsis", () => {
      expect(twoWords("wait…")).toEqual(["wait…", "next"]);
    });

    it("breaks after a full stop inside a curly quote", () => {
      expect(twoWords("done.”")).toEqual(["done.”", "next"]);
      expect(twoWords("done.’")).toEqual(["done.’", "next"]);
    });

    it("breaks after CJK closing brackets", () => {
      expect(twoWords("「終わり。」")).toEqual(["「終わり。」", "next"]);
      expect(twoWords("『終わり！』")).toEqual(["『終わり！』", "next"]);
      expect(twoWords("（終わり？）")).toEqual(["（終わり？）", "next"]);
    });

    it("does not break on a closing quote with no sentence end before it", () => {
      expect(twoWords("done”")).toEqual(["done” next"]);
    });
  });
});

describe("wordJoinerFor", () => {
  it("joins with nothing for languages written without spaces, in each provider's code style", () => {
    for (const code of ["ja", "jpn", "zh", "zh-CN", "zh_tw", "cmn", "zho", "yue", "th", "tha", "lo", "lao", "my", "mya", "km", "khm", "JA"]) {
      expect(wordJoinerFor(code), code).toBe("");
    }
  });

  it("joins with a space otherwise, and when the language is unknown", () => {
    for (const code of ["en", "en_us", "eng", "de", "ko", "kor", "vi", "", undefined, null]) {
      expect(wordJoinerFor(code), String(code)).toBe(" ");
    }
  });

  it("groups Japanese words into a sentence with no spaces", () => {
    const words = [
      { start: 0, end: 0.4, text: "今日" },
      { start: 0.4, end: 0.6, text: "は" },
      { start: 0.6, end: 1.2, text: "いい" },
      { start: 1.2, end: 1.8, text: "天気" },
      { start: 1.8, end: 3.5, text: "です。" },
      { start: 3.6, end: 4, text: "散歩" },
      { start: 4, end: 4.3, text: "に" },
      { start: 4.3, end: 5, text: "行こう" },
    ];
    expect(groupWordsIntoSegments(words, wordJoinerFor("ja"))).toEqual([
      { start: 0, end: 3.5, text: "今日はいい天気です。" },
      { start: 3.6, end: 5, text: "散歩に行こう" },
    ]);
  });
});
