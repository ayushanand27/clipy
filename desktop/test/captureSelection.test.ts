import { describe, expect, it } from "vitest";
import type { CaptureSourcesDto } from "../src/lib/bridge";
import {
  displayLayoutKey,
  fallbackSourceForTab,
  savedDisplayLayoutMatches,
  sourceMatchesTab,
} from "../src/lib/captureSelection";

const sources: CaptureSourcesDto = {
  displays: [
    { id: 2, name: "Side", x: 1920, y: 0, width: 2560, height: 1440 },
    { id: 1, name: "Main", x: 0, y: 0, width: 1920, height: 1080 },
  ],
  windows: [{ id: 7, app_name: "Editor", title: "notes.md", x: 10, y: 10, width: 800, height: 600 }],
};

describe("sourceMatchesTab", () => {
  it("matches only a source of the tab's own type", () => {
    expect(sourceMatchesTab({ type: "display", id: 1 }, "display")).toBe(true);
    expect(sourceMatchesTab({ type: "window", id: 7 }, "display")).toBe(false);
    expect(sourceMatchesTab(null, "window")).toBe(false);
  });
});

describe("fallbackSourceForTab", () => {
  it("picks the first listed display or window", () => {
    expect(fallbackSourceForTab("display", sources)).toEqual({ type: "display", id: 2 });
    expect(fallbackSourceForTab("window", sources)).toEqual({ type: "window", id: 7 });
  });

  it("never falls back for an area, which needs an explicit selection", () => {
    expect(fallbackSourceForTab("area", sources)).toBeNull();
  });

  it("does not turn a missing window into a whole display", () => {
    expect(fallbackSourceForTab("window", { ...sources, windows: [] })).toBeNull();
    expect(fallbackSourceForTab("display", { displays: [], windows: [] })).toBeNull();
  });
});

describe("displayLayoutKey", () => {
  it("lists displays by id with rounded position and size", () => {
    const shifted = [{ ...sources.displays[0], x: 1919.6, height: 1439.6 }, sources.displays[1]];
    expect(displayLayoutKey(shifted)).toBe("1@0,0,1920x1080|2@1920,0,2560x1440");
  });

  it("does not depend on the order the displays arrive in", () => {
    expect(displayLayoutKey(sources.displays)).toBe(displayLayoutKey([...sources.displays].reverse()));
  });

  it("does not reorder the caller's array", () => {
    const displays = [...sources.displays];
    displayLayoutKey(displays);
    expect(displays.map((d) => d.id)).toEqual([2, 1]);
  });
});

describe("savedDisplayLayoutMatches", () => {
  const key = displayLayoutKey(sources.displays);

  it("matches the same monitor setup", () => {
    expect(savedDisplayLayoutMatches(key, sources.displays)).toBe(true);
  });

  it("does not match after a display moves or is unplugged", () => {
    const moved = [{ ...sources.displays[0], x: -2560 }, sources.displays[1]];
    expect(savedDisplayLayoutMatches(key, moved)).toBe(false);
    expect(savedDisplayLayoutMatches(key, [sources.displays[1]])).toBe(false);
  });

  it("treats settings saved without a layout as matching", () => {
    expect(savedDisplayLayoutMatches(null, sources.displays)).toBe(true);
    expect(savedDisplayLayoutMatches(undefined, [])).toBe(true);
    expect(savedDisplayLayoutMatches("", sources.displays)).toBe(true);
  });
});
