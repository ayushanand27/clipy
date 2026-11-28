import { z } from "zod";

export const MODEL_PRESETS = ["openrouter", "openai", "gemini", "groq", "mistral", "ollama", "lmstudio", "custom"] as const;
export type ModelPreset = (typeof MODEL_PRESETS)[number];

export const LOCAL_TRANSCRIPTION_MODELS = ["english-fast", "multilingual"] as const;
export type LocalTranscriptionModel = (typeof LOCAL_TRANSCRIPTION_MODELS)[number];

/** Hosted transcription services that take only a key (and optionally a model). */
export const KEYED_TRANSCRIPTION_KINDS = ["deepgram", "assemblyai", "elevenlabs", "gemini", "speechmatics"] as const;

/** Every value `transcription.kind` and `CLIPY_TRANSCRIBE` accept. */
export const TRANSCRIPTION_KINDS = [
  "none",
  "local",
  "openai",
  "groq",
  "openai-compatible",
  ...KEYED_TRANSCRIPTION_KINDS,
] as const;
export type StoredTranscriptionKind = (typeof TRANSCRIPTION_KINDS)[number];

/** The model provider as saved in the file. */
export interface StoredModel {
  /** Which provider. `custom` is any other OpenAI-compatible endpoint. */
  preset: ModelPreset;
  /** Required for openrouter, openai, gemini, groq and mistral. */
  apiKey?: string;
  /** Defaults per preset; required for ollama, lmstudio and custom. */
  model?: string;
  /** Required for custom. For a preset, replaces its URL (for example Ollama on another host). */
  baseUrl?: string;
}

/**
 * Transcription as saved in the file. `openai` and `groq` are shorthands for
 * their OpenAI-compatible endpoints and default models.
 */
export type StoredTranscription =
  | { kind: "none" }
  | { kind: "local"; model?: LocalTranscriptionModel; language?: string }
  | { kind: "openai" | "groq"; apiKey: string; model?: string; language?: string }
  | { kind: "openai-compatible"; baseUrl: string; apiKey?: string; model: string; language?: string }
  | { kind: (typeof KEYED_TRANSCRIPTION_KINDS)[number]; apiKey: string; model?: string; language?: string };

/**
 * ISO 639-1 codes, the values `transcription.language` and
 * `CLIPY_TRANSCRIBE_LANGUAGE` accept. Absent: every engine detects the
 * language itself, as before the setting existed.
 */
export const LANGUAGE_CODES: ReadonlySet<string> = new Set(
  (
    "aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ee el en eo es et eu " +
    "fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ik io is it iu ja jv ka kg ki kj kk kl km " +
    "kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi mk ml mn mr ms mt my na nb nd ne ng nl nn no nr nv ny oc oj om " +
    "or os pa pi pl ps pt qu rm rn ro ru rw sa sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr " +
    "ts tt tw ty ug uk ur uz ve vi vo wa wo xh yi yo za zh zu"
  ).split(" "),
);

export const LANGUAGE_MESSAGE = "must be a two-letter ISO 639-1 language code, such as en or ja";

/** A language code as typed, trimmed and lower-cased, or null when it is not an ISO 639-1 code. */
export function normalizeLanguage(value: string): string | null {
  const code = value.trim().toLowerCase();
  return LANGUAGE_CODES.has(code) ? code : null;
}

/**
 * The settings file (`config.json`, mode 0600). Every field is optional; a
 * missing file means all defaults. Example:
 *
 * ```json
 * {
 *   "version": 1,
 *   "model": { "preset": "openrouter", "apiKey": "sk-or-..." },
 *   "transcription": { "kind": "local", "model": "english-fast" }
 * }
 * ```
 *
 * - `model`: the provider that reads the transcript for spoken cues. Absent or
 *   null means rules only, and nothing leaves the machine.
 * - `transcription`: how recordings are transcribed. Defaults to the local
 *   "English, fast" model.
 *
 * Unknown top-level keys are kept, so a newer version's settings survive a
 * save from an older one. Inside `model` and `transcription` unknown keys are
 * errors, which catches typos such as `apikey`.
 *
 * `packages/config/config.schema.json` describes this file as a JSON Schema.
 * To have an editor (VS Code, JetBrains, ...) complete and check it, add a
 * top-level `"$schema"` key with the URL of that file, for example
 * `"$schema": "file:///path/to/clipy/packages/config/config.schema.json"`.
 * It is an unknown top-level key, so loading ignores it and saving keeps it.
 */
export interface StoredConfig {
  version?: 1;
  model?: StoredModel | null;
  transcription?: StoredTranscription;
}

const HTTP_URL_MESSAGE = "must be an http:// or https:// URL";

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

const nonEmpty = z.string().trim().min(1, "must not be empty");
const httpUrl = z.string().trim().refine(isHttpUrl, HTTP_URL_MESSAGE);

// The descriptions below end up in config.schema.json, where editors show them.
const storedModelSchema = z
  .strictObject({
    preset: z.enum(MODEL_PRESETS).describe("Which provider. custom is any other OpenAI-compatible endpoint."),
    apiKey: nonEmpty.optional().describe("Required for openrouter, openai, gemini and groq."),
    model: nonEmpty.optional().describe("Defaults per preset; required for ollama, lmstudio and custom."),
    baseUrl: httpUrl
      .optional()
      .describe("An http:// or https:// URL. Required for custom. For a preset, replaces its URL (for example Ollama on another host)."),
  })
  .describe("The provider that reads the transcript for spoken cues. null means rules only, and nothing leaves the machine.");

const language = z
  .string({ error: LANGUAGE_MESSAGE })
  .refine((v) => normalizeLanguage(v) !== null, LANGUAGE_MESSAGE)
  .transform((v) => normalizeLanguage(v) as string);

const storedTranscriptionSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("none") }),
    z.strictObject({ kind: z.literal("local"), model: z.enum(LOCAL_TRANSCRIPTION_MODELS).optional(), language: language.optional() }),
    z.strictObject({ kind: z.enum(["openai", "groq"]), apiKey: nonEmpty, model: nonEmpty.optional(), language: language.optional() }),
    z.strictObject({ kind: z.literal("openai-compatible"), baseUrl: httpUrl, apiKey: nonEmpty.optional(), model: nonEmpty, language: language.optional() }),
    z.strictObject({ kind: z.enum(KEYED_TRANSCRIPTION_KINDS), apiKey: nonEmpty, model: nonEmpty.optional(), language: language.optional() }),
  ])
  .describe('How recordings are transcribed. Defaults to the local "English, fast" model. openai and groq are shorthands for their OpenAI-compatible endpoints.');

export const storedConfigSchema = z
  .looseObject({
    version: z.literal(1).optional(),
    model: storedModelSchema.nullable().optional(),
    transcription: storedTranscriptionSchema.optional(),
  })
  .meta({ title: "Clipy local edition settings (config.json)" });

/**
 * `storedConfigSchema` as a JSON Schema (draft-07, which most editors
 * support), the input form: what a person may write in the file. It is
 * checked in as `config.schema.json`; after changing the schema, run
 * `pnpm --filter @clipy/local-config run schema` to write it again, and a
 * test fails until you do. Checks that JSON Schema cannot express (trimming,
 * URL parsing) stay in Zod only, so the file is a little looser than
 * `loadConfig`.
 */
export function storedConfigJsonSchema(): Record<string, unknown> {
  return z.toJSONSchema(storedConfigSchema, { target: "draft-07", io: "input" });
}

/**
 * One line per problem, naming the field. Zod issues here never carry the
 * input value, so a key in the file cannot end up in the message.
 */
export function describeIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.map(String);
      let message = issue.message;
      if (issue.code === "invalid_union" && "discriminator" in issue && typeof issue.discriminator === "string") {
        if (path[path.length - 1] !== issue.discriminator) path.push(issue.discriminator);
        message = `must be one of ${TRANSCRIPTION_KINDS.join(", ")}`;
      }
      const field = path.length ? `"${path.join(".")}"` : "the file";
      return path.length ? `${field}: ${message}` : `${field} must contain a JSON object`;
    })
    .join("; ");
}
