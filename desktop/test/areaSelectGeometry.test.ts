import { describe, expect, it } from "vitest";
import {
  MIN_SELECTION_PX,
  RESIZE_HANDLES,
  clampPoint,
  displayContaining,
  handleCursor,
  isUsableSelection,
  moveRect,
  rectFromPoints,
  resizeRect,
  roundRect,
  type Rect,
  type ResizeHandle,
} from "../src/lib/areaSelectGeometry";

const bounds = { width: 1920, height: 1080 };

/** Small seeded PRNG (mulberry32) so the property checks repeat exactly. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function inside(rect: Rect, area = bounds): boolean {
  return rect.x >= 0 && rect.y >= 0 && rect.x + rect.width <= area.width && rect.y + rect.height <= area.height;
}

describe("clampPoint", () => {
  it("keeps a point inside the display", () => {
    expect(clampPoint({ x: -5, y: 2000 }, bounds)).toEqual({ x: 0, y: 1080 });
    expect(clampPoint({ x: 3000, y: -1 }, bounds)).toEqual({ x: 1920, y: 0 });
    expect(clampPoint({ x: 10, y: 20 }, bounds)).toEqual({ x: 10, y: 20 });
  });
});

describe("rectFromPoints", () => {
  it("gives the same box whichever corner the drag started from", () => {
    const box = { x: 10, y: 20, width: 90, height: 60 };
    expect(rectFromPoints({ x: 10, y: 20 }, { x: 100, y: 80 })).toEqual(box);
    expect(rectFromPoints({ x: 100, y: 80 }, { x: 10, y: 20 })).toEqual(box);
    expect(rectFromPoints({ x: 100, y: 20 }, { x: 10, y: 80 })).toEqual(box);
  });
});

describe("isUsableSelection", () => {
  it("treats anything under the minimum on either side as a stray click", () => {
    expect(isUsableSelection({ x: 0, y: 0, width: MIN_SELECTION_PX, height: MIN_SELECTION_PX })).toBe(true);
    expect(isUsableSelection({ x: 0, y: 0, width: MIN_SELECTION_PX - 1, height: 500 })).toBe(false);
    expect(isUsableSelection({ x: 0, y: 0, width: 500, height: MIN_SELECTION_PX - 1 })).toBe(false);
    expect(isUsableSelection({ x: 0, y: 0, width: 20, height: 20 }, 30)).toBe(false);
  });
});

describe("moveRect", () => {
  it("slides the box and stops at the display edges", () => {
    const start = { x: 100, y: 100, width: 200, height: 100 };
    expect(moveRect(start, { x: 50, y: -20 }, bounds)).toEqual({ x: 150, y: 80, width: 200, height: 100 });
    expect(moveRect(start, { x: -500, y: -500 }, bounds)).toEqual({ x: 0, y: 0, width: 200, height: 100 });
    expect(moveRect(start, { x: 5000, y: 5000 }, bounds)).toEqual({ x: 1720, y: 980, width: 200, height: 100 });
  });

  it("never changes the size and never leaves the display (seeded)", () => {
    const rnd = prng(30);
    for (let i = 0; i < 500; i += 1) {
      const width = 1 + Math.floor(rnd() * bounds.width);
      const height = 1 + Math.floor(rnd() * bounds.height);
      const start = {
        x: Math.floor(rnd() * (bounds.width - width + 1)),
        y: Math.floor(rnd() * (bounds.height - height + 1)),
        width,
        height,
      };
      const delta = { x: (rnd() - 0.5) * 4000, y: (rnd() - 0.5) * 4000 };
      const moved = moveRect(start, delta, bounds);
      expect(moved.width).toBe(width);
      expect(moved.height).toBe(height);
      expect(inside(moved)).toBe(true);
    }
  });
});

describe("resizeRect", () => {
  const start = { x: 100, y: 100, width: 200, height: 100 };

  it("moves only the edges the grip names", () => {
    expect(resizeRect(start, "e", { x: 30, y: 999 }, bounds)).toEqual({ x: 100, y: 100, width: 230, height: 100 });
    expect(resizeRect(start, "n", { x: 999, y: -40 }, bounds)).toEqual({ x: 100, y: 60, width: 200, height: 140 });
    expect(resizeRect(start, "sw", { x: -20, y: 10 }, bounds)).toEqual({ x: 80, y: 100, width: 220, height: 110 });
  });

  it("stops at the minimum instead of inverting the box", () => {
    expect(resizeRect(start, "w", { x: 1000, y: 0 }, bounds)).toEqual({
      x: 300 - MIN_SELECTION_PX,
      y: 100,
      width: MIN_SELECTION_PX,
      height: 100,
    });
    expect(resizeRect(start, "s", { x: 0, y: -1000 }, bounds, 20)).toEqual({ x: 100, y: 100, width: 200, height: 20 });
  });

  it("stops at the display edges", () => {
    expect(resizeRect(start, "nw", { x: -1000, y: -1000 }, bounds)).toEqual({ x: 0, y: 0, width: 300, height: 200 });
    expect(resizeRect(start, "se", { x: 5000, y: 5000 }, bounds)).toEqual({ x: 100, y: 100, width: 1820, height: 980 });
  });

  it("keeps the opposite edge put, the minimum size and the display bounds (seeded)", () => {
    const rnd = prng(88);
    for (let i = 0; i < 1000; i += 1) {
      const width = MIN_SELECTION_PX + Math.floor(rnd() * (bounds.width - MIN_SELECTION_PX));
      const height = MIN_SELECTION_PX + Math.floor(rnd() * (bounds.height - MIN_SELECTION_PX));
      const before = {
        x: Math.floor(rnd() * (bounds.width - width + 1)),
        y: Math.floor(rnd() * (bounds.height - height + 1)),
        width,
        height,
      };
      const handle = RESIZE_HANDLES[Math.floor(rnd() * RESIZE_HANDLES.length)] as ResizeHandle;
      const delta = { x: (rnd() - 0.5) * 4000, y: (rnd() - 0.5) * 4000 };
      const after = resizeRect(before, handle, delta, bounds);

      expect(after.width).toBeGreaterThanOrEqual(MIN_SELECTION_PX);
      expect(after.height).toBeGreaterThanOrEqual(MIN_SELECTION_PX);
      expect(inside(after)).toBe(true);
      if (!handle.includes("w")) expect(after.x).toBe(before.x);
      if (!handle.includes("e")) expect(after.x + after.width).toBe(before.x + before.width);
      if (!handle.includes("n")) expect(after.y).toBe(before.y);
      if (!handle.includes("s")) expect(after.y + after.height).toBe(before.y + before.height);
    }
  });
});

describe("roundRect", () => {
  it("rounds every field to whole pixels", () => {
    expect(roundRect({ x: 1.4, y: 1.5, width: 99.5, height: 10.49 })).toEqual({ x: 1, y: 2, width: 100, height: 10 });
  });
});

describe("handleCursor", () => {
  it("gives each grip the resize cursor for its direction", () => {
    const cursors = Object.fromEntries(RESIZE_HANDLES.map((handle) => [handle, handleCursor(handle)]));
    expect(cursors).toEqual({
      n: "ns-resize",
      s: "ns-resize",
      e: "ew-resize",
      w: "ew-resize",
      ne: "nesw-resize",
      sw: "nesw-resize",
      nw: "nwse-resize",
      se: "nwse-resize",
    });
  });
});

describe("displayContaining", () => {
  const displays = [
    { id: 1, x: 0, y: 0, width: 1920, height: 1080 },
    { id: 2, x: 1920, y: 0, width: 2560, height: 1440 },
    { id: 3, x: -1280, y: 200, width: 1280, height: 720 },
  ];

  it("finds the display under a global point", () => {
    expect(displayContaining(displays, { x: 10, y: 10 })?.id).toBe(1);
    expect(displayContaining(displays, { x: 2000, y: 1300 })?.id).toBe(2);
    expect(displayContaining(displays, { x: -1, y: 300 })?.id).toBe(3);
  });

  it("puts a point on a shared edge on the display that starts there", () => {
    expect(displayContaining(displays, { x: 1920, y: 0 })?.id).toBe(2);
    expect(displayContaining(displays, { x: 0, y: 300 })?.id).toBe(1);
  });

  it("returns null for no point or a point off every display", () => {
    expect(displayContaining(displays, null)).toBeNull();
    expect(displayContaining(displays, { x: 100, y: 1200 })).toBeNull();
    expect(displayContaining([], { x: 0, y: 0 })).toBeNull();
  });
});
