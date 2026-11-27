# @clipy/local-config

Settings for Clipy's local edition: which model provider (if any) reads the
transcript for spoken cues, and how recordings are transcribed. Settings come
from a JSON file, and env vars override the file.

This is a workspace package. Its `package.json` has `"private": true`, so it
is not published to npm. Inside this pnpm workspace, depend on it with
`"@clipy/local-config": "workspace:*"`.

```bash
pnpm --filter @clipy/local-config test
pnpm --filter @clipy/local-config typecheck
```

`pnpm build` at the repository root builds it into `dist/`, after
`@clipy/moments`, which it imports.

## Read and write the settings

`loadConfig(env = process.env)` reads the file at `configPath(env)`, applies
the env vars on top and returns a `LocalConfig`:

- `model`: the `ModelProvider` to send the transcript to, or `null` for rules
  only (nothing leaves the machine).
- `modelPreset`: the preset that provider came from, or `null`.
- `transcription`: a `TranscriptionConfig`, resolved and ready to use. The
  `openai` and `groq` shorthands come back as `openai-compatible` with their
  base URL and default model filled in.
- `telemetry`: always `false`, whatever the file says.

A missing or empty file gives the defaults: no model provider, and the local
"English, fast" transcription model (`DEFAULT_TRANSCRIPTION`).

`saveConfig(patch, env = process.env)` updates the file. Each top-level field
in `patch` replaces the saved one whole (`model: null` clears the provider);
fields left out, or `undefined`, are kept. It writes `"version": 1`, creates the
directory if needed, writes the file with mode 0600 and replaces it in one
step, so a crash never leaves half a file. Env vars are never written. It
refuses to overwrite a file that is not valid JSON or has an invalid setting.

```ts
import { loadConfig, saveConfig } from "@clipy/local-config";

// Like the tests, point at a scratch file so the real settings are untouched.
const env = { CLIPY_LOCAL_CONFIG: "/tmp/clipy-example/config.json" };

saveConfig(
  {
    model: { preset: "openai", apiKey: "sk-file", model: "gpt-file" },
    transcription: { kind: "deepgram", apiKey: "dg-file" },
  },
  env,
);

const config = loadConfig(env);
// config.modelPreset   -> "openai"
// config.model         -> { baseUrl: "https://api.openai.com/v1", apiKey: "sk-file", model: "gpt-file" }
// config.transcription -> { kind: "deepgram", apiKey: "dg-file" }

saveConfig({ model: null }, env); // back to rules only; transcription is kept
```

`loadConfig` throws a `ConfigError` when the file is malformed or a provider
is missing something it needs (a key, a model name, a base URL). `saveConfig`
throws one when the patch or the saved file has an invalid setting, or the
file cannot be written. The message says which file, env var or field is at
fault, and never contains an API key, so it is safe to print as is.

## The file

`StoredConfig` describes the file. Every field is optional:

```json
{
  "version": 1,
  "model": { "preset": "openrouter", "apiKey": "sk-or-..." },
  "transcription": { "kind": "local", "model": "english-fast" }
}
```

- `model` (`StoredModel`): `preset` is one of `MODEL_PRESETS` (openrouter,
  openai, gemini, groq, ollama, lmstudio, custom). `apiKey` is required for
  openrouter, openai, gemini and groq. `model` defaults per preset
  (`DEFAULT_MODELS`) and is required for ollama, lmstudio and custom.
  `baseUrl` is required for custom; for a preset it replaces the preset's URL.
- `transcription` (`StoredTranscription`): `kind` is one of
  `TRANSCRIPTION_KINDS` (none, local, openai, groq, openai-compatible,
  deepgram, assemblyai, elevenlabs, gemini). `local` takes a `model` from
  `LOCAL_TRANSCRIPTION_MODELS` (english-fast, multilingual). `openai` and
  `groq` need an `apiKey` and use the endpoints in `TRANSCRIPTION_PRESETS`.
  `openai-compatible` needs a `baseUrl` and a `model`. The hosted kinds need
  an `apiKey`.

Unknown top-level keys are kept, so a newer version's settings survive a save
from an older one. Inside `model` and `transcription`, unknown keys are errors,
which catches typos such as `apikey`.

`presetProvider(preset, apiKey?, model?, baseUrl?)` turns a preset into a
`ModelProvider` the same way `loadConfig` does.

## Env vars

Env vars override the file. An empty or blank value counts as unset.

| Env var | Overrides |
|---|---|
| `CLIPY_MODEL_PROVIDER` | `model.preset` (openrouter, openai, gemini, groq, ollama, lmstudio, custom) |
| `CLIPY_MODEL_BASE_URL` | `model.baseUrl` |
| `CLIPY_MODEL_API_KEY` | `model.apiKey` |
| `CLIPY_MODEL` | `model.model` |
| `CLIPY_TRANSCRIBE` | `transcription.kind` |
| `CLIPY_TRANSCRIBE_API_KEY` | `transcription.apiKey` |
| `CLIPY_TRANSCRIBE_MODEL` | `transcription.model` |
| `CLIPY_TRANSCRIBE_BASE_URL` | `transcription.baseUrl` (OpenAI-compatible only) |
| `CLIPY_LOCAL_CONFIG` | the file's path |

A key saved in the file is only ever sent to the endpoint it was saved for.
When an env var switches to another provider, the saved key and model are
dropped; when it only moves the base URL, the saved key is dropped and the
model name is kept. `CLIPY_MODEL_API_KEY` or `CLIPY_MODEL` with no provider
set anywhere picks OpenRouter.

## Where the file lives

`configPath(env = process.env)` returns the path:

| OS | Path |
|---|---|
| Any, when `CLIPY_LOCAL_CONFIG` is set | that path |
| macOS | `~/Library/Application Support/clipy-local/config.json` |
| Windows | `%APPDATA%\clipy-local\config.json` (or `%USERPROFILE%\AppData\Roaming\clipy-local\config.json` when `APPDATA` is unset) |
| Linux and others | `$XDG_CONFIG_HOME/clipy-local/config.json`, or `~/.config/clipy-local/config.json` when `XDG_CONFIG_HOME` is unset or not an absolute path |

## Privacy

Nothing in this package prints or logs, and it makes no network calls. With
no model provider and local transcription, nothing leaves the machine; see
"Where your data goes" in the [root README](../../README.md#where-your-data-goes)
for what each choice sends.
