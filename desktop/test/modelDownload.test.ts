import { describe, expect, it } from "vitest";
import {
  downloadCanCancel,
  downloadRunning,
  progressAfterEvent,
  progressAfterRejection,
} from "../src/edition-local/modelDownload";
import type { LocalModelProgressDto, LocalModelStatusDto } from "../src/edition-local/settings-api";

const CANCELLED = "The download was cancelled.";

function status(change: Partial<LocalModelStatusDto> = {}): LocalModelStatusDto {
  return {
    id: "english-fast",
    label: "English, fast",
    sizeBytes: 104_337_827,
    installed: false,
    downloading: false,
    ...change,
  };
}

function progress(change: Partial<LocalModelProgressDto> = {}): LocalModelProgressDto {
  return {
    model: "english-fast",
    stage: "downloading",
    receivedBytes: 31_000_000,
    totalBytes: 104_337_827,
    error: null,
    ...change,
  };
}

describe("downloadRunning", () => {
  it("is true while bytes arrive or the download is checked", () => {
    expect(downloadRunning(status(), progress())).toBe(true);
    expect(downloadRunning(status(), progress({ stage: "verifying" }))).toBe(true);
    // Started in another window, no event seen yet.
    expect(downloadRunning(status({ downloading: true }), null)).toBe(true);
  });

  it("is false when idle, failed or done", () => {
    expect(downloadRunning(status(), null)).toBe(false);
    expect(downloadRunning(status(), progress({ stage: "failed", error: "Network" }))).toBe(false);
    expect(downloadRunning(status(), progress({ stage: "installed" }))).toBe(false);
  });
});

describe("downloadCanCancel", () => {
  it("offers Cancel while bytes arrive", () => {
    expect(downloadCanCancel(status(), progress())).toBe(true);
    expect(downloadCanCancel(status({ downloading: true }), null)).toBe(true);
  });

  it("does not offer it while the download is checked", () => {
    expect(downloadCanCancel(status(), progress({ stage: "verifying" }))).toBe(false);
    expect(downloadCanCancel(status({ downloading: true }), progress({ stage: "verifying" }))).toBe(false);
  });

  it("does not offer it when nothing runs", () => {
    expect(downloadCanCancel(status(), null)).toBe(false);
    expect(downloadCanCancel(status(), progress({ stage: "failed", error: "Network" }))).toBe(false);
  });
});

describe("progressAfterEvent", () => {
  it("clears the row when the cancelled model's download fails", () => {
    expect(progressAfterEvent(progress({ stage: "failed", error: CANCELLED }), "english-fast")).toBeNull();
  });

  it("keeps a failure when nothing was cancelled, or another model was", () => {
    const failed = progress({ stage: "failed", error: "The server closed the connection." });
    expect(progressAfterEvent(failed, null)).toEqual(failed);
    expect(progressAfterEvent(failed, "multilingual")).toEqual(failed);
  });

  it("passes progress through while a cancel waits to take effect", () => {
    const running = progress();
    expect(progressAfterEvent(running, "english-fast")).toEqual(running);
    const installed = progress({ stage: "installed", receivedBytes: 104_337_827 });
    expect(progressAfterEvent(installed, "english-fast")).toEqual(installed);
  });
});

describe("progressAfterRejection", () => {
  it("clears the row after a cancel", () => {
    expect(progressAfterRejection("english-fast", CANCELLED, "english-fast")).toBeNull();
  });

  it("shows any other failure as the row's error", () => {
    expect(progressAfterRejection("english-fast", "Disk full", null)).toEqual({
      model: "english-fast",
      stage: "failed",
      receivedBytes: 0,
      totalBytes: 0,
      error: "Disk full",
    });
    expect(progressAfterRejection("english-fast", "Disk full", "multilingual")?.error).toBe("Disk full");
  });
});
