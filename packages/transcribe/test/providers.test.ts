import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { transcribe } from "../src/index.js";
import { transcribeAssemblyAI } from "../src/providers/assemblyai.js";
import { transcribeDeepgram } from "../src/providers/deepgram.js";
import { transcribeElevenLabs } from "../src/providers/elevenlabs.js";
import { GeminiTranscript, transcribeGemini } from "../src/providers/gemini.js";
import { ProviderError, request, requestJson, retryAfterMs } from "../src/providers/http.js";
import { languageCode } from "../src/providers/common.js";
import { transcribeOpenAICompatible } from "../src/providers/openai.js";
import { audioInput, fakeServer, ff, formData, hasFfmpeg, json, tempDir, wavSeconds, type FakeServer } from "./helpers.js";
import { speechmaticsWords, transcribeSpeechmatics } from "../src/providers/speechmatics.js";

const KEY = "fake-test-key-SECRETKEY-123";
const SECRET_TEXT = "the-secret-transcript-words";

let server: FakeServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

/** A failing provider: errors name provider and status, never the key or the body. */
async function expectSafeError(p: Promise<unknown>, provider: string, status: number) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  const msg = (err as Error).message;
  expect(msg).toContain(provider);
  expect(msg).toContain(String(status));
  expect(msg).not.toContain(KEY);
  expect(msg).not.toContain(SECRET_TEXT);
  expect((err as ProviderError).status).toBe(status);
}

describe("openai-compatible", () => {
  it("posts verbose_json with segment timestamps and maps seconds to ms", async () => {
    server = await fakeServer(async (req, res) => {
      json(res, {
        text: "hello world. second",
        language: "english",
        segments: [
          { id: 0, start: 0.5, end: 1.25, text: " hello world." },
          { id: 1, start: 1.5, end: 2.0, text: " second" },
        ],
      });
    });
    const input = await audioInput(3);
    const r = await transcribeOpenAICompatible(input, { baseUrl: `${server.url}/v1/`, apiKey: KEY, model: "whisper-1" });
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1250, text: "hello world." },
      { startMs: 1500, endMs: 2000, text: "second" },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("openai-compatible:whisper-1");
    expect(input.progress.at(-1)).toBe(1);

    const [req] = server.requests;
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/audio/transcriptions");
    expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    const form = await formData(req);
    expect(form.get("model")).toBe("whisper-1");
    expect(form.get("response_format")).toBe("verbose_json");
    expect(form.getAll("timestamp_granularities[]")).toEqual(["segment"]);
    const file = form.get("file") as File;
    expect(file.name).toBe("audio.wav");
    expect(file.type).toBe("audio/wav");
    expect(file.size).toBe(44 + 3 * 32000);
  });

  it("splits audio over the upload limit at silences and offsets each piece", async () => {
    const seen: number[] = [];
    server = await fakeServer(async (req, res) => {
      const file = (await formData(req)).get("file") as File;
      const dur = wavSeconds(Buffer.from(await file.arrayBuffer()));
      seen.push(dur);
      json(res, { segments: [{ start: 0.5, end: 1.5, text: `piece ${seen.length}` }] });
    });
    // 25 s of audio, 10 s upload limit, silences at 7-8 and 16-17 s.
    const input = await audioInput(25, [
      { startSec: 7, endSec: 8 },
      { startSec: 16, endSec: 17 },
    ]);
    const r = await transcribeOpenAICompatible(input, { baseUrl: server.url, apiKey: KEY, model: "m" }, { maxUploadBytes: 44 + 10 * 32000 });
    expect(seen).toHaveLength(3);
    expect(seen.every((s) => s <= 10)).toBe(true);
    expect(seen.map((s) => Math.round(s * 10) / 10)).toEqual([7.5, 9, 8.5]);
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1500, text: "piece 1" },
      { startMs: 8000, endMs: 9000, text: "piece 2" },
      { startMs: 17000, endMs: 18000, text: "piece 3" },
    ]);
  });

  it("keeps segment times inside the audio when the server reports times outside it", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        segments: [
          { start: 0.5, end: 30, text: " hello there" },
          { start: -0.2, end: 1, text: " neg" },
          { start: 6, end: 7, text: " after the end" },
        ],
      }),
    );
    const r = await transcribeOpenAICompatible(await audioInput(4), { baseUrl: server.url, apiKey: KEY, model: "m" });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 1000, text: "neg" },
      { startMs: 1000, endMs: 4000, text: "hello there" },
    ]);
  });

  it("keeps each piece's segments inside that piece, so none is lost or spills into the next", async () => {
    server = await fakeServer((_req, res) => json(res, { segments: [{ start: 0.5, end: 60, text: "runs past the piece" }] }));
    // Same layout as above: pieces of 7.5, 9 and 8.5 s starting at 0, 7.5 and 16.5 s.
    const input = await audioInput(25, [
      { startSec: 7, endSec: 8 },
      { startSec: 16, endSec: 17 },
    ]);
    const r = await transcribeOpenAICompatible(input, { baseUrl: server.url, apiKey: KEY, model: "m" }, { maxUploadBytes: 44 + 10 * 32000 });
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 7500, text: "runs past the piece" },
      { startMs: 8000, endMs: 16500, text: "runs past the piece" },
      { startMs: 17000, endMs: 25000, text: "runs past the piece" },
    ]);
  });

  it("sends no Authorization header when the key is empty (local servers)", async () => {
    server = await fakeServer((_req, res) => json(res, { text: "just text" }));
    const r = await transcribeOpenAICompatible(await audioInput(2), { baseUrl: server.url, apiKey: "", model: "m" });
    expect(server.requests[0].headers.authorization).toBeUndefined();
    // No segments: one segment over the piece.
    expect(r.segments).toEqual([{ startMs: 0, endMs: 2000, text: "just text" }]);
  });

  it("reports HTTP errors without the key or the body", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: `bad key ${KEY} ${SECRET_TEXT}` } }, 401));
    await expectSafeError(transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "m" }), "openai-compatible", 401);
  });

  it("says to check the base URL and model name on HTTP 404, without the key or the body", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: `model not found ${KEY} ${SECRET_TEXT}` } }, 404));
    const p = transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "no-such-model" });
    await expectSafeError(p, "openai-compatible", 404);
    const err = await p.catch((e: Error) => e);
    expect((err as Error).message).toBe(
      "openai-compatible transcription failed (HTTP 404): the endpoint or model was not found, check the base URL and model name",
    );
  });

  it("works end to end through transcribe() from a media file", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "en", segments: [{ start: 0, end: 1, text: "ok" }] }));
    const dir = tempDir();
    const media = join(dir, "tone.m4a");
    ff(["-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac", media]);
    const stages = new Set<string>();
    const r = await transcribe(media, { kind: "openai-compatible", baseUrl: server.url, apiKey: KEY, model: "whisper-large-v3-turbo" }, { onProgress: (p) => stages.add(p.stage) });
    expect(r).toEqual({ segments: [{ startMs: 0, endMs: 1000, text: "ok" }], engine: "openai-compatible:whisper-large-v3-turbo", language: "en", gaps: [] });
    expect([...stages]).toEqual(["extract", "transcribe"]);
  });

  it.runIf(hasFfmpeg)("works end to end through transcribe() from a media file", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "en", segments: [{ start: 0, end: 1, text: "ok" }] }));
    const dir = tempDir();
    const media = join(dir, "tone.m4a");
    ff(["-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac", media]);
    const stages = new Set<string>();
    const r = await transcribe(media, { kind: "openai-compatible", baseUrl: server.url, apiKey: KEY, model: "whisper-large-v3-turbo" }, { onProgress: (p) => stages.add(p.stage) });
    expect(r).toEqual({ segments: [{ startMs: 0, endMs: 1000, text: "ok" }], engine: "openai-compatible:whisper-large-v3-turbo", language: "en", gaps: [] });
    expect([...stages]).toEqual(["extract", "transcribe"]);
  });
});

describe("deepgram", () => {
  it("posts the raw WAV with a Token header and maps utterances", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ detected_language: "en", alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: 0.25, end: 1.5, transcript: "Hello there." },
            { start: 2, end: 2.75, transcript: "Bye." },
          ],
        },
      }),
    );
    const input = await audioInput(3);
    const r = await transcribeDeepgram(input, { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 250, endMs: 1500, text: "Hello there." },
      { startMs: 2000, endMs: 2750, text: "Bye." },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("deepgram:nova-3");
    const [req] = server.requests;
    const url = new URL(req.url, "http://x");
    expect(url.pathname).toBe("/v1/listen");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ model: "nova-3", utterances: "true", detect_language: "true", smart_format: "true" });
    expect(req.headers.authorization).toBe(`Token ${KEY}`);
    expect(req.headers["content-type"]).toBe("audio/wav");
    expect(req.body.subarray(0, 4).toString()).toBe("RIFF");
    expect(req.body.length).toBe(44 + 3 * 32000);
  });

  it("falls back to words when there are no utterances", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [
            {
              alternatives: [
                {
                  words: [
                    { word: "hi", punctuated_word: "Hi", start: 0, end: 0.4 },
                    { word: "you", punctuated_word: "you.", start: 0.4, end: 0.8 },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "nova-2" });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 800, text: "Hi you." }]);
    expect(r.engine).toBe("deepgram:nova-2");
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { err_msg: SECRET_TEXT }, 402));
    await expectSafeError(transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "deepgram", 402);
  });
});

describe("hosted segment times outside the audio", () => {
  it("deepgram: an utterance ending after the audio ends at the audio's end", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: {
          channels: [{ alternatives: [{ transcript: "x" }] }],
          utterances: [
            { start: -0.3, end: 0.8, transcript: "Early." },
            { start: 1, end: 99, transcript: "Too long." },
          ],
        },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(4), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 800, text: "Early." },
      { startMs: 1000, endMs: 4000, text: "Too long." },
    ]);
  });

  it("elevenlabs: a word ending after the audio ends at the audio's end", async () => {
    server = await fakeServer((_req, res) => json(res, { words: [{ text: "Hello", start: 0.1, end: 50, type: "word" }] }));
    const r = await transcribeElevenLabs(await audioInput(4), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 100, endMs: 4000, text: "Hello" }]);
  });

  it("assemblyai: utterances (in ms) are kept inside the audio, and one wholly after it is dropped", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, {
        id: "t4",
        status: "completed",
        utterances: [
          { text: "Start.", start: -500, end: 900 },
          { text: "Middle.", start: 1000, end: 90000 },
          { text: "Ghost.", start: 120000, end: 121000 },
        ],
      });
    });
    const r = await transcribeAssemblyAI(await audioInput(4), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 0, endMs: 900, text: "Start." },
      { startMs: 1000, endMs: 4000, text: "Middle." },
    ]);
  });
});

describe("assemblyai", () => {
  it("uploads, starts a job, polls, and groups words (ms) into segments", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "https://cdn.example/upload/abc" });
      if (req.url === "/v2/transcript" && req.method === "POST") return json(res, { id: "t1", status: "queued" });
      if (req.url === "/v2/transcript/t1") {
        polls++;
        if (polls < 2) return json(res, { id: "t1", status: "processing" });
        return json(res, {
          id: "t1",
          status: "completed",
          language_code: "en_us",
          words: [
            { text: "One", start: 100, end: 400 },
            { text: "two.", start: 400, end: 3500 },
            { text: "Three", start: 5000, end: 5400 },
          ],
        });
      }
      json(res, {}, 404);
    });
    const input = await audioInput(6);
    const r = await transcribeAssemblyAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3500, text: "One two." },
      { startMs: 5000, endMs: 5400, text: "Three" },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("assemblyai");
    const [upload, create] = server.requests;
    expect(upload.headers.authorization).toBe(KEY);
    expect(upload.headers["content-type"]).toBe("application/octet-stream");
    expect(upload.body.length).toBe(44 + 6 * 32000);
    expect(create.headers.authorization).toBe(KEY);
    expect(JSON.parse(create.body.toString())).toEqual({ audio_url: "https://cdn.example/upload/abc", language_detection: true });
    expect(polls).toBe(2);
  });

  it("passes the model as speech_models and prefers utterances", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      if (req.method === "POST") return json(res, { id: "t2", status: "completed", utterances: [{ text: "Hi.", start: 0, end: 900 }] });
      json(res, {}, 404);
    });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "universal" }, { pollIntervalMs: 5 });
    expect(JSON.parse(server.requests[1].body.toString()).speech_models).toEqual(["universal"]);
    expect(r.segments).toEqual([{ startMs: 0, endMs: 900, text: "Hi." }]);
    expect(r.engine).toBe("assemblyai:universal");
  });

  it("fails cleanly when the job errors, without the provider's message", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      return json(res, { id: "t3", status: "error", error: SECRET_TEXT });
    });
    const err = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/assemblyai/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { error: SECRET_TEXT }, 401));
    await expectSafeError(transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "assemblyai", 401);
  });
});

describe("elevenlabs", () => {
  it("posts multipart with xi-api-key and groups words, skipping spacing", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        language_code: "eng",
        text: "Good morning. Again",
        words: [
          { text: "Good", start: 0.1, end: 0.4, type: "word" },
          { text: " ", start: 0.4, end: 0.45, type: "spacing" },
          { text: "morning.", start: 0.45, end: 3.2, type: "word" },
          { text: "(laughs)", start: 3.3, end: 3.6, type: "audio_event" },
          { text: "Again", start: 5, end: 5.5, type: "word" },
        ],
      }),
    );
    const r = await transcribeElevenLabs(await audioInput(6), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3200, text: "Good morning." },
      { startMs: 5000, endMs: 5500, text: "Again" },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("elevenlabs:scribe_v2");
    const [req] = server.requests;
    expect(req.url).toBe("/v1/speech-to-text");
    expect(req.headers["xi-api-key"]).toBe(KEY);
    expect(req.headers.authorization).toBeUndefined();
    const form = await formData(req);
    expect(form.get("model_id")).toBe("scribe_v2");
    expect((form.get("file") as File).size).toBe(44 + 6 * 32000);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { detail: SECRET_TEXT }, 422));
    await expectSafeError(transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "elevenlabs", 422);
  });
});

describe("speechmatics", () => {
  const word = (content: string, start: number, end: number, language = "en") => ({
    type: "word",
    start_time: start,
    end_time: end,
    alternatives: [{ content, confidence: 0.9, language }],
  });
  const punct = (content: string, at: number, attaches_to = "previous", is_eos = false) => ({
    type: "punctuation",
    start_time: at,
    end_time: at,
    attaches_to,
    is_eos,
    alternatives: [{ content, confidence: 1 }],
  });

  it("posts the job as multipart with a Bearer key, polls, and groups words (seconds) into segments", async () => {
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/jobs" && req.method === "POST") return json(res, { id: "j1" }, 201);
      if (req.url === "/v2/jobs/j1") {
        polls++;
        return json(res, { job: { id: "j1", status: polls < 2 ? "running" : "done", data_name: "audio.wav" } });
      }
      if (req.url === "/v2/jobs/j1/transcript?format=json-v2")
        return json(res, {
          format: "2.9",
          metadata: { type: "transcription", language_pack_info: { word_delimiter: " " } },
          results: [
            word("One", 0.1, 0.4),
            punct(",", 0.4),
            word("two", 0.45, 3.5),
            punct(".", 3.5, "previous", true),
            { type: "entity", start_time: 4, end_time: 4.5, alternatives: [{ content: "ignored" }] },
            word("Three", 5, 5.4),
          ],
        });
      json(res, {}, 404);
    });
    const input = await audioInput(6);
    const r = await transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([
      { startMs: 100, endMs: 3500, text: "One, two." },
      { startMs: 5000, endMs: 5400, text: "Three" },
    ]);
    expect(r.language).toBe("en");
    expect(r.engine).toBe("speechmatics");
    expect(r.gaps).toEqual([]);
    expect(polls).toBe(2);
    expect(input.progress.at(-1)).toBe(1);
    for (const req of server.requests) expect(req.headers.authorization).toBe(`Bearer ${KEY}`);
    const form = await formData(server.requests[0]);
    expect(JSON.parse(String(form.get("config")))).toEqual({ type: "transcription", transcription_config: { language: "auto" } });
    expect((form.get("data_file") as File).size).toBe(44 + 6 * 32000);
  });

  it("passes the model and joins words with the language's delimiter", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "j2" }, 201);
      if (req.url === "/v2/jobs/j2") return json(res, { job: { id: "j2", status: "done" } });
      return json(res, {
        metadata: { language_pack_info: { word_delimiter: "" } },
        results: [word("こんにちは", 0, 0.8, "ja"), word("世界", 0.8, 1.2, "ja"), punct("。", 1.2)],
      });
    });
    const r = await transcribeSpeechmatics(await audioInput(2), { apiKey: KEY, baseUrl: server.url, model: "enhanced" }, { pollIntervalMs: 5 });
    const form = await formData(server.requests[0]);
    expect(JSON.parse(String(form.get("config"))).transcription_config).toEqual({ language: "auto", model: "enhanced" });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 1200, text: "こんにちは世界。" }]);
    expect(r.language).toBe("ja");
    expect(r.engine).toBe("speechmatics:enhanced");
  });

  it("sends a set spoken language instead of auto, and reports it when none comes back", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "lang" }, 201);
      if (req.url === "/v2/jobs/lang") return json(res, { job: { id: "lang", status: "done" } });
      return json(res, { results: [] });
    });
    const r = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url, language: "de" }, { pollIntervalMs: 5 });
    const form = await formData(server.requests[0]);
    expect(JSON.parse(String(form.get("config"))).transcription_config).toEqual({ language: "de" });
    expect(r.language).toBe("de");
  });

  it.runIf(hasFfmpeg)("is reached through transcribe() with kind speechmatics", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "e2e" }, 201);
      if (req.url === "/v2/jobs/e2e") return json(res, { job: { id: "e2e", status: "done" } });
      return json(res, { results: [word("ok", 0, 1)] });
    });
    const dir = tempDir();
    const media = join(dir, "tone.m4a");
    ff(["-f", "lavfi", "-i", "sine=duration=2", "-c:a", "aac", media]);
    const r = await transcribe(media, { kind: "speechmatics", apiKey: KEY, baseUrl: server.url });
    expect(r).toEqual({ segments: [{ startMs: 0, endMs: 1000, text: "ok" }], engine: "speechmatics", language: "en", gaps: [] });
  });

  it("joins punctuation onto the word it attaches to", () => {
    expect(
      speechmaticsWords([
        punct("\u201c", 0, "next"),
        word("well", 0, 0.3),
        punct("-", 0.3, "both"),
        word("known", 0.3, 0.6),
        punct("\u201d", 0.6),
        punct("&", 0.7, "none"),
        word("done", 0.8, 1),
      ]),
    ).toEqual([
      { start: 0, end: 0.6, text: "\u201cwell-known\u201d" },
      { start: 0.7, end: 0.7, text: "&" },
      { start: 0.8, end: 1, text: "done" },
    ]);
    expect(speechmaticsWords([])).toEqual([]);
  });

  it("fails cleanly when the job is rejected, without the provider's message", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "j3" }, 201);
      return json(res, { job: { id: "j3", status: "rejected", errors: [{ message: SECRET_TEXT }] } });
    });
    const err = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toBe("speechmatics transcription failed: the provider reported an error for this audio");
    expect(server.requests).toHaveLength(2);
  });

  it("reports HTTP errors safely, on the job and on the transcript", async () => {
    server = await fakeServer((_req, res) => json(res, { error: SECRET_TEXT, detail: KEY }, 401));
    await expectSafeError(transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "speechmatics", 401);
    await server.close();
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "j4" }, 201);
      if (req.url === "/v2/jobs/j4") return json(res, { job: { id: "j4", status: "done" } });
      return json(res, { error: SECRET_TEXT }, 500);
    });
    await expectSafeError(transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 }), "speechmatics", 500);
  });

  it("stops when cancelled during the upload", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });

  it("stops when cancelled while polling, and polls no more", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "j5" }, 201);
      return json(res, { job: { id: "j5", status: "running" } });
    });
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeSpeechmatics(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 10_000 });
    const deadline = Date.now() + 5000;
    while (server.requests.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    const abortedAt = Date.now();
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    // Cancelled during the wait between polls, not after it.
    expect(Date.now() - abortedAt).toBeLessThan(2000);
    expect(server.requests).toHaveLength(2);
  });

  it("gives up after the time limit while the job is still running", async () => {
    server = await fakeServer((req, res) => {
      if (req.method === "POST") return json(res, { id: "j6" }, 201);
      return json(res, { job: { id: "j6", status: "running" } });
    });
    const err = await transcribeSpeechmatics(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5, timeoutMs: 30 }).catch(
      (e: Error) => e,
    );
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/speechmatics.*timed out/);
  });
});

describe("gemini", () => {
  function reply(obj: unknown) {
    return { candidates: [{ content: { parts: [{ text: typeof obj === "string" ? obj : JSON.stringify(obj) }] } }] };
  }

  it("sends the audio inline with a JSON schema and validates the answer", async () => {
    server = await fakeServer((_req, res) =>
      json(res, reply({ language: "de", segments: [{ start: 0.5, end: 2, text: "Guten Tag." }, { start: "00:03", end: "0:04.5", text: "Wie geht's?" }] })),
    );
    const r = await transcribeGemini(await audioInput(5), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 2000, text: "Guten Tag." },
      { startMs: 3000, endMs: 4500, text: "Wie geht's?" },
    ]);
    expect(r.language).toBe("de");
    expect(r.engine).toBe("gemini:gemini-3.5-flash-lite");
    const [req] = server.requests;
    expect(req.url).toBe("/models/gemini-3.5-flash-lite:generateContent");
    expect(req.headers["x-goog-api-key"]).toBe(KEY);
    expect(req.url).not.toContain(KEY);
    const body = JSON.parse(req.body.toString());
    const audio = body.contents[0].parts[0].inline_data;
    expect(audio.mime_type).toBe("audio/wav");
    expect(Buffer.from(audio.data, "base64").length).toBe(44 + 5 * 32000);
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema.required).toEqual(["segments"]);
  });

  it("chunks long audio, offsets each piece and clamps times to the piece", async () => {
    let n = 0;
    server = await fakeServer((_req, res) => {
      n++;
      json(res, reply("```json\n" + JSON.stringify({ segments: [{ start: 1, end: 99, text: `part ${n}` }] }) + "\n```"));
    });
    const input = await audioInput(20, [{ startSec: 9, endSec: 11 }]);
    const r = await transcribeGemini(input, { apiKey: KEY, baseUrl: server.url, model: "gemini-x" }, { maxSec: 12, targetSec: 10 });
    expect(n).toBe(2);
    expect(r.segments).toEqual([
      { startMs: 1000, endMs: 10000, text: "part 1" },
      { startMs: 11000, endMs: 20000, text: "part 2" },
    ]);
  });

  it("rejects an answer that is not the transcript format", async () => {
    server = await fakeServer((_req, res) => json(res, reply({ words: [SECRET_TEXT] })));
    const err = await transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/gemini.*did not match/);
    expect((err as Error).message).not.toContain(SECRET_TEXT);
  });

  it("reports HTTP errors safely", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: SECRET_TEXT } }, 400));
    await expectSafeError(transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url }), "gemini", 400);
  });

  describe("timestamps", () => {
    /** The start time Gemini's answer parses to, or undefined when it is rejected. */
    function startOf(value: unknown): number | undefined {
      const r = GeminiTranscript.safeParse({ segments: [{ start: value, end: 0, text: "hi" }] });
      return r.success ? r.data.segments[0].start : undefined;
    }

    it("reads a number as seconds", () => {
      expect(startOf(12)).toBe(12);
      expect(startOf(0)).toBe(0);
      expect(startOf(4.25)).toBe(4.25);
    });

    it("reads plain seconds, a trailing s and surrounding spaces", () => {
      expect(startOf("12")).toBe(12);
      expect(startOf("12.5s")).toBe(12.5);
      expect(startOf(" 3 ")).toBe(3);
    });

    it("reads MM:SS and HH:MM:SS", () => {
      expect(startOf("1:02.5")).toBe(62.5);
      expect(startOf("01:00:00")).toBe(3600);
      expect(startOf("1:01:01.5")).toBe(3661.5);
    });

    it("rejects text", () => {
      expect(startOf("abc")).toBeUndefined();
    });

    it("rejects more than three parts", () => {
      expect(startOf("1:2:3:4")).toBeUndefined();
    });

    it("rejects a negative time", () => {
      expect(startOf(-1)).toBeUndefined();
      expect(startOf("-1")).toBeUndefined();
    });
  });

  it("says to check the base URL and model name on HTTP 404", async () => {
    server = await fakeServer((_req, res) => json(res, { error: { message: SECRET_TEXT } }, 404));
    const p = transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url, model: "gemini-typo" });
    await expectSafeError(p, "gemini", 404);
    expect(((await p.catch((e: Error) => e)) as Error).message).toMatch(/endpoint or model was not found, check the base URL and model name$/);
  });

  describe("time strings with an empty part", () => {
    const parse = (start: unknown) => GeminiTranscript.safeParse({ segments: [{ start, end: 2, text: "x" }] });

    // The Rust port (`seconds` in clipy-local-stt) rejects all of these; Number("") would read them as 0.
    for (const blank of ["", " ", "s", "1:", ":30", " : ", "1::5", "1: :5", "::"]) {
      it(`rejects ${JSON.stringify(blank)}`, () => {
        expect(parse(blank).success).toBe(false);
      });
    }

    it("still reads the valid forms", () => {
      const start = (v: unknown) => {
        const r = parse(v);
        return r.success ? r.data.segments[0].start : null;
      };
      expect(start(12)).toBe(12);
      expect(start("12.5s")).toBe(12.5);
      expect(start("1:02.5")).toBe(62.5);
      expect(start("01:00:00")).toBe(3600);
      expect(start(" 3 ")).toBe(3);
      expect(start("1: 05")).toBe(65);
    });
  });
});

describe("network failures", () => {
  it("names the provider when it cannot be reached", async () => {
    const closed = await fakeServer(() => undefined);
    await closed.close();
    const err = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: closed.url }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/^deepgram transcription failed: network error/);
  });

  it("stops when cancelled", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    const input = { ...(await audioInput(1)), signal: ac.signal };
    const p = transcribeElevenLabs(input, { apiKey: KEY, baseUrl: server.url });
    setTimeout(() => ac.abort(), 50);
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("timeouts", () => {
  it("gives up on a provider that never answers after the upload, without the key", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const err = await requestJson(
      "deepgram",
      `${server.url}/x`,
      { method: "POST", headers: { authorization: KEY, "content-type": "application/json" }, body: "{}" },
      undefined,
      undefined,
      { idleMs: 5_000, answerWaitMs: 200 },
    ).catch((e: Error) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/^deepgram transcription failed: no answer .* after the upload/);
    expect((err as Error).message).not.toContain(KEY);
  });

  it("waits longer than the idle limit for an answer once the upload has gone", async () => {
    server = await fakeServer(async (_req, res) => {
      await new Promise((r) => setTimeout(r, 600));
      json(res, { ok: true });
    });
    const r = await requestJson("elevenlabs", `${server.url}/x`, { method: "POST", body: "{}" }, undefined, undefined, { idleMs: 200, answerWaitMs: 5_000 });
    expect(r).toEqual({ ok: true });
  });

  it("gives up on an answer that stalls part way", async () => {
    server = await fakeServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.write('{"text":');
    });
    await expect(requestJson("openai-compatible", `${server.url}/x`, {}, undefined, undefined, { idleMs: 200 })).rejects.toThrow(/no progress/);
  });

  it("keeps a slow upload going while it moves, and sends the body intact", async () => {
    // A server that reads 64 KB every 25 ms (about 2.6 MB/s), paced by bytes rather than by
    // chunk so every OS reads at the same rate. 16 MB is larger than the socket buffers, so
    // most of the ~6 s is upload, and a full buffer never stalls the sender for a whole idle limit.
    const slow = createServer((req, res) => {
      let bytes = 0;
      let sincePause = 0;
      req.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        sincePause += chunk.length;
        if (sincePause < 64 * 1024) return;
        sincePause = 0;
        req.pause();
        setTimeout(() => req.resume(), 25);
      });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ bytes, type: req.headers["content-type"], length: req.headers["content-length"] }));
      });
    });
    await new Promise<void>((r) => slow.listen(0, "127.0.0.1", r));
    try {
      const { port } = slow.address() as AddressInfo;
      const audio = new Uint8Array(16 * 1024 * 1024).fill(3);
      const idleMs = 1500;
      const t0 = Date.now();
      const r = await requestJson<{ bytes: number; type: string; length: string }>(
        "assemblyai",
        `http://127.0.0.1:${port}/v2/upload`,
        { method: "POST", headers: { "content-type": "application/octet-stream" }, body: audio },
        undefined,
        undefined,
        { idleMs },
      );
      expect(Date.now() - t0).toBeGreaterThan(2 * idleMs);
      expect(r).toEqual({ bytes: audio.length, type: "application/octet-stream", length: String(audio.length) });
    } finally {
      await new Promise((r) => slow.close(r));
    }
  }, 30_000);

  it("still stops at once when the caller cancels", async () => {
    server = await fakeServer(() => new Promise(() => undefined));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await expect(requestJson("gemini", `${server.url}/x`, {}, ac.signal, undefined, { idleMs: 10_000 })).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("response safety", () => {
  it("never follows a redirect with the key", async () => {
    const other = await fakeServer((_req, res) => json(res, { text: "stolen" }));
    try {
      server = await fakeServer((_req, res) => {
        res.statusCode = 307;
        res.setHeader("location", `${other.url}/v1/speech-to-text`);
        res.end();
      });
      const err = await transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url }).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).not.toContain(KEY);
      expect(other.requests).toHaveLength(0);
    } finally {
      await other.close();
    }
  });

  it("refuses an answer over the size cap, declared or streamed", async () => {
    const big = JSON.stringify({ text: "x".repeat(4096) });
    server = await fakeServer((req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/declared") {
        res.setHeader("content-length", String(big.length));
        res.end(big);
      } else {
        // Chunked, so only the streamed count can catch it.
        res.write(big.slice(0, 2000));
        res.end(big.slice(2000));
      }
    });
    for (const path of ["/declared", "/streamed"]) {
      const err = await requestJson("deepgram", `${server.url}${path}`, {}, undefined, 1024).catch((e: Error) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).toMatch(/^deepgram transcription failed: the answer was larger than/);
    }
    // Under the cap the same answer parses.
    await expect(requestJson("deepgram", `${server.url}/streamed`, {}, undefined, 1024 * 1024)).resolves.toMatchObject({
      text: expect.any(String),
    });
  });
});

describe("retry on rate limits", () => {
  function limited(status: number, retryAfter?: string) {
    return (res: import("node:http").ServerResponse) => {
      res.statusCode = status;
      if (retryAfter !== undefined) res.setHeader("retry-after", retryAfter);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: SECRET_TEXT }));
    };
  }

  it("waits for Retry-After on a 429 and retries once", async () => {
    server = await fakeServer((_req, res) => (server!.requests.length === 1 ? limited(429, "1")(res) : json(res, { ok: true })));
    const t0 = Date.now();
    const r = await requestJson("deepgram", `${server.url}/x`, { method: "POST", headers: { authorization: KEY }, body: "{}" });
    expect(r).toEqual({ ok: true });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    expect(server.requests).toHaveLength(2);
    // The retried request is the same request, body included.
    expect(server.requests[1].body.toString()).toBe("{}");
    expect(server.requests[1].headers.authorization).toBe(KEY);
  });

  it("retries a 503 the same way, through a provider", async () => {
    server = await fakeServer((_req, res) =>
      server!.requests.length === 1 ? limited(503, "0")(res) : json(res, { results: { utterances: [{ start: 0, end: 1, transcript: "Hi." }] } }),
    );
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 1000, text: "Hi." }]);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1].body.length).toBe(44 + 32000);
  });

  it("gives up after the second 429 with the usual message", async () => {
    server = await fakeServer((_req, res) => limited(429, "0")(res));
    const p = transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    await expectSafeError(p, "elevenlabs", 429);
    await expect(p).rejects.toThrow("elevenlabs transcription failed (HTTP 429): rate limited, try again later");
    expect(server.requests).toHaveLength(2);
  });

  it("gives up after a 429 then a 503, with the second status", async () => {
    server = await fakeServer((_req, res) => limited(server!.requests.length === 1 ? 429 : 503, "0")(res));
    await expect(request("gemini", `${server.url}/x`, {})).rejects.toThrow("gemini transcription failed (HTTP 503)");
    expect(server.requests).toHaveLength(2);
  });

  it("does not retry other statuses", async () => {
    for (const status of [400, 401, 413, 500, 502]) {
      server = await fakeServer((_req, res) => limited(status, "0")(res));
      await expectSafeError(requestJson("deepgram", `${server.url}/x`, {}), "deepgram", status);
      expect(server.requests).toHaveLength(1);
      await server.close();
      server = null;
    }
  });

  it("caps a long Retry-After", async () => {
    server = await fakeServer((_req, res) => (server!.requests.length === 1 ? limited(429, "3600")(res) : json(res, { ok: true })));
    const t0 = Date.now();
    await expect(requestJson("deepgram", `${server.url}/x`, {}, undefined, undefined, { retryAfterCapMs: 200 })).resolves.toEqual({ ok: true });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(server.requests).toHaveLength(2);
  });

  it("stops the wait at once when cancelled", async () => {
    server = await fakeServer((_req, res) => limited(429, "30")(res));
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 100);
    await expect(requestJson("gemini", `${server.url}/x`, {}, ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(server.requests).toHaveLength(1);
  });

  it("does not time out while waiting to retry", async () => {
    server = await fakeServer((_req, res) => (server!.requests.length === 1 ? limited(429, "1")(res) : json(res, { ok: true })));
    await expect(requestJson("deepgram", `${server.url}/x`, {}, undefined, undefined, { idleMs: 300, answerWaitMs: 300 })).resolves.toEqual({ ok: true });
  });

  it("reads Retry-After as seconds or an HTTP date, capped", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const cap = 30_000;
    expect(retryAfterMs("5", now, cap)).toBe(5000);
    expect(retryAfterMs(" 0 ", now, cap)).toBe(0);
    expect(retryAfterMs("120", now, cap)).toBe(cap);
    expect(retryAfterMs("Thu, 01 Jan 2026 00:00:07 GMT", now, cap)).toBe(7000);
    expect(retryAfterMs("Wed, 31 Dec 2025 23:59:00 GMT", now, cap)).toBe(0);
    expect(retryAfterMs("Fri, 02 Jan 2026 00:00:00 GMT", now, cap)).toBe(cap);
    // Missing or unreadable: a short default wait.
    expect(retryAfterMs(null, now, cap)).toBe(1000);
    expect(retryAfterMs("soon", now, cap)).toBe(1000);
    expect(retryAfterMs("-3", now, cap)).toBe(1000);
    expect(retryAfterMs("1.5", now, cap)).toBe(1000);
  });
});

describe("languages written without spaces", () => {
  // "今日はいい天気です。" as word-level providers split it.
  const JA = [
    { text: "今日", start: 0.1, end: 0.5 },
    { text: "は", start: 0.5, end: 0.7 },
    { text: "いい", start: 0.7, end: 1.1 },
    { text: "天気", start: 1.1, end: 1.6 },
    { text: "です。", start: 1.6, end: 3.4 },
  ];
  const SENTENCE = "今日はいい天気です。";

  it("elevenlabs: joins Japanese words without spaces (no spacing entries come back)", async () => {
    server = await fakeServer((_req, res) => json(res, { language_code: "jpn", text: SENTENCE, words: JA.map((w) => ({ ...w, type: "word" })) }));
    const r = await transcribeElevenLabs(await audioInput(4), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 100, endMs: 3400, text: SENTENCE }]);
    expect(r.language).toBe("ja");
  });

  it("assemblyai: joins Japanese words without spaces", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      json(res, { id: "j", status: "completed", language_code: "ja", words: JA.map((w) => ({ text: w.text, start: w.start * 1000, end: w.end * 1000 })) });
    });
    const r = await transcribeAssemblyAI(await audioInput(4), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expect(r.segments).toEqual([{ startMs: 100, endMs: 3400, text: SENTENCE }]);
  });

  it("deepgram: joins Japanese words without spaces when there are no utterances", async () => {
    server = await fakeServer((_req, res) =>
      json(res, {
        results: { channels: [{ detected_language: "ja", alternatives: [{ words: JA.map((w) => ({ word: w.text.replace("。", ""), punctuated_word: w.text, start: w.start, end: w.end })) }] }] },
      }),
    );
    const r = await transcribeDeepgram(await audioInput(4), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 100, endMs: 3400, text: SENTENCE }]);
  });

  it("deepgram: keeps its own utterance text as it is", async () => {
    server = await fakeServer((_req, res) =>
      json(res, { results: { channels: [{ detected_language: "ja" }], utterances: [{ start: 0.1, end: 3.4, transcript: SENTENCE }] } }),
    );
    const r = await transcribeDeepgram(await audioInput(4), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 100, endMs: 3400, text: SENTENCE }]);
  });

  it("still joins English words with spaces when the language is unknown", async () => {
    server = await fakeServer((_req, res) =>
      json(res, { words: [{ text: "Good", start: 0, end: 0.4, type: "word" }, { text: "morning.", start: 0.4, end: 1, type: "word" }] }),
    );
    const r = await transcribeElevenLabs(await audioInput(2), { apiKey: KEY, baseUrl: server.url });
    expect(r.segments).toEqual([{ startMs: 0, endMs: 1000, text: "Good morning." }]);
  });
});

describe("language codes", () => {
  it.each([
    // OpenAI and Groq verbose_json: the language name, in either case.
    ["english", "en"],
    ["chinese", "zh"],
    ["English", "en"],
    ["haitian creole", "ht"],
    ["javanese", "jv"],
    ["mandarin", "zh"],
    // ISO 639-1, as Deepgram, Gemini and some self-hosted servers give it.
    ["en", "en"],
    [" DE ", "de"],
    // Regional forms (AssemblyAI en_us, de_ch; BCP 47 en-US).
    ["en_us", "en"],
    ["de_ch", "de"],
    ["pt-BR", "pt"],
    // ISO 639-3 and 639-2, as ElevenLabs gives them.
    ["eng", "en"],
    ["fra", "fr"],
    ["fre", "fr"],
    ["cmn", "zh"],
    ["zho", "zh"],
    ["ori", "or"],
    // No ISO 639-1 code exists: the three-letter code stays.
    ["yue", "yue"],
    ["cantonese", "yue"],
    ["haw", "haw"],
    ["fil", "fil"],
  ])("maps %j to %j", (value, code) => {
    expect(languageCode(value)).toBe(code);
  });

  it.each([undefined, null, "", "  ", "klingon", "e", "en us", "1234", "english!"])("leaves out %j", (value) => {
    expect(languageCode(value)).toBeUndefined();
  });

  async function openaiLanguage(language: string): Promise<string | undefined> {
    server = await fakeServer((_req, res) => json(res, { text: "hi", language, segments: [{ start: 0, end: 1, text: "hi" }] }));
    const r = await transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "whisper-1" });
    await server.close();
    server = null;
    return r.language;
  }

  it("openai-compatible: a language name becomes its ISO 639-1 code, an unknown one is left out", async () => {
    expect(await openaiLanguage("english")).toBe("en");
    expect(await openaiLanguage("chinese")).toBe("zh");
    expect(await openaiLanguage("not-a-language")).toBeUndefined();
  });

  it.runIf(hasFfmpeg)("transcribe() leaves the field out for an unknown language", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "not-a-language", segments: [{ start: 0, end: 1, text: "ok" }] }));
    const dir = tempDir();
    const media = join(dir, "tone.m4a");
    ff(["-f", "lavfi", "-i", "sine=duration=1", "-c:a", "aac", media]);
    const r = await transcribe(media, { kind: "openai-compatible", baseUrl: server.url, apiKey: KEY, model: "m" });
    expect(r).not.toHaveProperty("language");
  });

  it("elevenlabs: an ISO 639-3 code becomes ISO 639-1", async () => {
    for (const [value, code] of [["eng", "en"], ["spa", "es"], ["en", "en"], ["yue", "yue"]]) {
      server = await fakeServer((_req, res) => json(res, { language_code: value, words: [] }));
      expect((await transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url })).language).toBe(code);
      await server.close();
      server = null;
    }
  });

  it("assemblyai: a regional code loses its region", async () => {
    for (const [value, code] of [["en_us", "en"], ["de_ch", "de"], ["es", "es"], ["haw", "haw"]]) {
      server = await fakeServer((req, res) => {
        if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
        return json(res, { id: "t", status: "completed", language_code: value, words: [] });
      });
      expect((await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 })).language).toBe(code);
      await server.close();
      server = null;
    }
  });

  it("deepgram and gemini: ISO 639-1 stays, other forms are normalised", async () => {
    server = await fakeServer((_req, res) => json(res, { results: { channels: [{ detected_language: "pt-BR", alternatives: [{ transcript: "" }] }], utterances: [] } }));
    expect((await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url })).language).toBe("pt");
    await server.close();
    for (const [value, code] of [["de", "de"], ["EN", "en"], ["French", "fr"]]) {
      server = await fakeServer((_req, res) =>
        json(res, { candidates: [{ content: { parts: [{ text: JSON.stringify({ language: value, segments: [] }) }] } }] }),
      );
      expect((await transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url })).language).toBe(code);
      await server.close();
      server = null;
    }
  });
});

describe("upload progress", () => {
  /** Strictly increasing, inside (0, max]. */
  function expectRising(values: number[], max: number) {
    expect(values.length).toBeGreaterThanOrEqual(4);
    for (const [i, v] of values.entries()) {
      expect(v).toBeGreaterThan(i === 0 ? 0 : values[i - 1]);
      expect(v).toBeLessThanOrEqual(max);
    }
  }

  it("reports the bytes handed to the connection, slice by slice", async () => {
    server = await fakeServer((req, res) => json(res, { bytes: req.body.length }));
    const body = new Uint8Array(5 * 64 * 1024 + 100).fill(7);
    const seen: Array<[number, number]> = [];
    const r = await requestJson(
      "deepgram",
      `${server.url}/x`,
      { method: "POST", headers: { "content-type": "application/octet-stream" }, body },
      undefined,
      undefined,
      { onUpload: (sent, total) => seen.push([sent, total]) },
    );
    expect(r).toEqual({ bytes: body.length });
    expect(seen).toHaveLength(6);
    expectRising(
      seen.map(([sent]) => sent),
      body.length,
    );
    expect(seen.at(-1)).toEqual([body.length, body.length]);
    expect(seen.every(([, total]) => total === body.length)).toBe(true);
  });

  it("moves Deepgram's progress while uploading, before the answer", async () => {
    let atAnswer: number[] = [];
    const input = await audioInput(10);
    server = await fakeServer((_req, res) => {
      atAnswer = [...input.progress];
      json(res, { results: { utterances: [{ start: 0, end: 1, transcript: "Hi." }] } });
    });
    await transcribeDeepgram(input, { apiKey: KEY, baseUrl: server.url });
    expectRising(atAnswer, 0.9);
    expect(input.progress).toEqual([...atAnswer, 1]);
  });

  it("moves ElevenLabs' progress while uploading, before the answer", async () => {
    let atAnswer: number[] = [];
    const input = await audioInput(10);
    server = await fakeServer((_req, res) => {
      atAnswer = [...input.progress];
      json(res, { words: [{ text: "Hi.", start: 0, end: 1, type: "word" }] });
    });
    await transcribeElevenLabs(input, { apiKey: KEY, baseUrl: server.url });
    expectRising(atAnswer, 0.9);
    expect(input.progress).toEqual([...atAnswer, 1]);
  });

  it("moves AssemblyAI's progress to 0.2 over the upload, then polls up to 1", async () => {
    let atUploadAnswer: number[] = [];
    const input = await audioInput(10);
    let polls = 0;
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") {
        atUploadAnswer = [...input.progress];
        return json(res, { upload_url: "u" });
      }
      if (req.method === "POST") return json(res, { id: "t", status: "queued" });
      polls++;
      json(res, polls < 3 ? { id: "t", status: "processing" } : { id: "t", status: "completed", words: [{ text: "Hi.", start: 0, end: 900 }] });
    });
    await transcribeAssemblyAI(input, { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    expectRising(atUploadAnswer, 0.2);
    expect(input.progress.slice(0, atUploadAnswer.length)).toEqual(atUploadAnswer);
    expect(input.progress.at(-1)).toBe(1);
    // Never goes down over the whole run.
    for (let i = 1; i < input.progress.length; i++) expect(input.progress[i]).toBeGreaterThanOrEqual(input.progress[i - 1]);
  });
});

describe("a hosted piece that fails", () => {
  // 25 s of audio, a 10 s upload limit and silences at 7-8 and 16-17 s: three pieces.
  const SILENCES = [
    { startSec: 7, endSec: 8 },
    { startSec: 16, endSec: 17 },
  ];
  const LIMITS = { maxUploadBytes: 44 + 10 * 32000 };

  /** An OpenAI-compatible stub where `fail(n)` answers piece n (1-based) instead. */
  async function threePieces(fail: (n: number, res: import("node:http").ServerResponse) => boolean | Promise<boolean>) {
    server = await fakeServer(async (_req, res) => {
      const n = server!.requests.length;
      if (await fail(n, res)) return;
      json(res, { language: "en", segments: [{ start: 0.5, end: 1.5, text: `piece ${n}` }] });
    });
    const input = await audioInput(25, SILENCES);
    return { input, run: (signal?: AbortSignal) => transcribeOpenAICompatible({ ...input, signal }, { baseUrl: server!.url, apiKey: KEY, model: "m" }, LIMITS) };
  }

  it("keeps the other pieces and records a 500 as a gap", async () => {
    const { input, run } = await threePieces((n, res) => (n === 2 ? (json(res, { error: SECRET_TEXT }, 500), true) : false));
    const r = await run();
    expect(server!.requests).toHaveLength(3);
    expect(r.segments).toEqual([
      { startMs: 500, endMs: 1500, text: "piece 1" },
      { startMs: 17000, endMs: 18000, text: "piece 3" },
    ]);
    expect(r.gaps).toHaveLength(1);
    const [gap] = r.gaps;
    // Piece 2 is extracted from 7.5 s and owns the timeline up to the next cut.
    expect(gap.startMs).toBeGreaterThanOrEqual(7000);
    expect(gap.endMs).toBeLessThanOrEqual(17000);
    expect(gap.endMs).toBeGreaterThan(gap.startMs);
    expect(gap.reason).toBe("openai-compatible could not transcribe this part (HTTP 500)");
    expect(gap.reason).not.toContain(SECRET_TEXT);
    expect(r.language).toBe("en");
    expect(input.progress.at(-1)).toBe(1);
    expect(input.progress).toEqual([...input.progress].sort((a, b) => a - b));
  });

  it("records an answer cut off part way as a gap", async () => {
    const { run } = await threePieces((n, res) => {
      if (n !== 3) return false;
      res.setHeader("content-type", "application/json");
      res.write('{"segments":');
      setTimeout(() => res.destroy(), 20);
      return true;
    });
    const r = await run();
    expect(r.segments.map((s) => s.text)).toEqual(["piece 1", "piece 2"]);
    expect(r.gaps.map((g) => g.reason)).toEqual(["openai-compatible could not transcribe this part: the answer was cut off"]);
  });

  for (const status of [400, 401, 403, 404, 413]) {
    it(`rejects at once on a ${status} (a setting is wrong or the piece is too large)`, async () => {
      const { run } = await threePieces((n, res) => (n === 2 ? (json(res, { error: SECRET_TEXT }, status), true) : false));
      await expectSafeError(run(), "openai-compatible", status);
      expect(server!.requests).toHaveLength(2);
    });
  }

  it("rejects with the first error when every piece fails", async () => {
    const { run } = await threePieces((n, res) => (json(res, { error: SECRET_TEXT }, [500, 502, 504][n - 1]), true));
    await expectSafeError(run(), "openai-compatible", 500);
    expect(server!.requests).toHaveLength(3);
  });

  it("rejects with AbortError when cancelled mid-way, without a gap", async () => {
    const ac = new AbortController();
    const { run } = await threePieces((n) => {
      if (n !== 2) return false;
      setTimeout(() => ac.abort(), 20);
      return new Promise<boolean>(() => undefined);
    });
    await expect(run(ac.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(server!.requests).toHaveLength(2);
  });

  it("keeps Gemini's other pieces when one answer is not the transcript format", async () => {
    let n = 0;
    server = await fakeServer((_req, res) => {
      n++;
      const text = n === 2 ? JSON.stringify({ words: [SECRET_TEXT] }) : JSON.stringify({ segments: [{ start: 1, end: 2, text: `part ${n}` }] });
      json(res, { candidates: [{ content: { parts: [{ text }] } }] });
    });
    const input = await audioInput(30, [
      { startSec: 9, endSec: 11 },
      { startSec: 19, endSec: 21 },
    ]);
    const r = await transcribeGemini(input, { apiKey: KEY, baseUrl: server.url }, { maxSec: 12, targetSec: 10 });
    expect(n).toBe(3);
    expect(r.segments.map((s) => s.text)).toEqual(["part 1", "part 3"]);
    expect(r.gaps).toEqual([expect.objectContaining({ reason: "gemini could not transcribe this part: the answer did not match the transcript format" })]);
  });

  it.runIf(hasFfmpeg)("does the same through transcribe() for a long Gemini recording", async () => {
    server = await fakeServer((_req, res) =>
      server!.requests.length === 2
        ? json(res, { error: { message: SECRET_TEXT } }, 500)
        : json(res, { candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [{ start: 1, end: 2, text: "words" }] }) }] } }] }),
    );
    const dir = tempDir();
    const wav = join(dir, "long.wav");
    // 600 s of a steady tone: no silence, so no piece is skipped as silent.
    ff(["-f", "lavfi", "-i", "sine=frequency=440:duration=600", "-ar", "16000", "-ac", "1", wav]);
    const r = await transcribe(wav, { kind: "gemini", apiKey: KEY, baseUrl: server.url });
    const sent = server.requests.length;
    expect(sent).toBeGreaterThanOrEqual(3);
    expect(r.segments).toHaveLength(sent - 1);
    expect(r.gaps).toEqual([expect.objectContaining({ reason: "gemini could not transcribe this part (HTTP 500)" })]);
  }, 60_000);
});

describe("spoken language setting", () => {
  it("openai-compatible: sends the language form field only when set", async () => {
    server = await fakeServer((_req, res) => json(res, { text: "x" }));
    await transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "m" });
    await transcribeOpenAICompatible(await audioInput(1), { baseUrl: server.url, apiKey: KEY, model: "m", language: "ja" });
    const [without, withLang] = await Promise.all(server.requests.map(formData));
    expect(without.has("language")).toBe(false);
    expect(withLang.get("language")).toBe("ja");
  });

  it("deepgram: sends language instead of detect_language when set", async () => {
    server = await fakeServer((_req, res) => json(res, { results: { utterances: [{ start: 0, end: 1, transcript: "x" }] } }));
    await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    const r = await transcribeDeepgram(await audioInput(1), { apiKey: KEY, baseUrl: server.url, language: "de" });
    const [without, withLang] = server.requests.map((q) => new URL(q.url, "http://x").searchParams);
    expect(without.get("detect_language")).toBe("true");
    expect(without.has("language")).toBe(false);
    expect(withLang.get("language")).toBe("de");
    expect(withLang.has("detect_language")).toBe(false);
    // No detected_language comes back when the language is given: report the one asked for.
    expect(r.language).toBe("de");
  });

  it("assemblyai: sends language_code instead of language_detection when set", async () => {
    server = await fakeServer((req, res) => {
      if (req.url === "/v2/upload") return json(res, { upload_url: "u" });
      json(res, { id: "t", status: "completed", words: [] });
    });
    await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url }, { pollIntervalMs: 5 });
    const r = await transcribeAssemblyAI(await audioInput(1), { apiKey: KEY, baseUrl: server.url, language: "es" }, { pollIntervalMs: 5 });
    const creates = server.requests.filter((q) => q.url === "/v2/transcript").map((q) => JSON.parse(q.body.toString()));
    expect(creates[0]).toEqual({ audio_url: "u", language_detection: true });
    expect(creates[1]).toEqual({ audio_url: "u", language_code: "es" });
    expect(r.language).toBe("es");
  });

  it("elevenlabs: sends language_code only when set", async () => {
    server = await fakeServer((_req, res) => json(res, { words: [] }));
    await transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    await transcribeElevenLabs(await audioInput(1), { apiKey: KEY, baseUrl: server.url, language: "fr" });
    const [without, withLang] = await Promise.all(server.requests.map(formData));
    expect(without.has("language_code")).toBe(false);
    expect(withLang.get("language_code")).toBe("fr");
  });

  it("gemini: adds a line to the prompt only when set", async () => {
    server = await fakeServer((_req, res) => json(res, { candidates: [{ content: { parts: [{ text: JSON.stringify({ segments: [] }) }] } }] }));
    await transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url });
    const r = await transcribeGemini(await audioInput(1), { apiKey: KEY, baseUrl: server.url, language: "hi" });
    const [without, withLang] = server.requests.map((q) => JSON.parse(q.body.toString()).contents[0].parts[1].text as string);
    expect(without).not.toMatch(/ISO 639-1 code "/);
    expect(withLang.startsWith(without)).toBe(true);
    expect(withLang.slice(without.length)).toBe(' The speech is in the language with ISO 639-1 code "hi"; transcribe it in that language.');
    expect(r.language).toBe("hi");
  });

  it.runIf(hasFfmpeg)("passes the setting through transcribe()", async () => {
    server = await fakeServer((_req, res) => json(res, { language: "ja", segments: [{ start: 0, end: 1, text: "はい" }] }));
    const dir = tempDir();
    const media = join(dir, "tone.wav");
    ff(["-f", "lavfi", "-i", "sine=duration=2", media]);
    await transcribe(media, { kind: "openai-compatible", baseUrl: server.url, apiKey: KEY, model: "m", language: "ja" });
    expect((await formData(server.requests[0])).get("language")).toBe("ja");
  });
});
