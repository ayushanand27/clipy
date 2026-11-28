import { describe, expect, it } from "vitest";
import {
  FLARE_FADE_MS,
  FLARE_IDLE_MS,
  TRAIL_SPLIT_MS,
  flareOpacity,
  isTrailBreak,
  splitTrail,
  strokeFlarePath,
  trailSplitDistance,
  type TrailSample,
} from "../src/lib/flareTrail";

const at = (x: number, y: number, t: number, breakBefore?: boolean): TrailSample => ({ x, y, t, breakBefore });

describe("flareOpacity", () => {
  it("stays fully visible while idle, then fades to zero", () => {
    expect(flareOpacity(1000, 1000)).toBe(1);
    expect(flareOpacity(1000 + FLARE_IDLE_MS, 1000)).toBe(1);
    expect(flareOpacity(1000 + FLARE_IDLE_MS + FLARE_FADE_MS / 2, 1000)).toBeCloseTo(0.5);
    expect(flareOpacity(1000 + FLARE_IDLE_MS + FLARE_FADE_MS, 1000)).toBe(0);
    expect(flareOpacity(1000 + FLARE_IDLE_MS * 10, 1000)).toBe(0);
  });

  it("never goes above 1 when the clock reads earlier than the last stroke", () => {
    expect(flareOpacity(0, 5000)).toBe(1);
  });
});

describe("trailSplitDistance", () => {
  it("is half the longer viewport edge", () => {
    expect(trailSplitDistance(2560, 1440)).toBe(1280);
    expect(trailSplitDistance(800, 1200)).toBe(600);
  });
});

describe("isTrailBreak", () => {
  const split = trailSplitDistance(2560, 1440);

  it("keeps a fast flick in one stroke", () => {
    expect(isTrailBreak(at(0, 0, 0), at(250, 0, 16), split)).toBe(false);
  });

  it("breaks on a pause longer than the split time", () => {
    expect(isTrailBreak(at(0, 0, 0), at(1, 1, TRAIL_SPLIT_MS), split)).toBe(false);
    expect(isTrailBreak(at(0, 0, 0), at(1, 1, TRAIL_SPLIT_MS + 1), split)).toBe(true);
  });

  it("breaks on a jump too long to be one motion", () => {
    expect(isTrailBreak(at(0, 0, 0), at(split, 0, 16), split)).toBe(false);
    expect(isTrailBreak(at(0, 0, 0), at(split + 1, 0, 16), split)).toBe(true);
  });

  it("breaks when the flare was turned off and on again", () => {
    expect(isTrailBreak(at(0, 0, 0), at(1, 0, 16, true), split)).toBe(true);
  });
});

describe("splitTrail", () => {
  it("returns no strokes for no points", () => {
    expect(splitTrail([], 100)).toEqual([]);
  });

  it("keeps a single click as a one-point stroke", () => {
    const click = at(5, 5, 0);
    expect(splitTrail([click], 100)).toEqual([[click]]);
  });

  it("splits at each break and keeps every point, in order", () => {
    const points = [
      at(0, 0, 0),
      at(10, 0, 16),
      at(20, 0, 32),
      at(25, 0, 400), // pause
      at(30, 0, 416),
      at(900, 0, 432), // jump
      at(905, 0, 448, true), // off then on
    ];
    const strokes = splitTrail(points, 100);
    expect(strokes.map((stroke) => stroke.length)).toEqual([3, 2, 1, 1]);
    expect(strokes.flat()).toEqual(points);
  });
});

describe("strokeFlarePath", () => {
  /** Records the calls a one-point stroke makes; it never needs Path2D. */
  function fakeContext() {
    const calls: string[] = [];
    const ctx = {
      strokeStyle: "",
      fillStyle: "",
      lineWidth: 0,
      beginPath: () => calls.push("beginPath"),
      arc: (x: number, y: number, r: number) => calls.push(`arc ${x} ${y} ${r}`),
      fill: () => calls.push("fill"),
    };
    return { ctx: ctx as unknown as CanvasRenderingContext2D, calls, raw: ctx };
  }

  it("draws nothing for an empty stroke", () => {
    const { ctx, calls } = fakeContext();
    strokeFlarePath(ctx, []);
    expect(calls).toEqual([]);
  });

  it("draws a dot as wide as the pen for a single point", () => {
    const { ctx, calls, raw } = fakeContext();
    strokeFlarePath(ctx, [{ x: 40, y: 50, color: "#00ff00", width: 10 }]);
    expect(calls).toEqual(["beginPath", "arc 40 50 5", "fill"]);
    expect(raw.fillStyle).toBe("#00ff00");
    expect(raw.lineWidth).toBe(10);
  });

  it("uses the default colour and width when the point has none", () => {
    const { ctx, calls, raw } = fakeContext();
    strokeFlarePath(ctx, [{ x: 1, y: 2 }]);
    expect(calls).toEqual(["beginPath", "arc 1 2 3", "fill"]);
    expect(raw.strokeStyle).toBe("#ff4d29");
    expect(raw.lineWidth).toBe(6);
  });
});
