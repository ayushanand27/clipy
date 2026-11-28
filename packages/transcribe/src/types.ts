/** One spoken stretch, in milliseconds from the start of the recording. */
export interface TranscriptSegment {
  startMs: number;
  endMs: number;
  text: string;
}

export type LocalModelId = "english-fast" | "multilingual";

/**
 * Where the transcript comes from. `local` runs a downloaded model on this
 * machine; every other kind sends the audio to that provider with the user's
 * own key.
 *
 * `baseUrl` on the hosted providers is optional and only needed for a
 * regional endpoint, a proxy or a test server.
 *
 * `language` is the spoken language as an ISO 639-1 code (such as "en" or
 * "ja"). Absent, every engine detects it; set, it is passed to the engine the
 * way that engine's API takes it. The local "english-fast" model takes only "en".
 */
export type TranscriptionConfig =
  | { kind: "none" }
  | { kind: "local"; model: LocalModelId; language?: string }
  | { kind: "openai-compatible"; baseUrl: string; apiKey: string; model: string; language?: string }
  | {
      kind: "deepgram" | "assemblyai" | "elevenlabs" | "gemini" | "speechmatics";
      apiKey: string;
      model?: string;
      baseUrl?: string;
      language?: string;
    };

export interface TranscriptGap {
  startMs: number;
  endMs: number;
  reason: string;
}

export interface TranscribeResult {
  segments: TranscriptSegment[];
  /** Which engine produced the segments, e.g. `local:english-fast` or `deepgram:nova-3`. */
  engine: string;
  /**
   * The language spoken, as a lowercase ISO 639-1 code (`en`, `zh`), or the
   * ISO 639-3 code for a language that has none (`yue`, `haw`). The same form
   * from every engine. Left out when the engine reports none or one that is
   * not recognised.
   */
  language?: string;
  /** Stretches of the recording that have no transcript, and why. */
  gaps: TranscriptGap[];
}

export interface TranscribeProgress {
  stage: "extract" | "download" | "transcribe";
  fraction: number;
}

export interface TranscribeOptions {
  signal?: AbortSignal;
  modelDir?: string;
  onProgress?: (p: TranscribeProgress) => void;
  /**
   * Path of the sherpa-onnx-node entry file for on-device transcription. The
   * engine is not a dependency of this package: the host installs it (the CLI
   * downloads it on first use) and says where. When absent it is resolved from
   * this package's location.
   */
  speechEngine?: string;
}
