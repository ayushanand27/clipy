import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { findExecutable } from "../src/proc.js";
import type { Platform } from "../src/types.js";
import { FAKE_FFMPEG } from "./fakeTools.js";

const PLATFORMS: Platform[] = ["linux", "darwin", "win32"];

describe("findExecutable", () => {
  // FAKE_FFMPEG is a native path on this machine: /tmp/... here, C:\...\Temp\...
  // on Windows. The capture tests pass it as CLIPY_FFMPEG while asking for
  // Linux or macOS rules, so it has to stay a path under every platform.
  it.each(PLATFORMS)("uses a path as it is under %s rules", (platform) => {
    expect(findExecutable(FAKE_FFMPEG, platform, { PATH: "" })).toBe(FAKE_FFMPEG);
  });

  it("still looks a bare name up on PATH", () => {
    expect(findExecutable("ffmpeg", "linux", { PATH: dirname(FAKE_FFMPEG) })).toBe(FAKE_FFMPEG);
  });

  // The same mistake, seen from a Linux or macOS machine: a name with a
  // backslash used to be searched for on PATH unless the platform was win32.
  // A decoy file whose name really contains a backslash shows the search.
  it.skipIf(process.platform === "win32")("never searches PATH for a name with a backslash", () => {
    const dir = mkdtempSync(join(tmpdir(), "clipy-capture-proc-"));
    const decoy = join(dir, "bin\\ffmpeg");
    writeFileSync(decoy, "#!/bin/sh\nexit 0\n");
    chmodSync(decoy, 0o755);
    expect(findExecutable("bin\\ffmpeg", "linux", { PATH: dir })).toBeNull();
  });
});
