import { readFile } from "node:fs/promises";
import { BYTES_PER_SECOND, detectSilences, measureMeanVolume, readWavSlice, silenceThresholds, throwIfAborted, type WavInfo } from "../audio.js";
import { mergePieces, planChunks, speechSecIn, trimToSpeech, type ChunkPlan, type RelativeSegment, type SilenceSpan } from "../chunking.js";
import type { TranscriptGap, TranscriptSegment } from "../types.js";
import { ProviderError } from "./http.js";

/** What every engine is handed: the extracted 16 kHz mono WAV and a way to find its silences. */
export interface AudioInput {
  wavPath: string;
  info: WavInfo;
  /** Silence spans (pauses to cut at, and to trim segment edges), computed once on first use. */
  silences: () => Promise<SilenceSpan[]>;
  /**
   * Spans quiet enough that no speech can be in them, a much stricter test
   * than `silences`. A piece is skipped only when these cover it. Absent:
   * nothing is skipped.
   */
  noSpeech?: () => Promise<SilenceSpan[]>;
  /** Whether the recording as a whole is quiet (see silenceThresholds). Absent: not quiet. */
  quiet?: () => Promise<boolean>;
  signal?: AbortSignal;
  /** 0..1 over the transcription stage. */
  onProgress?: (fraction: number) => void;
}

/**
 * The AudioInput for an extracted WAV. Both silence lists are computed at
 * most once, with thresholds that follow the recording's own loudness, so
 * quiet speech is not taken for silence.
 */
export function audioInputFor(wavPath: string, info: WavInfo, signal?: AbortSignal, onProgress?: (fraction: number) => void): AudioInput {
  type Levels = ReturnType<typeof silenceThresholds>;
  let levels: Promise<Levels> | null = null;
  const thresholds = () => (levels ??= measureMeanVolume(wavPath, signal).then(silenceThresholds));
  const at = (pick: (t: Levels) => number) => {
    let spans: Promise<SilenceSpan[]> | null = null;
    return () =>
      (spans ??= thresholds()
        .then((t) => detectSilences(wavPath, signal, info.durationSec, pick(t)))
        .then((list) => list.map((x) => ({ startSec: x.startSec, endSec: Math.min(x.endSec, info.durationSec) }))));
  };
  return {
    wavPath,
    info,
    signal,
    silences: at((t) => t.splitDb),
    noSpeech: at((t) => t.skipDb),
    quiet: () => thresholds().then((t) => t.quiet),
    onProgress,
  };
}

export interface EngineOutput {
  segments: TranscriptSegment[];
  engine: string;
  language?: string;
  gaps: TranscriptGap[];
}

export interface PieceOutput {
  segments: RelativeSegment[];
  language?: string;
}

export interface ChunkLimits {
  targetSec: number;
  maxSec: number;
}

/** Longest WAV (header included) that fits in `maxBytes`. */
export function maxSecForBytes(maxBytes: number): number {
  return Math.floor((maxBytes - 44) / BYTES_PER_SECOND);
}

/** A piece with less speech than this (outside `noSpeech` spans) is not sent. */
export const MIN_SPEECH_SEC = 0.3;

export const NO_SPEECH_GAP_REASON = "no speech detected";

/**
 * Of a multi-piece plan, the pieces with no speech, which are not sent.
 *
 * - "strict" (Parakeet, which says nothing over noise): only pieces that the
 *   strict `noSpeech` spans cover.
 * - "invents" (Whisper and the hosted providers, which turn fan noise into
 *   "Thank you."): also pieces the ordinary `silences` cover, unless the
 *   recording is quiet, where those spans could hide speech.
 *
 * A recording that is one piece is always transcribed.
 */
export async function piecesWithoutSpeech(input: AudioInput, plan: ChunkPlan[], engine: "strict" | "invents"): Promise<Set<number>> {
  if (plan.length <= 1) return new Set();
  let spans: SilenceSpan[] | null = null;
  if (engine === "invents" && !(await input.quiet?.())) spans = await input.silences();
  else if (input.noSpeech) spans = await input.noSpeech();
  if (!spans) return new Set();
  const quiet = spans;
  return new Set(
    plan.filter((p) => speechSecIn(quiet, p.extractStartSec, p.extractStartSec + p.extractDurSec) < MIN_SPEECH_SEC).map((p) => p.index),
  );
}

/** The part of the timeline a piece owns, as a gap. */
export function pieceGap(p: ChunkPlan, reason: string): TranscriptGap {
  const start = Math.max(p.keepStartSec, p.extractStartSec);
  const end = Math.min(p.keepEndSec, p.extractStartSec + p.extractDurSec);
  return { startMs: Math.round(start * 1000), endMs: Math.round(end * 1000), reason };
}

/** Statuses that mean a setting is wrong (key, access, URL or model) or the pieces are too large. */
const STOP_STATUSES: ReadonlySet<number> = new Set([401, 403, 404, 413]);

/**
 * Whether a failed piece ends the whole run. A 400 does only while no piece
 * has succeeded: Gemini can answer 400 to a bad API key, but once the same
 * settings have worked, it is more likely about that one piece.
 */
function endsRun(err: ProviderError, succeeded: number): boolean {
  if (err.status === undefined) return false;
  return STOP_STATUSES.has(err.status) || (err.status === 400 && succeeded === 0);
}

/**
 * Send the audio to a provider in pieces small enough for its upload limit,
 * cut in silences, one piece at a time, and merge the results. A piece with
 * no speech at all is not sent and is reported as a gap.
 *
 * A piece the provider fails (a ProviderError) is also a gap, with the
 * error's message as its reason, and the rest are still sent. The run rejects
 * instead when cancelled, on an error that ends the run (see endsRun), on any
 * error that is not a ProviderError, and, with the first error, when every
 * piece that was sent failed.
 */
export async function runInPieces(
  input: AudioInput,
  limits: ChunkLimits,
  run: (wav: Buffer, durSec: number) => Promise<PieceOutput>,
): Promise<{ segments: TranscriptSegment[]; language?: string; gaps: TranscriptGap[] }> {
  const total = input.info.durationSec;
  const silences = total > limits.maxSec ? await input.silences() : [];
  const plan = planChunks(silences, total, { targetSec: limits.targetSec, maxSec: limits.maxSec, overlapSec: 0, minSec: Math.min(15, limits.targetSec / 2) });
  const skip = await piecesWithoutSpeech(input, plan, "invents");
  const pieces: Array<{ plan: (typeof plan)[number]; segments: RelativeSegment[] }> = [];
  const gaps: TranscriptGap[] = [];
  let language: string | undefined;
  let firstFailure: ProviderError | undefined;
  for (const [i, p] of plan.entries()) {
    throwIfAborted(input.signal);
    if (skip.has(p.index)) {
      gaps.push(pieceGap(p, NO_SPEECH_GAP_REASON));
      input.onProgress?.((i + 1) / plan.length);
      continue;
    }
    const wav =
      plan.length === 1 ? await readFile(input.wavPath) : await readWavSlice(input.wavPath, input.info, p.extractStartSec, p.extractDurSec);
    try {
      const out = await run(wav, p.extractDurSec);
      language ??= out.language;
      pieces.push({ plan: p, segments: out.segments });
    } catch (err) {
      // Cancellation wins over whatever the request failed with.
      throwIfAborted(input.signal);
      // `pieces` holds only the successes so far.
      if (!(err instanceof ProviderError) || endsRun(err, pieces.length)) throw err;
      firstFailure ??= err;
      // A ProviderError message never holds a key or a response body.
      gaps.push(pieceGap(p, err.message));
    }
    input.onProgress?.((i + 1) / plan.length);
  }
  if (firstFailure && pieces.length === 0) throw firstFailure;
  return { segments: mergePieces(pieces), language, gaps };
}

/** A provider that only returned plain text: one segment over the speech in the piece. */
export function wholePieceSegment(text: string, durSec: number, silences: SilenceSpan[] = []): RelativeSegment[] {
  const t = text.trim();
  if (!t) return [];
  const span = trimToSpeech(silences, 0, durSec);
  return [{ start: span.startSec, end: Math.max(span.endSec, span.startSec), text: t }];
}

export function finiteNumber(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Map uploaded bytes to [0, maxFraction] for whole-file providers. */
export function uploadProgress(
  onProgress: ((fraction: number) => void) | undefined,
  maxFraction: number,
): ((sentBytes: number, totalBytes: number) => void) | undefined {
  if (!onProgress) return undefined;
  return (sent, total) => {
    if (total > 0) onProgress(maxFraction * Math.min(1, sent / total));
  };
}

/** Normalize a provider speaker identifier (`0`, `"A"`, …) into an optional `{ speaker }` field when enabled. */
export function speakerField(speaker: string | number | null | undefined, enabled = false): { speaker?: string } {
  if (!enabled) return {};
  if (typeof speaker === "number") return Number.isFinite(speaker) ? { speaker: String(speaker) } : {};
  if (typeof speaker === "string") {
    const trimmed = speaker.trim();
    return trimmed ? { speaker: trimmed } : {};
  }
  return {};
}

/**
 * Languages by code: ISO 639-1 where one exists, otherwise ISO 639-3. After
 * the code come the names Whisper (OpenAI, Groq) answers with, then the
 * three-letter ISO 639-3 and 639-2 codes (ElevenLabs answers with these).
 */
const LANGUAGES: ReadonlyArray<readonly [code: string, names: readonly string[], codes: readonly string[]]> = [
  ["af", ["afrikaans"], ["afr"]],
  ["am", ["amharic"], ["amh"]],
  ["ar", ["arabic"], ["ara", "arb"]],
  ["as", ["assamese"], ["asm"]],
  ["az", ["azerbaijani"], ["aze", "azj"]],
  ["ba", ["bashkir"], ["bak"]],
  ["be", ["belarusian"], ["bel"]],
  ["bg", ["bulgarian"], ["bul"]],
  ["bn", ["bengali"], ["ben"]],
  ["bo", ["tibetan"], ["bod", "tib"]],
  ["br", ["breton"], ["bre"]],
  ["bs", ["bosnian"], ["bos"]],
  ["ca", ["catalan", "valencian"], ["cat"]],
  ["cs", ["czech"], ["ces", "cze"]],
  ["cy", ["welsh"], ["cym", "wel"]],
  ["da", ["danish"], ["dan"]],
  ["de", ["german"], ["deu", "ger"]],
  ["el", ["greek"], ["ell", "gre"]],
  ["en", ["english"], ["eng"]],
  ["es", ["spanish", "castilian"], ["spa"]],
  ["et", ["estonian"], ["est", "ekk"]],
  ["eu", ["basque"], ["eus", "baq"]],
  ["fa", ["persian"], ["fas", "per", "pes"]],
  ["ff", ["fulah"], ["ful"]],
  ["fi", ["finnish"], ["fin"]],
  ["fo", ["faroese"], ["fao"]],
  ["fr", ["french"], ["fra", "fre"]],
  ["ga", ["irish"], ["gle"]],
  ["gl", ["galician"], ["glg"]],
  ["gu", ["gujarati"], ["guj"]],
  ["ha", ["hausa"], ["hau"]],
  ["he", ["hebrew"], ["heb"]],
  ["hi", ["hindi"], ["hin"]],
  ["hr", ["croatian"], ["hrv"]],
  ["ht", ["haitian creole", "haitian"], ["hat"]],
  ["hu", ["hungarian"], ["hun"]],
  ["hy", ["armenian"], ["hye", "arm"]],
  ["id", ["indonesian"], ["ind"]],
  ["ig", ["igbo"], ["ibo"]],
  ["is", ["icelandic"], ["isl", "ice"]],
  ["it", ["italian"], ["ita"]],
  ["ja", ["japanese"], ["jpn"]],
  ["jv", ["javanese"], ["jav"]],
  ["ka", ["georgian"], ["kat", "geo"]],
  ["kk", ["kazakh"], ["kaz"]],
  ["km", ["khmer"], ["khm"]],
  ["kn", ["kannada"], ["kan"]],
  ["ko", ["korean"], ["kor"]],
  ["ku", ["kurdish"], ["kur"]],
  ["ky", ["kyrgyz"], ["kir"]],
  ["la", ["latin"], ["lat"]],
  ["lb", ["luxembourgish", "letzeburgesch"], ["ltz"]],
  ["lg", ["ganda"], ["lug"]],
  ["ln", ["lingala"], ["lin"]],
  ["lo", ["lao"], ["lao"]],
  ["lt", ["lithuanian"], ["lit"]],
  ["lv", ["latvian"], ["lav", "lvs"]],
  ["mg", ["malagasy"], ["mlg", "plt"]],
  ["mi", ["maori", "māori"], ["mri", "mao"]],
  ["mk", ["macedonian"], ["mkd", "mac"]],
  ["ml", ["malayalam"], ["mal"]],
  ["mn", ["mongolian"], ["mon", "khk"]],
  ["mr", ["marathi"], ["mar"]],
  ["ms", ["malay"], ["msa", "may", "zsm"]],
  ["mt", ["maltese"], ["mlt"]],
  ["my", ["myanmar", "burmese"], ["mya", "bur"]],
  ["nb", ["norwegian bokmål", "bokmål"], ["nob"]],
  ["ne", ["nepali"], ["nep", "npi"]],
  ["nl", ["dutch", "flemish"], ["nld", "dut"]],
  ["nn", ["nynorsk", "norwegian nynorsk"], ["nno"]],
  ["no", ["norwegian"], ["nor"]],
  ["ny", ["chichewa"], ["nya"]],
  ["oc", ["occitan"], ["oci"]],
  ["om", ["oromo"], ["orm"]],
  ["or", ["odia", "oriya"], ["ori", "ory"]],
  ["pa", ["punjabi", "panjabi"], ["pan"]],
  ["pl", ["polish"], ["pol"]],
  ["ps", ["pashto", "pushto"], ["pus", "pbt"]],
  ["pt", ["portuguese"], ["por"]],
  ["ro", ["romanian", "moldavian", "moldovan"], ["ron", "rum"]],
  ["ru", ["russian"], ["rus"]],
  ["sa", ["sanskrit"], ["san"]],
  ["sd", ["sindhi"], ["snd"]],
  ["si", ["sinhala", "sinhalese"], ["sin"]],
  ["sk", ["slovak"], ["slk", "slo"]],
  ["sl", ["slovenian"], ["slv"]],
  ["sn", ["shona"], ["sna"]],
  ["so", ["somali"], ["som"]],
  ["sq", ["albanian"], ["sqi", "alb"]],
  ["sr", ["serbian"], ["srp"]],
  ["su", ["sundanese"], ["sun"]],
  ["sv", ["swedish"], ["swe"]],
  ["sw", ["swahili"], ["swa", "swh"]],
  ["ta", ["tamil"], ["tam"]],
  ["te", ["telugu"], ["tel"]],
  ["tg", ["tajik"], ["tgk"]],
  ["th", ["thai"], ["tha"]],
  ["tk", ["turkmen"], ["tuk"]],
  ["tl", ["tagalog"], ["tgl"]],
  ["tr", ["turkish"], ["tur"]],
  ["tt", ["tatar"], ["tat"]],
  ["uk", ["ukrainian"], ["ukr"]],
  ["ur", ["urdu"], ["urd"]],
  ["uz", ["uzbek"], ["uzb", "uzn"]],
  ["vi", ["vietnamese"], ["vie"]],
  ["wo", ["wolof"], ["wol"]],
  ["xh", ["xhosa"], ["xho"]],
  ["yi", ["yiddish"], ["yid"]],
  ["yo", ["yoruba"], ["yor"]],
  ["zh", ["chinese", "mandarin"], ["zho", "chi", "cmn"]],
  ["zu", ["zulu"], ["zul"]],
  // No ISO 639-1 code: the ISO 639-3 code is kept.
  ["haw", ["hawaiian"], []],
  ["yue", ["cantonese"], []],
  ["fil", ["filipino"], []],
  ["ast", ["asturian"], []],
  ["ceb", ["cebuano"], []],
  ["kea", ["kabuverdianu"], []],
  ["luo", ["luo"], []],
  ["nso", ["northern sotho"], []],
  ["umb", ["umbundu"], []],
];

/** Lowercase name or code -> code. Whisper writes Javanese as "jw". */
const LANGUAGE_LOOKUP: ReadonlyMap<string, string> = new Map([
  ...LANGUAGES.flatMap(([code, names, codes]) => [code, ...names, ...codes].map((k) => [k, code] as const)),
  ["jw", "jv"],
]);

/**
 * One form for the language an engine reports: a lowercase ISO 639-1 code
 * ("en"), or the ISO 639-3 code for a language that has no ISO 639-1 code
 * ("yue"). Reads names ("english", "English"), ISO 639-3 and 639-2 codes
 * ("eng", "fre") and regional forms ("en_us", "pt-BR"). Undefined when the
 * value is missing or not a language this knows.
 */
export function languageCode(value: string | null | undefined): string | undefined {
  const v = value?.trim().toLowerCase();
  if (!v) return undefined;
  const known = LANGUAGE_LOOKUP.get(v);
  if (known) return known;
  const m = /^([a-z]{2,3})(?:[-_][a-z0-9]+)*$/.exec(v);
  if (!m) return undefined;
  const base = LANGUAGE_LOOKUP.get(m[1]);
  if (base) return base;
  // An ISO 639-1 code not in the table is still a code; keep it.
  return m[1].length === 2 ? m[1] : undefined;
}
