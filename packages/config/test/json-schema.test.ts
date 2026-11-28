import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { storedConfigJsonSchema, storedConfigSchema } from "../src/schema.js";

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
});
