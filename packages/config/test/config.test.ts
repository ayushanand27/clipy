import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  configPath,
  loadConfig,
  presetProvider,
  saveConfig,
  type ModelPreset,
  type StoredTranscription,
} from "../src/index.js";

let dir: string;
let file: string;
/** An env that points only at the temp config file, so the real one is never read. */
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "clipy-local-config-"));
  file = join(dir, "nested", "config.json");
  env = { CLIPY_LOCAL_CONFIG: file };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeConfig(value: unknown) {
  saveConfig({}, env); // creates the directory
  writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
}

function errorOf(fn: () => unknown): ConfigError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError");
}

describe("configPath", () => {
  it("uses XDG_CONFIG_HOME on Linux, else ~/.config", () => {
    expect(configPath({ HOME: "/home/ana", XDG_CONFIG_HOME: "/xdg" }, "linux")).toBe("/xdg/clipy-local/config.json");
    expect(configPath({ HOME: "/home/ana" }, "linux")).toBe("/home/ana/.config/clipy-local/config.json");
    // The XDG spec says to ignore a relative value.
    expect(configPath({ HOME: "/home/ana", XDG_CONFIG_HOME: "rel" }, "linux")).toBe("/home/ana/.config/clipy-local/config.json");
  });

  it("uses Application Support on macOS", () => {
    expect(configPath({ HOME: "/Users/ana", XDG_CONFIG_HOME: "/xdg" }, "darwin")).toBe(
      "/Users/ana/Library/Application Support/clipy-local/config.json",
    );
  });

  it("uses %APPDATA% on Windows", () => {
    expect(configPath({ APPDATA: "C:\\Users\\ana\\AppData\\Roaming" }, "win32")).toBe(
      "C:\\Users\\ana\\AppData\\Roaming\\clipy-local\\config.json",
    );
    expect(configPath({ USERPROFILE: "C:\\Users\\ana" }, "win32")).toBe(
      "C:\\Users\\ana\\AppData\\Roaming\\clipy-local\\config.json",
    );
  });

  it("lets CLIPY_LOCAL_CONFIG override every platform", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      expect(configPath({ HOME: "/h", APPDATA: "C:\\a", CLIPY_LOCAL_CONFIG: "/tmp/c.json" }, platform)).toBe("/tmp/c.json");
    }
  });
});

describe("loadConfig defaults", () => {
  it("gives rules only and local English transcription when there is no file", () => {
    expect(loadConfig(env)).toEqual({
      model: null,
      modelPreset: null,
      transcription: { kind: "local", model: "english-fast" },
      telemetry: false,
    });
  });

  it("keeps telemetry off whatever the file says", () => {
    writeConfig({ telemetry: true });
    expect(loadConfig(env).telemetry).toBe(false);
  });
});

describe("presets", () => {
  const cases: Array<[ModelPreset, string, string]> = [
    ["openrouter", "https://openrouter.ai/api/v1", "google/gemini-3.1-flash-lite"],
    ["openai", "https://api.openai.com/v1", "gpt-4.1-mini"],
    ["gemini", "https://generativelanguage.googleapis.com/v1beta/openai", "gemini-2.5-flash"],
    ["groq", "https://api.groq.com/openai/v1", "llama-3.3-70b-versatile"],
    ["mistral", "https://api.mistral.ai/v1", "mistral-small-latest"],
  ];
  it.each(cases)("%s has its base URL and default model", (preset, baseUrl, model) => {
    expect(presetProvider(preset, "k")).toMatchObject({ baseUrl, model, apiKey: "k" });
    expect(presetProvider(preset, "k", "other/model").model).toBe("other/model");
  });

  it("needs a key for Mistral, from the file or CLIPY_MODEL_API_KEY", () => {
    expect(errorOf(() => presetProvider("mistral")).message).toMatch(/Mistral needs an API key/);
    const config = loadConfig({ CLIPY_LOCAL_CONFIG: join(dir, "absent.json"), CLIPY_MODEL_PROVIDER: "mistral", CLIPY_MODEL_API_KEY: "ms-env" });
    expect(config.modelPreset).toBe("mistral");
    expect(config.model).toEqual({ baseUrl: "https://api.mistral.ai/v1", apiKey: "ms-env", model: "mistral-small-latest" });
  });

  it("sends OpenRouter's attribution headers", () => {
    expect(presetProvider("openrouter", "k").headers).toEqual({ "HTTP-Referer": "https://clipy.online", "X-Title": "Clipy" });
    expect(presetProvider("openai", "k").headers).toBeUndefined();
  });

  it("runs Ollama and LM Studio locally with no key, but needs a model", () => {
    expect(presetProvider("ollama", undefined, "llama3.2")).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "llama3.2" });
    expect(presetProvider("lmstudio", undefined, "qwen")).toEqual({ baseUrl: "http://127.0.0.1:1234/v1", model: "qwen" });
    expect(errorOf(() => presetProvider("ollama")).message).toMatch(/Ollama needs a model name.*CLIPY_MODEL/);
    expect(errorOf(() => presetProvider("lmstudio")).message).toMatch(/LM Studio needs a model name/);
  });

  it("needs a key for hosted providers and a URL for custom", () => {
    expect(errorOf(() => presetProvider("openai")).message).toMatch(/OpenAI needs an API key.*CLIPY_MODEL_API_KEY/);
    expect(errorOf(() => presetProvider("custom", undefined, "m")).message).toMatch(/needs a base URL/);
    expect(presetProvider("custom", undefined, "m", "http://box:8080/v1")).toEqual({ baseUrl: "http://box:8080/v1", model: "m" });
  });

  it("reports a missing Ollama model from the file with the file's path", () => {
    writeConfig({ model: { preset: "ollama" } });
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toMatch(/Ollama needs a model name/);
    expect(error.message).toContain(file);
  });
});

describe("env vars override the file", () => {
  beforeEach(() => {
    saveConfig(
      {
        model: { preset: "openai", apiKey: "sk-file", model: "gpt-file" },
        transcription: { kind: "deepgram", apiKey: "dg-file" },
      },
      env,
    );
  });

  it("uses the file when no env var is set", () => {
    const config = loadConfig(env);
    expect(config.modelPreset).toBe("openai");
    expect(config.model).toEqual({ baseUrl: "https://api.openai.com/v1", apiKey: "sk-file", model: "gpt-file" });
    expect(config.transcription).toEqual({ kind: "deepgram", apiKey: "dg-file" });
  });

  it("overrides single fields for the same provider", () => {
    const config = loadConfig({ ...env, CLIPY_MODEL: "gpt-env", CLIPY_MODEL_API_KEY: "sk-env", CLIPY_TRANSCRIBE_MODEL: "nova-3" });
    expect(config.model).toMatchObject({ apiKey: "sk-env", model: "gpt-env" });
    expect(config.transcription).toEqual({ kind: "deepgram", apiKey: "dg-file", model: "nova-3" });
  });

  it("ignores empty env vars", () => {
    expect(loadConfig({ ...env, CLIPY_MODEL: "", CLIPY_MODEL_PROVIDER: "  " }).model?.model).toBe("gpt-file");
  });

  it("never sends the saved key to another provider", () => {
    expect(errorOf(() => loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "groq" })).message).toMatch(/Groq needs an API key/);
    const groq = loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "groq", CLIPY_MODEL_API_KEY: "gsk-env" });
    expect(groq.modelPreset).toBe("groq");
    expect(groq.model).toEqual({ baseUrl: "https://api.groq.com/openai/v1", apiKey: "gsk-env", model: "llama-3.3-70b-versatile" });
  });

  it("never sends the saved key to another base URL", () => {
    const moved = { ...env, CLIPY_MODEL_BASE_URL: "http://elsewhere:9000/v1" };
    expect(errorOf(() => loadConfig(moved)).message).toMatch(/OpenAI needs an API key/);
    expect(loadConfig({ ...moved, CLIPY_MODEL_API_KEY: "sk-env" }).model).toEqual({
      baseUrl: "http://elsewhere:9000/v1",
      apiKey: "sk-env",
      model: "gpt-file",
    });
    // The same URL as the preset keeps the saved key.
    expect(loadConfig({ ...env, CLIPY_MODEL_BASE_URL: "https://api.openai.com/v1/" }).model?.apiKey).toBe("sk-file");
  });

  it("switches to a local provider with no key", () => {
    const config = loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "ollama", CLIPY_MODEL: "llama3.2" });
    expect(config.model).toEqual({ baseUrl: "http://127.0.0.1:11434/v1", model: "llama3.2" });
  });

  it("switches transcription and drops the saved key", () => {
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE: "assemblyai" })).message).toMatch(
      /assemblyai needs an API key.*CLIPY_TRANSCRIBE_API_KEY/,
    );
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "local" }).transcription).toEqual({ kind: "local", model: "english-fast" });
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "none" }).transcription).toEqual({ kind: "none" });
  });

  it("accepts Speechmatics with a key, from the file or from env vars", () => {
    saveConfig({ transcription: { kind: "speechmatics", apiKey: "sm-file", model: "enhanced" } }, env);
    expect(loadConfig(env).transcription).toEqual({ kind: "speechmatics", apiKey: "sm-file", model: "enhanced" });
    const empty = { CLIPY_LOCAL_CONFIG: join(dir, "absent.json") };
    expect(loadConfig({ ...empty, CLIPY_TRANSCRIBE: "speechmatics", CLIPY_TRANSCRIBE_API_KEY: "sm-env" }).transcription).toEqual({
      kind: "speechmatics",
      apiKey: "sm-env",
    });
    expect(errorOf(() => loadConfig({ ...empty, CLIPY_TRANSCRIBE: "speechmatics" })).message).toMatch(
      /speechmatics needs an API key.*CLIPY_TRANSCRIBE_API_KEY/,
    );
  });

  it("rejects unknown names in env vars", () => {
    expect(errorOf(() => loadConfig({ ...env, CLIPY_MODEL_PROVIDER: "anthropic" })).message).toMatch(
      /CLIPY_MODEL_PROVIDER must be one of openrouter, openai/,
    );
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE: "whisper" })).message).toMatch(/CLIPY_TRANSCRIBE must be one of/);
  });

  it("defaults to OpenRouter when only a key is given", () => {
    const config = loadConfig({ CLIPY_LOCAL_CONFIG: join(dir, "absent.json"), CLIPY_MODEL_API_KEY: "sk-or" });
    expect(config.modelPreset).toBe("openrouter");
    expect(config.model?.model).toBe("google/gemini-3.1-flash-lite");
  });
});

describe("transcription presets", () => {
  it("maps OpenAI and Groq to their OpenAI-compatible endpoints", () => {
    const empty = { CLIPY_LOCAL_CONFIG: join(dir, "absent.json") };
    expect(loadConfig({ ...empty, CLIPY_TRANSCRIBE: "openai", CLIPY_TRANSCRIBE_API_KEY: "sk" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "sk",
      model: "whisper-1",
    });
    expect(loadConfig({ ...empty, CLIPY_TRANSCRIBE: "groq", CLIPY_TRANSCRIBE_API_KEY: "gsk" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "https://api.groq.com/openai/v1",
      apiKey: "gsk",
      model: "whisper-large-v3-turbo",
    });
  });

  it("refuses a base URL for a keyed provider, without showing the key", () => {
    const key = "dg-secret-123";
    for (const kind of ["deepgram", "assemblyai", "elevenlabs", "gemini"]) {
      const error = errorOf(() =>
        loadConfig({
          CLIPY_LOCAL_CONFIG: join(dir, "absent.json"),
          CLIPY_TRANSCRIBE: kind,
          CLIPY_TRANSCRIBE_API_KEY: key,
          CLIPY_TRANSCRIBE_BASE_URL: "http://127.0.0.1:8000/v1",
        }),
      );
      expect(error.message).toContain("CLIPY_TRANSCRIBE_BASE_URL");
      expect(error.message).toMatch(/only applies to OpenAI-compatible transcription/);
      expect(error.message).toContain(`not ${kind}`);
      expect(error.message).not.toContain(key);
      expect(error.stack ?? "").not.toContain(key);
    }
  });

  it("takes a custom OpenAI-compatible server, which may need no key", () => {
    saveConfig({ transcription: { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "large-v3" } }, env);
    expect(loadConfig(env).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "",
      model: "large-v3",
    });
  });

  it("drops the saved transcription key when the base URL moves", () => {
    saveConfig({ transcription: { kind: "openai", apiKey: "sk-file" } }, env);
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE_BASE_URL: "https://api.openai.com/v1" }).transcription).toMatchObject({
      apiKey: "sk-file",
      model: "whisper-1",
    });
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE_BASE_URL: "http://127.0.0.1:8000/v1", CLIPY_TRANSCRIBE_MODEL: "large-v3" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "",
      model: "large-v3",
    });
  });

  it("refuses a base URL when the saved kind is not OpenAI-compatible", () => {
    const moved = { ...env, CLIPY_TRANSCRIBE_BASE_URL: "http://localhost:8000/v1" };
    saveConfig({ transcription: { kind: "deepgram", apiKey: "dg-secret-123", model: "nova-3" } }, env);
    const error = errorOf(() => loadConfig(moved));
    expect(error.message).toMatch(/CLIPY_TRANSCRIBE_BASE_URL only applies to OpenAI-compatible transcription, not deepgram/);
    expect(error.message).toContain("CLIPY_TRANSCRIBE=openai-compatible");
    expect(error.message).toContain(file);
    expect(error.message).not.toContain("dg-secret-123");
    expect(error.message).not.toContain("nova-3");

    const saved: StoredTranscription[] = [
      { kind: "local", model: "multilingual" },
      { kind: "none" },
      { kind: "assemblyai", apiKey: "aai-secret-123" },
      { kind: "elevenlabs", apiKey: "el-secret-123" },
      { kind: "gemini", apiKey: "gm-secret-123" },
    ];
    for (const transcription of saved) {
      saveConfig({ transcription }, env);
      const message = errorOf(() => loadConfig(moved)).message;
      expect(message).toContain(`not ${transcription.kind}`);
      expect(message).not.toMatch(/secret-123/);
    }
  });

  it("switches a saved keyed provider to a base URL only when CLIPY_TRANSCRIBE says so", () => {
    saveConfig({ transcription: { kind: "deepgram", apiKey: "dg-secret-123", model: "nova-3" } }, env);
    const moved = { ...env, CLIPY_TRANSCRIBE: "openai-compatible", CLIPY_TRANSCRIBE_BASE_URL: "http://localhost:8000/v1" };
    // The saved key and model belong to Deepgram and are not carried over.
    expect(errorOf(() => loadConfig(moved)).message).toMatch(/needs a model name/);
    expect(loadConfig({ ...moved, CLIPY_TRANSCRIBE_MODEL: "large-v3" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "http://localhost:8000/v1",
      apiKey: "",
      model: "large-v3",
    });
  });

  it("takes a base URL alone when no transcription is saved, without the default local model", () => {
    const empty = { CLIPY_LOCAL_CONFIG: join(dir, "absent.json"), CLIPY_TRANSCRIBE_BASE_URL: "http://localhost:8000/v1" };
    expect(errorOf(() => loadConfig(empty)).message).toMatch(/needs a model name.*CLIPY_TRANSCRIBE_MODEL/);
    expect(loadConfig({ ...empty, CLIPY_TRANSCRIBE_MODEL: "large-v3" }).transcription).toEqual({
      kind: "openai-compatible",
      baseUrl: "http://localhost:8000/v1",
      apiKey: "",
      model: "large-v3",
    });
  });

  it("picks the multilingual local model", () => {
    saveConfig({ transcription: { kind: "local", model: "multilingual" } }, env);
    expect(loadConfig(env).transcription).toEqual({ kind: "local", model: "multilingual" });
    expect(errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_MODEL: "huge" })).message).toMatch(/english-fast, multilingual/);
  });
});

describe("a transcription key or model without CLIPY_TRANSCRIBE", () => {
  const key = "sk-transcribe-secret-123";
  const noFile = () => ({ CLIPY_LOCAL_CONFIG: join(dir, "absent.json") });

  it("refuses a key alone instead of dropping it", () => {
    const message = errorOf(() => loadConfig({ ...noFile(), CLIPY_TRANSCRIBE_API_KEY: key })).message;
    expect(message).toMatch(/CLIPY_TRANSCRIBE_API_KEY is set, but transcription is local \(the default\)/);
    expect(message).toMatch(/Set CLIPY_TRANSCRIBE to the provider it is for \(openai, groq, openai-compatible, deepgram/);
    expect(message).not.toContain(key);
  });

  it("refuses a hosted model name alone, naming CLIPY_TRANSCRIBE", () => {
    const message = errorOf(() => loadConfig({ ...noFile(), CLIPY_TRANSCRIBE_MODEL: "whisper-1" })).message;
    expect(message).toMatch(/CLIPY_TRANSCRIBE_MODEL must be a local model \(english-fast, multilingual\)/);
    expect(message).toMatch(/set CLIPY_TRANSCRIBE to its provider/);
  });

  it("still takes a local model name alone", () => {
    expect(loadConfig({ ...noFile(), CLIPY_TRANSCRIBE_MODEL: "multilingual" }).transcription).toEqual({
      kind: "local",
      model: "multilingual",
    });
  });

  it("refuses a key or a hosted model with a saved local setting", () => {
    saveConfig({ transcription: { kind: "local", model: "multilingual" } }, env);
    const keyed = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_API_KEY: key })).message;
    expect(keyed).toMatch(/CLIPY_TRANSCRIBE_API_KEY is set, but transcription is local/);
    expect(keyed).toContain(file);
    expect(keyed).not.toContain(key);
    const model = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_MODEL: "whisper-1" })).message;
    expect(model).toMatch(/CLIPY_TRANSCRIBE_MODEL must be a local model.*CLIPY_TRANSCRIBE to its provider/);
    expect(model).toContain(file);
  });

  it("refuses a key or a model with a saved none", () => {
    saveConfig({ transcription: { kind: "none" } }, env);
    const cases: NodeJS.ProcessEnv[] = [
      { CLIPY_TRANSCRIBE_API_KEY: key },
      { CLIPY_TRANSCRIBE_MODEL: "whisper-1" },
      { CLIPY_TRANSCRIBE_MODEL: "multilingual" },
      { CLIPY_TRANSCRIBE_API_KEY: key, CLIPY_TRANSCRIBE_MODEL: "whisper-1" },
    ];
    for (const extra of cases) {
      const message = errorOf(() => loadConfig({ ...env, ...extra })).message;
      expect(message).toMatch(/is set, but transcription is off/);
      expect(message).toContain("CLIPY_TRANSCRIBE to");
      expect(message).toContain(file);
      expect(message).not.toContain(key);
    }
    // A local model name with transcription off points at CLIPY_TRANSCRIBE=local, not at a provider.
    const local = errorOf(() => loadConfig({ ...env, CLIPY_TRANSCRIBE_MODEL: "multilingual" })).message;
    expect(local).toMatch(/Set CLIPY_TRANSCRIBE to local\.$/);
  });

  it("uses the key once CLIPY_TRANSCRIBE names the provider", () => {
    saveConfig({ transcription: { kind: "none" } }, env);
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "deepgram", CLIPY_TRANSCRIBE_API_KEY: key }).transcription).toEqual({
      kind: "deepgram",
      apiKey: key,
    });
  });

  it("keeps an explicit CLIPY_TRANSCRIBE=none or local, which turns hosted transcription off", () => {
    const off = { ...noFile(), CLIPY_TRANSCRIBE_API_KEY: key, CLIPY_TRANSCRIBE_MODEL: "whisper-1" };
    expect(loadConfig({ ...off, CLIPY_TRANSCRIBE: "none" }).transcription).toEqual({ kind: "none" });
    expect(loadConfig({ ...noFile(), CLIPY_TRANSCRIBE: "local", CLIPY_TRANSCRIBE_API_KEY: key }).transcription).toEqual({
      kind: "local",
      model: "english-fast",
    });
  });
});

describe("saveConfig", () => {
  it.skipIf(process.platform === "win32")("writes the file with mode 0600", () => {
    saveConfig({ model: { preset: "openrouter", apiKey: "sk-or" } }, env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    saveConfig({ transcription: { kind: "none" } }, env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("replaces only the fields it is given and keeps unknown keys", () => {
    writeConfig({ model: { preset: "openrouter", apiKey: "sk-or" }, futureSetting: { a: 1 } });
    saveConfig({ transcription: { kind: "none" } }, env);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      model: { preset: "openrouter", apiKey: "sk-or" },
      transcription: { kind: "none" },
      futureSetting: { a: 1 },
    });
    saveConfig({ model: null }, env);
    expect(loadConfig(env).model).toBeNull();
  });

  it("refuses an invalid patch without touching the file", () => {
    saveConfig({ model: { preset: "openrouter", apiKey: "sk-or" } }, env);
    const before = readFileSync(file, "utf8");
    const error = errorOf(() => saveConfig({ model: { preset: "nope" as ModelPreset } }, env));
    expect(error.message).toMatch(/"model.preset"/);
    expect(readFileSync(file, "utf8")).toBe(before);
  });
});

describe("a malformed file", () => {
  it("names the file and position for bad JSON, without quoting it", () => {
    writeConfig('{\n  "model": { "preset": "openai", "apiKey": "sk-secret-123" ,, }\n}');
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toContain(file);
    expect(error.message).toMatch(/not valid JSON at line 2, column \d+/);
    expect(error.message).not.toContain("sk-secret-123");
    expect(error.stack ?? "").not.toContain("sk-secret-123");
  });

  it("names the position of an unquoted value, without quoting it", () => {
    writeConfig('{\n  "model": { "preset": "openrouter", "apiKey": sk-or-123 }\n}');
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toBe(`The config file ${file} is not valid JSON at line 2, column 48.`);
    expect(error.message).not.toContain("sk-or-123");
    expect(error.stack ?? "").not.toContain("sk-or-123");
  });

  it("names the position of a single-quoted string", () => {
    writeConfig("{\n  \"transcription\": { \"kind\": 'deepgram' }\n}");
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toBe(`The config file ${file} is not valid JSON at line 2, column 30.`);
    expect(error.message).not.toContain("deepgram");
  });

  it("names a line and column for every kind of syntax error", () => {
    const cases: Array<[string, string]> = [
      ['{ "model": { "apiKey": "sk-secret-123" ', "line 1, column 40"], // ends early
      ['{ "model": ', "line 1, column 12"],
      ['{ "a": [1, 2,] }', "line 1, column 14"], // trailing comma in an array
      ['{ "a": tru }', "line 1, column 11"],
      ['{ "a": "sk-secret-123\u0001" }', "line 1, column 22"], // control character in a string
      ['{ "a": "sk-secret-123\\x" }', "line 1, column 23"], // bad escape
      ['{ "a": "\\u12G4" }', "line 1, column 13"],
      ['{ "a": -x }', "line 1, column 9"],
      ['{ sk-secret-123: 1 }', "line 1, column 3"], // unquoted key
      ['{ "a" 1 }', "line 1, column 7"],
      ['{ "a": 1 } sk-secret-123', "line 1, column 12"],
      ["\r\n\r\n  x", "line 3, column 3"],
    ];
    saveConfig({}, env); // creates the directory
    for (const [text, where] of cases) {
      writeFileSync(file, text);
      const message = errorOf(() => loadConfig(env)).message;
      expect(message, text).toBe(`The config file ${file} is not valid JSON at ${where}.`);
      expect(message).not.toContain("sk-secret-123");
    }
  });

  it("names the bad field", () => {
    writeConfig({ model: { preset: "anthropic", apiKey: "sk-secret-123" } });
    const error = errorOf(() => loadConfig(env));
    expect(error.message).toContain(file);
    expect(error.message).toMatch(/"model.preset"/);
    expect(error.message).not.toContain("sk-secret-123");
  });

  it("names a typo inside a section", () => {
    writeConfig({ model: { preset: "openai", apikey: "sk-secret-123" } });
    expect(errorOf(() => loadConfig(env)).message).toMatch(/"model".*apikey/);
  });

  it("names a bad transcription kind", () => {
    writeConfig({ transcription: { kind: "whisper" } });
    expect(errorOf(() => loadConfig(env)).message).toMatch(/"transcription.kind": must be one of none, local/);
  });

  it("says the file must hold an object", () => {
    writeConfig("[1, 2]");
    expect(errorOf(() => loadConfig(env)).message).toMatch(/must contain a JSON object/);
  });

  it("is not overwritten by saveConfig", () => {
    writeConfig("{ broken");
    expect(errorOf(() => saveConfig({ transcription: { kind: "none" } }, env)).message).toMatch(/not valid JSON/);
    expect(readFileSync(file, "utf8")).toBe("{ broken");
  });
});

describe("a file with a byte order mark", () => {
  it("loads a file that starts with a UTF-8 byte order mark", () => {
    // Windows Notepad can save one.
    writeConfig(`\uFEFF${JSON.stringify({ model: { preset: "openrouter", apiKey: "sk-or" }, transcription: { kind: "none" } })}`);
    const config = loadConfig(env);
    expect(config.modelPreset).toBe("openrouter");
    expect(config.transcription).toEqual({ kind: "none" });
  });

  it("saves over a file that starts with a byte order mark", () => {
    writeConfig(`\uFEFF${JSON.stringify({ model: { preset: "openrouter", apiKey: "sk-or" }, futureSetting: 1 })}`);
    saveConfig({ transcription: { kind: "none" } }, env);
    const text = readFileSync(file, "utf8");
    expect(text.startsWith("\uFEFF")).toBe(false);
    expect(JSON.parse(text)).toEqual({
      version: 1,
      model: { preset: "openrouter", apiKey: "sk-or" },
      transcription: { kind: "none" },
      futureSetting: 1,
    });
  });

  it("gives the same error position with or without a byte order mark", () => {
    const broken = '{\n  "model": { "preset": "openai", "apiKey": "sk-secret-123" ,, }\n}';
    writeConfig(broken);
    const plain = errorOf(() => loadConfig(env)).message;
    writeFileSync(file, `\uFEFF${broken}`); // writeConfig would refuse to save over the broken file
    const withBom = errorOf(() => loadConfig(env)).message;
    expect(withBom).toMatch(/not valid JSON at line 2, column \d+/);
    expect(withBom).toBe(plain);
    expect(withBom).not.toContain("sk-secret-123");

    // On the first line the mark is not counted as a column either.
    writeFileSync(file, '\uFEFF{ "version": 1,, }');
    expect(errorOf(() => loadConfig(env)).message).toMatch(/not valid JSON at line 1, column 16\./);
  });
});

describe("transcription language", () => {
  const empty = () => ({ CLIPY_LOCAL_CONFIG: join(dir, "absent.json") });

  it("is absent unless set, keeping today's behaviour", () => {
    expect(loadConfig(empty()).transcription).toEqual({ kind: "local", model: "english-fast" });
    saveConfig({ transcription: { kind: "deepgram", apiKey: "dg" } }, env);
    expect(loadConfig(env).transcription).toEqual({ kind: "deepgram", apiKey: "dg" });
  });

  it("is read from the file for every kind that transcribes", () => {
    const cases = [
      [{ kind: "local", model: "multilingual", language: "de" }, { kind: "local", model: "multilingual", language: "de" }],
      [{ kind: "openai", apiKey: "sk", language: "ja" }, { kind: "openai-compatible", baseUrl: "https://api.openai.com/v1", apiKey: "sk", model: "whisper-1", language: "ja" }],
      [
        { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", model: "m", language: "fr" },
        { kind: "openai-compatible", baseUrl: "http://127.0.0.1:8000/v1", apiKey: "", model: "m", language: "fr" },
      ],
      [{ kind: "gemini", apiKey: "g", model: "x", language: "hi" }, { kind: "gemini", apiKey: "g", model: "x", language: "hi" }],
      [{ kind: "assemblyai", apiKey: "a", language: "es" }, { kind: "assemblyai", apiKey: "a", language: "es" }],
    ] as const;
    writeConfig({});
    for (const [stored, resolved] of cases) {
      writeFileSync(file, JSON.stringify({ transcription: stored }));
      expect(loadConfig(env).transcription).toEqual(resolved);
    }
  });

  it("is normalised to lower case when saved", () => {
    saveConfig({ transcription: { kind: "elevenlabs", apiKey: "el", language: " JA " } }, env);
    expect(JSON.parse(readFileSync(file, "utf8")).transcription.language).toBe("ja");
    expect(loadConfig(env).transcription).toEqual({ kind: "elevenlabs", apiKey: "el", language: "ja" });
  });

  it("is set or overridden by CLIPY_TRANSCRIBE_LANGUAGE", () => {
    expect(loadConfig({ ...empty(), CLIPY_TRANSCRIBE: "deepgram", CLIPY_TRANSCRIBE_API_KEY: "dg", CLIPY_TRANSCRIBE_LANGUAGE: "pt" }).transcription).toEqual({
      kind: "deepgram",
      apiKey: "dg",
      language: "pt",
    });
    saveConfig({ transcription: { kind: "deepgram", apiKey: "dg", language: "de" } }, env);
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE_LANGUAGE: "NL" }).transcription).toMatchObject({ language: "nl" });
    // An empty value is ignored, like every other env var.
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE_LANGUAGE: " " }).transcription).toMatchObject({ language: "de" });
  });

  it("is kept when an env var switches provider or base URL, unlike the key", () => {
    saveConfig({ transcription: { kind: "deepgram", apiKey: "dg-file", language: "ja" } }, env);
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "gemini", CLIPY_TRANSCRIBE_API_KEY: "g" }).transcription).toEqual({ kind: "gemini", apiKey: "g", language: "ja" });
    // A saved Deepgram setting only moves to another server when CLIPY_TRANSCRIBE says so.
    expect(
      loadConfig({ ...env, CLIPY_TRANSCRIBE: "openai-compatible", CLIPY_TRANSCRIBE_BASE_URL: "http://127.0.0.1:8000/v1", CLIPY_TRANSCRIBE_MODEL: "m" }).transcription,
    ).toEqual({
      kind: "openai-compatible",
      baseUrl: "http://127.0.0.1:8000/v1",
      apiKey: "",
      model: "m",
      language: "ja",
    });
  });

  it("rejects an invalid code in the file, naming the field and not the key", () => {
    writeConfig({});
    for (const language of ["english", "xx", "e", "en-US", "", 12]) {
      // Written directly: writeConfig would refuse to save over the bad file from the last round.
      writeFileSync(file, JSON.stringify({ transcription: { kind: "openai", apiKey: "sk-secret-123", language } }));
      const error = errorOf(() => loadConfig(env));
      expect(error.message).toMatch(/"transcription.language": must be a two-letter ISO 639-1 language code/);
      expect(error.message).toContain(file);
      expect(error.message).not.toContain("sk-secret-123");
    }
  });

  it("rejects an invalid code in CLIPY_TRANSCRIBE_LANGUAGE, naming the variable", () => {
    const error = errorOf(() => loadConfig({ ...empty(), CLIPY_TRANSCRIBE: "gemini", CLIPY_TRANSCRIBE_API_KEY: "g", CLIPY_TRANSCRIBE_LANGUAGE: "japanese" }));
    expect(error.message).toMatch(/^CLIPY_TRANSCRIBE_LANGUAGE must be a two-letter ISO 639-1 language code/);
  });

  it("refuses to save an invalid code", () => {
    expect(errorOf(() => saveConfig({ transcription: { kind: "gemini", apiKey: "g", language: "zz" } }, env)).message).toMatch(/"transcription.language"/);
  });

  it("allows English only with the english-fast model", () => {
    expect(loadConfig({ ...empty(), CLIPY_TRANSCRIBE_LANGUAGE: "en" }).transcription).toEqual({ kind: "local", model: "english-fast", language: "en" });
    const error = errorOf(() => loadConfig({ ...empty(), CLIPY_TRANSCRIBE_LANGUAGE: "fr" }));
    expect(error.message).toMatch(/english-fast.*only English.*multilingual/);
  });

  it("is not part of transcription off", () => {
    saveConfig({ transcription: { kind: "deepgram", apiKey: "dg", language: "ja" } }, env);
    expect(loadConfig({ ...env, CLIPY_TRANSCRIBE: "none" }).transcription).toEqual({ kind: "none" });
  });
});
