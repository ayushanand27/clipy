# Clipy Local, the desktop app

A menu-bar app for macOS and a system-tray app for Windows that records your
screen, camera and voice and turns each take into an AREC file on your own
machine: the video, the transcript, the moments that matter and a screenshot
of each, ready for an AI agent to read. No account, nothing uploaded.

The app is called **Clipy Local** (`Clipy Local.app` on macOS, "Clipy Local"
in the Windows Start menu, in the menu bar or tray, and in System Settings
when macOS asks for permissions). You build it yourself from this
repository. It is built with Tauri 2 (Rust) and a Vite + React window.

Clipy Local is not the Clipy app. The full Clipy app, with share links anyone
can watch, AI with no keys to manage, search across all your recordings and
team workspaces, is a separate download at
[clipy.online/download](https://clipy.online/download). The two can be
installed side by side. Clipy is also available for iPhone, iPad and
Android, and in the browser with nothing to install (see
[Get Clipy](../README.md#get-clipy)).

## Build it

You need Rust 1.88 or newer, Node.js 20.19 or newer and pnpm. On macOS, Xcode or
the Command Line Tools (macOS 12.3 or newer to run the app). On Windows,
Visual Studio Build Tools with the C++ workload, and FFmpeg 7 shared
libraries (see below).

```bash
cd desktop
pnpm install --frozen-lockfile
pnpm tauri:icon       # once: generates the app icons from src-tauri/app-icon.svg
pnpm setup:native-deps  # macOS, once: downloads the FFmpeg framework
pnpm tauri:dev        # run it
pnpm tauri:build      # build the app bundle or installer
```

The local edition is the default: `cargo build` and `pnpm tauri:build` need no
feature flags, and `src-tauri/tauri.conf.json` is the local edition's config
(app name Clipy Local, identifier `online.clipy.local`, `clipy-local://`
links, no updater). The `cloud` feature in `Cargo.toml` is the official
Clipy app; its sources are not in this repository and building with it stops
with an error that says so.

### FFmpeg

The recorder encodes through FFmpeg 7.

- macOS: `pnpm tauri:build` runs `pnpm setup:native-deps`, which downloads a
  prebuilt FFmpeg framework into `src-tauri/target/native-deps/`. Run it once
  yourself before the first `pnpm tauri:dev`. Without it, Homebrew's
  `ffmpeg@7` works for compiling (`src-tauri/.cargo/config.toml`).
- Windows: download a shared FFmpeg 7 build, set `FFMPEG_DIR` to its folder
  (the one with `bin`, `include` and `lib`), and the build copies its DLLs next
  to the app. The recorder encodes H.264 with libx264 on Windows, so the build
  needs FFmpeg with x264.

### Linux (compiles, does not record yet)

Clipy Local compiles on Linux so that recording can be added there later;
starting a recording says it is not supported on Linux yet. CI checks this on
Ubuntu 24.04. To do the same check yourself, install Tauri's WebKitGTK stack,
ALSA for audio devices, and the FFmpeg headers and libclang that the FFmpeg
crates need:

```bash
sudo apt-get install pkg-config libclang-dev libwebkit2gtk-4.1-dev libasound2-dev \
  libavcodec-dev libavdevice-dev libavfilter-dev libavformat-dev \
  libavutil-dev libswresample-dev libswscale-dev
```

`src-tauri/.cargo/config.toml` points `FFMPEG_DIR` at the macOS FFmpeg
folder, so on Linux point it at the system FFmpeg instead, as a folder with
`include` and `lib` in it:

```bash
mkdir -p /tmp/ffmpeg
ln -s /usr/include/x86_64-linux-gnu /tmp/ffmpeg/include
ln -s /usr/lib/x86_64-linux-gnu /tmp/ffmpeg/lib
pnpm install --frozen-lockfile && pnpm tauri:icon && pnpm run build
cd src-tauri && FFMPEG_DIR=/tmp/ffmpeg cargo check --locked
```

Ubuntu 24.04 ships FFmpeg 6.1, not the FFmpeg 7 the macOS and Windows builds
use. That is enough for a compile check; recording on Linux will need its own
look at the FFmpeg version.

### macOS permissions

A self-built app is signed ad hoc. macOS ties the Screen Recording and
Accessibility permissions to the signature, so after each rebuild you may
need to switch Clipy Local off and on again in System Settings, Privacy &
Security.

## Test it

Not every step runs on every OS. From `desktop/`, after
`pnpm install --frozen-lockfile`:

| Step | macOS | Linux | Windows |
|---|---|---|---|
| `pnpm exec tsc --noEmit` | Yes | Yes | Yes |
| `node --test scripts/desktop-packaging.test.mjs scripts/speech-permissions.test.mjs` | Yes | Yes (the Apple Speech test is skipped) | Not run in CI |
| The three crates (below) | Yes | Yes | Not run in CI |
| `bash scripts/test-rust.sh --locked --lib` (the app's Rust tests) | Yes | No | No: a compile check only (below) |

The crates in `src-tauri/crates/` are their own workspaces and need nothing
beyond Rust. Run them as CI does:

```bash
(cd src-tauri/crates/clipy-local-edition && cargo test --locked)
(cd src-tauri/crates/clipy-local-moments && cargo test --locked)
(cd src-tauri/crates/clipy-local-stt && cargo test --locked --no-default-features)
```

`clipy-local-stt` runs with `--no-default-features` because its default
features build the on-device engine (sherpa-onnx), whose build script
downloads an archive.

### macOS only

```bash
pnpm setup:native-deps                      # once: downloads the FFmpeg framework
bash scripts/test-rust.sh --locked --lib    # finds the FFmpeg framework for you
```

`scripts/test-rust.sh` runs `cargo test` for the app itself, with
`DYLD_FALLBACK_LIBRARY_PATH` pointing at the FFmpeg framework that
`pnpm setup:native-deps` downloads. That framework exists only for macOS
(`setup:native-deps` does nothing elsewhere), so on Linux and Windows the
script stops with a message instead. Two encoder tests check their output
with ffprobe (`brew install ffmpeg`).

### Windows

CI compiles the app on Windows but runs no Rust tests there. To do the same
check: set `FFMPEG_DIR` to a shared FFmpeg 7 build (see FFmpeg above), then
from `desktop/`:

```bash
pnpm tauri:icon
pnpm run build
node scripts/stage-ffmpeg-dlls.mjs
node scripts/stage-segmentation-assets.mjs
node scripts/stage-sherpa-onnx.mjs    # prints SHERPA_ONNX_ARCHIVE_DIR=...; set it in your environment
cd src-tauri && cargo check --locked
```

`pnpm exec tsc --noEmit` works on Windows too. The node tests and the three
crates are not run on Windows in CI.

## Drive it from an agent

On macOS, the official Clipy CLI records through Clipy Local with `--local`,
so an agent can start a take, act, and read the result. Keep Clipy Local
running, then:

```bash
clipy record --local --source mac-screen --for 60
clipy session start --local --source mac-screen    # then clipy mark "...", then:
clipy session stop --local
```

Each prints the path of the take's `recording.arec` last. `clipy sources
--local --source mac-screen` lists the windows and displays it can record, for
`--window` and `--display`. The CLI talks to Clipy Local over a Unix socket in
its app data folder that only your user can open; nothing goes over the
network. The first take an agent starts asks for your consent in the app.

## What stays on your machine

Everything, unless you choose otherwise in Settings:

| Choice | What leaves your machine |
|---|---|
| No model provider, on-device transcription | Nothing. |
| A model provider for spoken moments (OpenRouter, OpenAI, Gemini, Groq, Mistral or a custom URL) | The transcript text, the labels of what you clicked and a bounded sample of pointer and key events go to that provider. Video and screenshots do not. With OpenRouter, requests also name the app (`HTTP-Referer: https://clipy.online`, `X-Title: Clipy`). |
| Ollama or LM Studio | Nothing: the model runs on your machine. |
| A transcription key (OpenAI, Groq, Deepgram, AssemblyAI, ElevenLabs or Gemini) | The audio goes to that provider. |

macOS transcribes with Apple's on-device speech recognition; on macOS 26 and
later, macOS may download Apple's speech model for your language the first
time (no audio is sent). On Windows you
download a speech model once ("English, fast" or "All languages") or use your
own transcription key. Clipy Local has no telemetry.

## Contributing

Build and test steps, the pull request checklist and how issues are labelled
are in [CONTRIBUTING.md](../CONTRIBUTING.md) at the root of this repository.

## Licence

Apache-2.0, like the rest of this repository.
