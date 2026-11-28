/** Speechmatics batch `/v2/jobs`: upload the audio with the job, poll until it is done, read the json-v2 transcript. */
import { z } from "zod";
import { readFile } from "node:fs/promises";
import { joinUrl, ProviderError, requestJson, sleep } from "./http.js";
import { clampSegments, groupWordsIntoSegments, toTimeline, type TimedWord } from "../chunking.js";
import { languageCode, type AudioInput, type EngineOutput } from "./common.js";

export const SPEECHMATICS_BASE_URL = "https://eu1.asr.api.speechmatics.com";

const Created = z.object({ id: z.string() }).passthrough();
const Job = z.object({ job: z.object({ id: z.string(), status: z.string() }).passthrough() }).passthrough();
const Item = z
  .object({
    type: z.string(),
    start_time: z.number(),
    end_time: z.number(),
    attaches_to: z.string().optional(),
    alternatives: z.array(z.object({ content: z.string(), language: z.string().optional() }).passthrough()).optional(),
  })
  .passthrough();
const Transcript = z
  .object({
    metadata: z.object({ language_pack_info: z.object({ word_delimiter: z.string().optional() }).passthrough().optional() }).passthrough().optional(),
    results: z.array(Item),
  })
  .passthrough();

export interface SpeechmaticsLimits {
  pollIntervalMs?: number;
  /** Give up after this long; long recordings take a while to process. */
  timeoutMs?: number;
}

/**
 * json-v2 results as words, times in seconds. Punctuation is its own item;
 * it is joined onto the word it attaches to ("previous", "next" or "both"),
 * so "Hello" "," becomes "Hello,". Entity and unknown types are skipped.
 */
export function speechmaticsWords(results: z.infer<typeof Item>[]): TimedWord[] {
  const words: TimedWord[] = [];
  let prefix = "";
  let glueNext = false;
  for (const r of results) {
    const content = r.alternatives?.[0]?.content ?? "";
    if (!content) continue;
    if (r.type === "punctuation") {
      const to = r.attaches_to ?? "previous";
      const last = words[words.length - 1];
      if ((to === "previous" || to === "both") && last && !prefix) {
        last.text += content;
        glueNext = to === "both";
      } else if (to === "next" || to === "both") {
        prefix += content;
      } else {
        words.push({ start: r.start_time, end: r.end_time, text: content });
      }
      continue;
    }
    if (r.type !== "word") continue;
    const last = words[words.length - 1];
    if (glueNext && last) {
      last.text += prefix + content;
      last.end = Math.max(last.end, r.end_time);
    } else {
      words.push({ start: r.start_time, end: r.end_time, text: prefix + content });
    }
    prefix = "";
    glueNext = false;
  }
  return words;
}

export async function transcribeSpeechmatics(
  input: AudioInput,
  config: { apiKey: string; model?: string; baseUrl?: string; language?: string },
  limits: SpeechmaticsLimits = {},
): Promise<EngineOutput> {
  const provider = "speechmatics";
  const base = config.baseUrl || SPEECHMATICS_BASE_URL;
  const auth = { authorization: `Bearer ${config.apiKey}` };
  const pollMs = limits.pollIntervalMs ?? 3000;
  const timeoutMs = limits.timeoutMs ?? 60 * 60 * 1000;

  // A given language replaces "auto", which asks the service to identify it.
  // The model, when set, is Speechmatics' operating point ("standard", "enhanced").
  const transcription: Record<string, unknown> = { language: config.language ?? "auto" };
  if (config.model) transcription.model = config.model;
  const audio = await readFile(input.wavPath);
  const form = new FormData();
  form.append("config", JSON.stringify({ type: "transcription", transcription_config: transcription }));
  form.append("data_file", new Blob([new Uint8Array(audio)], { type: "audio/wav" }), "audio.wav");
  const created = Created.safeParse(
    await requestJson(provider, joinUrl(base, "v2/jobs"), { method: "POST", headers: auth, body: form }, input.signal),
  );
  if (!created.success) throw new ProviderError(provider, 200, "unexpected answer shape");
  input.onProgress?.(0.2);

  const jobUrl = joinUrl(base, `v2/jobs/${encodeURIComponent(created.data.id)}`);
  const started = Date.now();
  for (;;) {
    const job = Job.safeParse(await requestJson(provider, jobUrl, { headers: auth }, input.signal));
    if (!job.success) throw new ProviderError(provider, 200, "unexpected answer shape");
    const status = job.data.job.status;
    if (status === "done") break;
    if (status !== "running") throw new ProviderError(provider, undefined, "the provider reported an error for this audio");
    if (Date.now() - started > timeoutMs) throw new ProviderError(provider, undefined, "timed out waiting for the transcript");
    input.onProgress?.(Math.min(0.95, 0.2 + (Date.now() - started) / Math.max(60_000, input.info.durationSec * 300)));
    await sleep(pollMs, input.signal);
  }

  const transcript = Transcript.safeParse(await requestJson(provider, `${jobUrl}/transcript?format=json-v2`, { headers: auth }, input.signal));
  if (!transcript.success) throw new ProviderError(provider, 200, "unexpected answer shape");
  const words = speechmaticsWords(transcript.data.results);
  // Times are seconds. Languages written without spaces (Japanese, Chinese) say so in word_delimiter.
  const joiner = transcript.data.metadata?.language_pack_info?.word_delimiter ?? " ";
  const language = transcript.data.results.find((r) => r.type === "word")?.alternatives?.[0]?.language;
  input.onProgress?.(1);
  return {
    segments: toTimeline(clampSegments(groupWordsIntoSegments(words, joiner), input.info.durationSec)),
    language: languageCode(language) ?? config.language,
    engine: `speechmatics${config.model ? `:${config.model}` : ""}`,
    gaps: [],
  };
}
