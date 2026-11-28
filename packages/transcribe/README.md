# @clipy/transcribe

Turns the speech in a video or audio file into timestamped segments, on your
machine with a downloaded model or through a provider with your own key.

This is a workspace package. Its `package.json` has `"private": true`, so it
is not published to npm. Inside this pnpm workspace, depend on it with
`"@clipy/transcribe": "workspace:*"`.

```bash
pnpm --filter @clipy/transcribe test
pnpm --filter @clipy/transcribe typecheck
pnpm --filter @clipy/transcribe build   # writes dist/
```

## Needs ffmpeg

Every kind, `none` included, reads the file with ffmpeg: the one on `PATH`,
or the one `CLIPY_FFMPEG` points at. ffmpeg turns the audio into a 16 kHz mono
WAV in a temporary folder that is always removed, and its `silencedetect`
filter finds the quiet stretches where long audio is cut into pieces. Without
ffmpeg, `transcribe` rejects with a message that says to install it or set
`CLIPY_FFMPEG`.

## Transcribe a file

```ts
import { downloadModel, transcribe } from "@clipy/transcribe";

await downloadModel("english-fast"); // once; the user agrees to a 104 MB download first
const result = await transcribe("demo.mp4", { kind: "local", model: "english-fast" });
// result.segments -> [{ startMs, endMs, text }, ...]
// result.engine   -> "local:english-fast"
// result.gaps     -> stretches with no transcript, and why
```

`transcribe(inputPath, config, options?)` resolves to a `TranscribeResult`:
`segments` (`TranscriptSegment[]`, in milliseconds from the start), `engine`
(which engine produced them, for example `local:english-fast` or
`deepgram:nova-3`), `language` when the engine reports one, and `gaps`.

`TranscribeOptions`:

- `signal` to cancel.
- `onProgress`: a `TranscribeProgress` with a `stage` and a `fraction` from 0
  to 1. `transcribe` reports `extract` and then `transcribe`; the type also
  allows `download` for a host that shows a model download the same way.
- `audioTrack` (`AudioTrack`): which audio track to transcribe when the file
  has more than one, by its index among the audio tracks from 0, or `"mix"`
  for all of them mixed together. Unset, ffmpeg picks one track by its own
  rule (the one with the most channels).
- `threads`: CPU threads for the `local` kind, a whole number from 1 to the
  machine's `availableParallelism()`. The default is half of that, at least 1
  and at most 4. A value out of range throws a `RangeError`.
- `diarize`: ask for a speaker label on each segment, in
  `TranscriptSegment.speaker`. Off by default. Only `deepgram` and
  `assemblyai` support it; with any other kind, `diarize: true` throws before
  any work starts.
- `modelDir` for the local models, and `speechEngine` (below).

Each segment has `startMs`, `endMs` and `text`, and a `speaker` label when
`diarize` is on and the provider reports one.

## `TranscriptionConfig` kinds

| `kind` | Fields | Engine | Audio leaves the machine? |
|---|---|---|---|
| `none` | | no transcript: one gap over the whole file, reason `transcription off` | No |
| `local` | `model`: `english-fast` or `multilingual` | sherpa-onnx with a downloaded model | No |
| `openai-compatible` | `baseUrl`, `apiKey`, `model` | any OpenAI-compatible `/audio/transcriptions` endpoint (OpenAI, Groq, a server you run) | Yes, to `baseUrl` |
| `deepgram` | `apiKey`, optional `model` (default `nova-3`), optional `baseUrl` | Deepgram | Yes |
| `assemblyai` | `apiKey`, optional `model`, optional `baseUrl` | AssemblyAI | Yes |
| `elevenlabs` | `apiKey`, optional `model` (default `scribe_v2`), optional `baseUrl` | ElevenLabs | Yes |
| `gemini` | `apiKey`, optional `model` (default `gemini-3.5-flash-lite`), optional `baseUrl` | Google Gemini | Yes |
| `revai` | `apiKey`, optional `model` (sent as Rev.ai's `transcriber`; unset, Rev.ai picks), optional `baseUrl` | Rev.ai | Yes |

`baseUrl` on the hosted kinds is only needed for a regional endpoint, a proxy
or a test server. An `openai-compatible` `baseUrl` on your own machine keeps
the audio there. The resolved `transcription` setting from `@clipy/local-config`
has the same shape and can be passed as is.

A provider that fails throws a `ProviderError`, with the provider's name and
the HTTP status (`provider`, `status`). Its message never contains a key, a
response body or transcript text.

## Local models

`LOCAL_MODELS` lists the two on-device models (`LocalModelId`):

| Id | Model | Download | Licence |
|---|---|---|---|
| `english-fast` | NVIDIA Parakeet TDT-CTC 110M, English only, int8 | 104 MB | CC-BY-4.0 |
| `multilingual` | OpenAI Whisper base, about 99 languages, int8 | 161 MB | MIT |

Both are ONNX exports from the sherpa-onnx project. Nothing is downloaded
unless `downloadModel` is called.

- `downloadModel(model, { modelDir?, signal?, onProgress? })` downloads,
  checks every file against a pinned SHA-256 and installs the model, then
  resolves to its folder. The model is staged in a temporary folder and moved
  into place only once every file has verified, so a model folder is either
  complete or absent. A model that is already installed is returned as is. A
  bad download throws `ChecksumError`, one larger than expected
  `DownloadTooLargeError`, and one that cannot be written to disk (a full
  disk, a quota, a folder without write access) `ModelWriteError`, with the
  error `code`; nothing is installed in any of these cases.
- `modelStatus(model, modelDir?)` returns `{ installed, dir }` without
  touching the network.
- `defaultModelDir()` is where models go by default:
  `~/.cache/clipy-local/models` on Linux (or under `$XDG_CACHE_HOME`),
  `~/Library/Caches/clipy-local/models` on macOS and
  `%LOCALAPPDATA%\clipy-local\models` on Windows.

`transcribe` with `kind: "local"` throws a `ModelNotInstalledError` (with
`model` and `sizeBytes`) when the model is not installed. It also needs the
speech engine, `sherpa-onnx-node`. It is an optional peer dependency of this
package, so installing the package does not install it: the host installs it
and passes the path of its entry file as `speechEngine` (the CLI downloads it
with `clipy speech install`). Without `speechEngine` it is resolved from this
package's location.

## Gaps

`gaps` (`TranscriptGap[]`) are the stretches of the recording that have no
transcript, each with `startMs`, `endMs` and a `reason`:

- `transcription off`: the whole file, with `kind: "none"`.
- `no audio track`: the whole file, when it has no audio. `segments` is
  empty and `engine` is `none`.
- `no speech detected`: a piece of the audio with no speech in it. It is not
  sent to the provider or run through the model, because some models invent
  words in silence.
- `the local model could not transcribe this part`: a piece the local model
  failed on. If it fails on every piece, `transcribe` throws instead.

## Other exports

`extractAudio(inputPath, outWavPath, signal?, track?)` is the ffmpeg step on
its own; `track` is an `AudioTrack`, as in `audioTrack` above. It throws
`NoAudioTrackError` for a file with no audio. `resolveThreads(threads?, available?)`
returns the thread count the `local` kind would use, and throws the same
`RangeError` for a value out of range. `ModelFile` and `LocalModel` are the
types behind `LOCAL_MODELS`.
