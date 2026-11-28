import type { LocalModelId, LocalModelProgressDto, LocalModelStatusDto } from "./settings-api";

/**
 * The model download row's states, apart from React so they can be tested.
 *
 * Cancel stops the download in Rust, which then reports it the way it reports
 * any failure: the `download_local_model` call rejects with "The download was
 * cancelled." and a `failed` progress event carries the same text. The row
 * tells the two apart by remembering which model the user cancelled, not by
 * reading the message.
 */

/** Bytes are arriving or the download is being checked. */
export function downloadRunning(status: LocalModelStatusDto, progress: LocalModelProgressDto | null): boolean {
  return status.downloading || progress?.stage === "downloading" || progress?.stage === "verifying";
}

/** Cancel is offered while bytes arrive, not while the download is checked. */
export function downloadCanCancel(status: LocalModelStatusDto, progress: LocalModelProgressDto | null): boolean {
  return downloadRunning(status, progress) && progress?.stage !== "verifying";
}

/** The row's progress after an event: the failure a cancel causes clears it. */
export function progressAfterEvent(
  event: LocalModelProgressDto,
  cancelled: LocalModelId | null,
): LocalModelProgressDto | null {
  return event.stage === "failed" && event.model === cancelled ? null : event;
}

/** The row's progress after the download call rejects. */
export function progressAfterRejection(
  model: LocalModelId,
  error: string,
  cancelled: LocalModelId | null,
): LocalModelProgressDto | null {
  if (model === cancelled) return null;
  return { model, stage: "failed", receivedBytes: 0, totalBytes: 0, error };
}
