import { describe, expect, it } from "vitest";
import { validateDisplaySize } from "../src/virtualDisplay.js";

// validateDisplaySize is pure: these tests start no Xvfb and run on every OS.
describe("validateDisplaySize", () => {
  const message = /^virtual display size must be between 320x240 and 7680x4320 \(got .+\)$/;

  it("accepts the smallest and the largest size", () => {
    expect(validateDisplaySize(320, 240)).toEqual({ width: 320, height: 240 });
    expect(validateDisplaySize(7680, 4320)).toEqual({ width: 7680, height: 4320 });
  });

  it("rejects a size just outside either end", () => {
    expect(() => validateDisplaySize(319, 240)).toThrow(message);
    expect(() => validateDisplaySize(320, 239)).toThrow(message);
    expect(() => validateDisplaySize(7681, 4320)).toThrow(message);
    expect(() => validateDisplaySize(7680, 4321)).toThrow(message);
  });

  it("rejects NaN and Infinity in either dimension", () => {
    for (const bad of [NaN, Infinity, -Infinity]) {
      expect(() => validateDisplaySize(bad, 720)).toThrow(message);
      expect(() => validateDisplaySize(1280, bad)).toThrow(message);
    }
  });

  it("names the size it got in the message", () => {
    expect(() => validateDisplaySize(319, 240)).toThrow("(got 319x240)");
    expect(() => validateDisplaySize(NaN, Infinity)).toThrow("(got NaNxInfinity)");
  });

  it("rounds an odd size down to even numbers", () => {
    expect(validateDisplaySize(1001, 601)).toEqual({ width: 1000, height: 600 });
    expect(validateDisplaySize(321, 241)).toEqual({ width: 320, height: 240 });
  });
});
