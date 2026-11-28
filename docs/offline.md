# Fully offline setup

With on-device transcription and a model running on your own machine, Clipy
Local picks moments from what you said and did without sending anything
anywhere. This guide sets that up and shows how to check it.

You need a network connection once, to download the speech model and the
model you run. After that, recording works with the network off.

## 1. Run a model on your machine

Clipy talks to any OpenAI-compatible chat completions endpoint. Two local
tools have presets; neither needs a key, and both need a model name, because
Clipy cannot guess which model you have.

| Preset | Tool | Base URL (from `PROVIDER_BASE_URLS`) |
|---|---|---|
| `ollama` | [Ollama](https://ollama.com) | `http://127.0.0.1:11434/v1` |
| `lmstudio` | [LM Studio](https://lmstudio.ai) | `http://127.0.0.1:1234/v1` |

**Ollama.** Install it, pull a model and leave Ollama running:

```bash
ollama pull llama3.2
```

The model name is the one you pulled (`llama3.2` here; `ollama list` shows
yours).

**LM Studio.** Download a model, load it, and start LM Studio's local server
on its default port, 1234. The model name is the model's identifier as LM
Studio shows it.

The model reads the transcript and a summary of your clicks and pointer
activity, and answers with a short list of moments. Each attempt has 45
seconds to answer, and the planner tries up to 3 times. When the model still fails,
Clipy Local keeps the moments the rules found (highlights, drawings, clicks
and pointer rests) and the AREC's "Capture gaps" says the spoken references
were not selected.

## 2. Transcribe on your machine

| Where | On-device choice |
|---|---|
| Clipy Local on macOS | Apple Speech. On macOS 26 and later, macOS may download Apple's speech model for your language the first time; no audio is sent. |
| Clipy Local on Windows | A downloaded model: "English, fast" (about 104 MB) or "All languages" (about 161 MB). |
| The CLI | The same two models, `english-fast` and `multilingual`, plus the engine that runs them. |

With the CLI, download them once:

```bash
clipy models download english-fast   # or: multilingual
clipy speech install                 # the speech engine, about 35 MB
```

`@clipy/transcribe` checks every model file against a pinned SHA-256 before
it installs the model.

## 3. Point Clipy at them

### Clipy Local (the desktop app)

Open Settings, AI and transcription:

- **Moment selection**: pick Ollama or LM Studio, and type the model name.
  Leave the base URL empty to use the default above.
- **Transcription**: on a Mac, "On this Mac (Apple Speech)"; on Windows,
  "English, fast" or "All languages", and download it when asked.

### The CLI and the packages (`config.json`)

The settings live in a `config.json` that `@clipy/local-config`
(`packages/config`) reads. `configPath()` gives its location:

- macOS: `~/Library/Application Support/clipy-local/config.json`
- Windows: `%APPDATA%\clipy-local\config.json`
- Linux: `$XDG_CONFIG_HOME/clipy-local/config.json`, or
  `~/.config/clipy-local/config.json`
- anywhere: the path in `CLIPY_LOCAL_CONFIG`, when it is set

For Ollama with English transcription:

```json
{
  "version": 1,
  "model": { "preset": "ollama", "model": "llama3.2" },
  "transcription": { "kind": "local", "model": "english-fast" }
}
```

For LM Studio with the multilingual model:

```json
{
  "version": 1,
  "model": { "preset": "lmstudio", "model": "qwen2.5-7b-instruct" },
  "transcription": { "kind": "local", "model": "multilingual" }
}
```

These follow `StoredConfig`: `model` has `preset`, `model` and, optionally,
`baseUrl` (and `apiKey`, which local presets do not need); `transcription`
has `kind` and, for `local`, `model` (`english-fast` or `multilingual`).
`"transcription": { "kind": "local", "model": "english-fast" }` is also the
default when there is no file. An unknown key inside `model` or
`transcription` is an error, so a typo does not go unnoticed.

Env vars override the file, which is handy for a one-off run. They last
until you close the terminal. On macOS or Linux (bash or zsh):

```bash
export CLIPY_MODEL_PROVIDER=ollama
export CLIPY_MODEL=llama3.2
export CLIPY_TRANSCRIBE=local
```

On Windows, in PowerShell:

```powershell
$env:CLIPY_MODEL_PROVIDER = "ollama"
$env:CLIPY_MODEL = "llama3.2"
$env:CLIPY_TRANSCRIBE = "local"
```

`baseUrl` (or `CLIPY_MODEL_BASE_URL`) moves a preset to another address,
for example Ollama on another port. Keep it on `127.0.0.1` or `localhost`:
an address on another machine, even on your own network, means the
transcript goes to that machine.

## 4. Check that nothing leaves the machine

1. **Look at the settings that are in effect.** Env vars override the file,
   so check for any you forgot. On macOS or Linux:

   ```bash
   env | grep '^CLIPY_'
   ```

   On Windows, in PowerShell:

   ```powershell
   Get-ChildItem Env:CLIPY_*
   ```

   With the CLI, `clipy local status` shows your settings. From a clone of
   this repository you can print exactly what the code resolves (after
   `pnpm install --frozen-lockfile` and then `pnpm build`). On macOS or
   Linux:

   ```bash
   node --input-type=module -e 'import { loadConfig } from "./packages/config/dist/index.js"; console.log(loadConfig())'
   ```

   On Windows, in PowerShell:

   ```powershell
   node --input-type=module -e "import { loadConfig } from './packages/config/dist/index.js'; console.log(loadConfig())"
   ```

   For the Ollama file above it prints `model: { baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3.2' }`,
   `modelPreset: 'ollama'` and `transcription: { kind: 'local', model: 'english-fast' }`.
   The model's `baseUrl` must be on `127.0.0.1` or `localhost`, there is no
   `apiKey`, and `transcription.kind` is `local`. A `model` of `null` is fine
   too: rules only, nothing is sent.

2. **Read the AREC.** Clipy Local writes what each recording sent under
   "Evidence boundaries". With a model on this computer and on-device
   transcription it says that a model running on this computer read the
   transcript, and ends with: "Nothing from this recording left this
   computer." If a provider on another host was used, it names the provider
   and host instead.

3. **Record with the network off.** Once the models are downloaded, turn off
   Wi-Fi (or unplug the cable) and make a short recording in which you say
   something about what you click. If the transcript and a spoken moment are
   there, everything ran on your machine.

See "Where your data goes" in the [README](../README.md#where-your-data-goes)
for what every other choice sends.
