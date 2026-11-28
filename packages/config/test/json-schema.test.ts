import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  MODEL_PRESETS,
  storedConfigJsonSchema,
  storedConfigSchema,
  TRANSCRIPTION_KINDS,
  type ModelPreset,
  type StoredModel,
  type StoredTranscription,
  type StoredTranscriptionKind,
} from "../src/schema.js";

const schemaFile = new URL("../config.schema.json", import.meta.url);
const checkedIn = () => JSON.parse(readFileSync(schemaFile, "utf8")) as Schema;

type Schema = { [keyword: string]: unknown };

/**
 * A JSON Schema check for just the keywords config.schema.json uses, so the
 * test needs no validator package. An unknown keyword fails, so a schema that
 * grows one cannot pass by being ignored. Returns the problems found.
 */
function validate(schema: Schema, value: unknown, at = "$"): string[] {
  const problems: string[] = [];
  const typeOf = (v: unknown) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v);
  for (const [keyword, rule] of Object.entries(schema)) {
    switch (keyword) {
      case "$schema":
      case "title":
      case "description":
        break;
      case "type":
        if (typeOf(value) !== rule) problems.push(`${at}: not ${String(rule)}`);
        break;
      case "const":
        if (value !== rule) problems.push(`${at}: not ${JSON.stringify(rule)}`);
        break;
      case "enum":
        if (!(rule as unknown[]).includes(value)) problems.push(`${at}: not one of the enum`);
        break;
      case "minLength":
        if (typeof value === "string" && value.length < (rule as number)) problems.push(`${at}: too short`);
        break;
      case "required":
        if (typeOf(value) === "object") {
          for (const key of rule as string[]) if (!(key in (value as object))) problems.push(`${at}: needs ${key}`);
        }
        break;
      case "properties":
        if (typeOf(value) === "object") {
          for (const [key, sub] of Object.entries(rule as Record<string, Schema>)) {
            if (key in (value as object)) problems.push(...validate(sub, (value as Record<string, unknown>)[key], `${at}.${key}`));
          }
        }
        break;
      case "additionalProperties":
        if (typeOf(value) === "object") {
          const known = Object.keys((schema.properties ?? {}) as object);
          for (const [key, sub] of Object.entries(value as Record<string, unknown>)) {
            if (known.includes(key)) continue;
            if (rule === false) problems.push(`${at}: unknown key ${key}`);
            else problems.push(...validate(rule as Schema, sub, `${at}.${key}`));
          }
        }
        break;
      case "anyOf":
      case "oneOf": {
        const matches = (rule as Schema[]).filter((sub) => validate(sub, value, at).length === 0).length;
        if (keyword === "anyOf" ? matches === 0 : matches !== 1) problems.push(`${at}: ${matches} branches of ${keyword} match`);
        break;
      }
      default:
        throw new Error(`The test's validator does not know the keyword "${keyword}" (at ${at}). Teach it before using it.`);
    }
  }
  return problems;
}

/** A small valid model for each preset. The Record type makes a new preset need an entry. */
const MODEL_EXAMPLES: Record<ModelPreset, StoredModel> = {
  openrouter: { preset: "openrouter", apiKey: "sk-or" },
  openai: { preset: "openai", apiKey: "sk" },
  gemini: { preset: "gemini", apiKey: "gk" },
  groq: { preset: "groq", apiKey: "gsk" },
  ollama: { preset: "ollama", model: "llama3.2" },
  lmstudio: { preset: "lmstudio", model: "qwen2.5" },
  custom: { preset: "custom", baseUrl: "https://llm.example.com/v1", model: "m" },
};

/** A small valid transcription for each kind. The Record type makes a new kind need an entry. */
const TRANSCRIPTION_EXAMPLES: Record<StoredTranscriptionKind, StoredTranscription> = {
  none: { kind: "none" },
  local: { kind: "local" },
  openai: { kind: "openai", apiKey: "sk" },
  groq: { kind: "groq", apiKey: "gsk" },
  "openai-compatible": { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "large-v3" },
  deepgram: { kind: "deepgram", apiKey: "dg" },
  assemblyai: { kind: "assemblyai", apiKey: "aai" },
  elevenlabs: { kind: "elevenlabs", apiKey: "el" },
  gemini: { kind: "gemini", apiKey: "gk" },
  revai: { kind: "revai", apiKey: "rev" },
};

/** Asserts that Zod and the checked-in file both accept, or both reject, each file. */
function expectAgreement(files: unknown[], valid: boolean) {
  for (const file of files) {
    expect(storedConfigSchema.safeParse(file).success, `Zod: ${JSON.stringify(file)}`).toBe(valid);
    expect(validate(checkedIn(), file).length === 0, `JSON Schema: ${JSON.stringify(file)}`).toBe(valid);
  }
}

/** The JSON example in the StoredConfig doc comment in schema.ts. */
function docExample(): unknown {
  const source = readFileSync(new URL("../src/schema.ts", import.meta.url), "utf8");
  const block = /```json\r?\n([\s\S]*?)```/.exec(source)?.[1];
  if (!block) throw new Error("no ```json example in schema.ts");
  return JSON.parse(block.replace(/^\s*\* ?/gm, ""));
}

describe("config.schema.json", () => {
  it("is up to date with the Zod schema", () => {
    expect(
      checkedIn(),
      "config.schema.json is stale: run `pnpm --filter @clipy/local-config run schema` and commit it",
    ).toEqual(storedConfigJsonSchema());
  });

  it("accepts the example in the StoredConfig doc comment", () => {
    const example = docExample();
    expect(storedConfigSchema.safeParse(example).success).toBe(true);
    expect(validate(checkedIn(), example)).toEqual([]);
  });

  it("accepts a $schema key at the top, which editors read", () => {
    const withSchema = { $schema: "./config.schema.json", version: 1, transcription: { kind: "none" } };
    expect(validate(checkedIn(), withSchema)).toEqual([]);
    expect(storedConfigSchema.safeParse(withSchema).success).toBe(true);
  });

  it("agrees with the Zod schema on valid and invalid files", () => {
    const files: unknown[] = [
      {},
      { version: 1, model: null },
      { model: { preset: "ollama", model: "llama3.2", baseUrl: "http://box:11434/v1" } },
      { model: { preset: "openai", apiKey: "sk" }, futureSetting: { a: 1 } },
      { transcription: { kind: "local" } },
      { transcription: { kind: "local", model: "multilingual" } },
      { transcription: { kind: "groq", apiKey: "gsk", model: "whisper-large-v3" } },
      { transcription: { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "large-v3" } },
      { transcription: { kind: "deepgram", apiKey: "dg", model: "nova-3" } },
      // Invalid:
      { version: 2 },
      { model: { preset: "anthropic", apiKey: "sk" } },
      { model: { preset: "openai", apikey: "sk" } },
      { model: { apiKey: "sk" } },
      { model: { preset: "openai", apiKey: "" } },
      { transcription: { kind: "whisper" } },
      { transcription: { kind: "local", model: "huge" } },
      { transcription: { kind: "openai" } },
      { transcription: { kind: "openai-compatible", baseUrl: "http://x/v1" } },
      { transcription: { kind: "none", model: "x" } },
      { transcription: { kind: "deepgram", apiKey: 5 } },
      [1, 2],
      "text",
    ];
    for (const file of files) {
      const zodOk = storedConfigSchema.safeParse(file).success;
      expect(validate(checkedIn(), file).length === 0, JSON.stringify(file)).toBe(zodOk);
    }
  });

  it("accepts every model preset and every transcription kind", () => {
    // Read the lists at run time too, since Vitest does not type-check.
    for (const preset of MODEL_PRESETS) expect(MODEL_EXAMPLES[preset], `no example for preset ${preset}`).toBeDefined();
    for (const kind of TRANSCRIPTION_KINDS) expect(TRANSCRIPTION_EXAMPLES[kind], `no example for kind ${kind}`).toBeDefined();

    expectAgreement(
      [
        ...MODEL_PRESETS.map((preset) => ({ model: MODEL_EXAMPLES[preset] })),
        ...TRANSCRIPTION_KINDS.map((kind) => ({ transcription: TRANSCRIPTION_EXAMPLES[kind] })),
      ],
      true,
    );
  });

  it("rejects unknown keys inside model and transcription", () => {
    expectAgreement(
      [
        { model: { preset: "openai", apiKey: "sk", baseURL: "https://api.example.com/v1" } },
        { model: { preset: "ollama", model: "llama3.2", Model: "llama3.2" } },
        { transcription: { kind: "local", modle: "multilingual" } },
        { transcription: { kind: "groq", apiKey: "gsk", apikey: "gsk" } },
        { transcription: { kind: "openai-compatible", baseURL: "http://x/v1", model: "m" } },
        { transcription: { kind: "revai", apiKey: "rev", language: "en" } },
      ],
      false,
    );
  });

  it("rejects blank strings and bad URLs", () => {
    // An empty string fails in both: the file has minLength 1.
    expectAgreement(
      [
        { model: { preset: "openai", apiKey: "" } },
        { model: { preset: "ollama", model: "" } },
        { transcription: { kind: "deepgram", apiKey: "" } },
        { transcription: { kind: "openai-compatible", baseUrl: "http://x/v1", model: "" } },
      ],
      false,
    );

    // Trimming and URL parsing are Zod only (see storedConfigJsonSchema), so
    // these are checked against Zod alone.
    const zodOnly: unknown[] = [
      { model: { preset: "openai", apiKey: "   " } },
      { model: { preset: "custom", baseUrl: "http://x/v1", model: " \t" } },
      { transcription: { kind: "revai", apiKey: "  " } },
      { model: { preset: "custom", baseUrl: "not-a-url", model: "m" } },
      { model: { preset: "custom", baseUrl: "ftp://example.com/v1", model: "m" } },
      { model: { preset: "ollama", baseUrl: "http://", model: "m" } },
      { model: { preset: "custom", baseUrl: "   ", model: "m" } },
      { transcription: { kind: "openai-compatible", baseUrl: "file:///tmp/stt", model: "m" } },
      { transcription: { kind: "openai-compatible", baseUrl: "localhost:8000/v1", model: "m" } },
    ];
    for (const file of zodOnly) expect(storedConfigSchema.safeParse(file).success, JSON.stringify(file)).toBe(false);
  });

  it("keeps unknown top-level keys, as Zod does", () => {
    const file = { version: 1, futureSetting: { a: 1 }, theme: "dark", transcription: { kind: "none" } };
    const parsed = storedConfigSchema.safeParse(file);
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual(file);
    expect(checkedIn().additionalProperties).toEqual({});
    expect(validate(checkedIn(), file)).toEqual([]);
  });
});
