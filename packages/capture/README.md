# @clipy/capture

Records the screen with ffmpeg on macOS, Windows and Linux, with a pointer and
click sidecar where the OS allows it.

This is a workspace package. Its `package.json` has `"private": true`, so it
is not published to npm. Inside this pnpm workspace, depend on it with
`"@clipy/capture": "workspace:*"`.

```bash
pnpm --filter @clipy/capture test
pnpm --filter @clipy/capture typecheck
pnpm --filter @clipy/capture build   # writes dist/
```

## What it uses on each OS

| OS | Screen | Microphone | Pointer sidecar | What it needs |
|---|---|---|---|---|
| Linux | ffmpeg `x11grab`: a display, or one window by id | PulseAudio or ALSA | python3 with ctypes over libX11 | An X11 display (`DISPLAY`), or a private Xvfb display from `startVirtualDisplay`. On Wayland only XWayland apps appear; native Wayland windows record as black. |
| macOS | ffmpeg `avfoundation`: whole displays only | the avfoundation audio device | osascript JXA | Screen Recording permission for your terminal app (and Microphone to record the microphone) in System Settings > Privacy & Security, then quit and reopen the terminal. |
| Windows | ffmpeg `ddagrab` (Desktop Duplication), falling back to `gdigrab` when it does not start | dshow | PowerShell | An ffmpeg with ddagrab (FFmpeg 6 or newer with Direct3D 11) or gdigrab. |

Everywhere you need ffmpeg with an H.264 encoder: libx264, or
`h264_videotoolbox` on macOS or `h264_mf` on Windows. ffmpeg is found on
`PATH`, or at `CLIPY_FFMPEG`; ffprobe at `CLIPY_FFPROBE`, next to ffmpeg, or on
`PATH`. Without ffprobe, durations come from the wall clock.

The sidecar polls the pointer about every 50 ms, so a click shorter than that
can be missed; scrolls and keys are not recorded.

## Check, list, record

```ts
import { checkCapture, listSources, startCapture } from "@clipy/capture";

const check = await checkCapture();
if (!check.ok) throw new Error([...check.problems, ...check.hints].join("\n"));

const sources = await listSources(); // [{ id: "display:0", kind: "display", name: "...", ... }]

const session = await startCapture({ outPath: "take.mp4", source: sources[0]?.id, fps: 30, maxSeconds: 60 });
// ... later, or after session.ended resolves:
const result = await session.stop();
// result.path, result.durationMs, result.interactions, result.geometry, result.warnings
```

- `checkCapture(platform?)` resolves to a `CaptureCheck`: `ok`, the `ffmpeg`
  path it found (or `null`), `problems` that stop a recording and `hints` that
  explain what to install or allow. It never throws for a missing tool.
- `listSources(platform?, { xDisplay? })` resolves to `CaptureSource[]`:
  displays as `display:N` (the main display first) on every OS, plus windows
  as `window:0x...` on Linux. On Linux with no `DISPLAY` (and no `xDisplay`)
  the list is empty.
- `startCapture(options)` starts ffmpeg and the pointer sidecar and resolves
  to a `CaptureSession` once recording has started. `CaptureOptions`:
  `outPath` (required), `source` (a `CaptureSource` id; default the main
  display), `fps` (default 30), `maxSeconds`, `microphone` (`false` by
  default, `true` for the default device, or a device name) and, on Linux,
  `xDisplay` (default `$DISPLAY`).
- A `CaptureSession` has `startedAt` (epoch ms, time 0 of the interactions),
  `ended` (resolves when ffmpeg exits by itself, at `maxSeconds` or on a
  failure), `stop()` and `abort()`. `stop()` finalizes the file and resolves
  to a `CaptureResult`; call it even after `ended` resolves. `abort()` stops
  without keeping the file.
- `CaptureResult`: `path`, `durationMs`, `interactions` (`InteractionEvent[]`:
  `move`, `down` and `up` with `time_ms`, `x`, `y` and `button`, in the same
  shape the moment planner reads), `geometry` (a `CaptureGeometry`: the
  captured rectangle in the pointer's coordinates, screen pixels on Linux and
  Windows and points on macOS, plus the video frame size; `null` when the
  rectangle is unknown, with a warning that says why) and `warnings`.

`stopAllChildren()` signals every child process this package started
(ffmpeg, the pointer helper, Xvfb). That happens on process exit anyway; an
application with its own SIGINT or SIGTERM handler can call it before it
exits.

## Output

An H.264, yuv420p video in a fragmented MP4 (a keyframe every two seconds,
each fragment starting on one), so even a crashed or killed ffmpeg leaves a
file that plays up to its last fragment. Frame sizes are rounded down to even
numbers.

## A private display for agents (Linux)

`startVirtualDisplay({ width?, height? })` starts an Xvfb display that only
the caller draws on, so your own screen, pointer and keyboard are never
involved. The size defaults to 1280x720 and must be between 320x240 and
7680x4320. It needs Xvfb, and `xauth` for access control; without `xauth`
the display is open to other local users and `warnings` says so. It throws on
any OS other than Linux.

```ts
import { startCapture, startVirtualDisplay } from "@clipy/capture";

const display = await startVirtualDisplay({ width: 1280, height: 720 });
try {
  // Start the app to record with env: display.env(), which sets DISPLAY (and XAUTHORITY).
  const session = await startCapture({ outPath: "agent.mp4", xDisplay: display.display, maxSeconds: 10 });
  await session.ended;
  const result = await session.stop();
} finally {
  await display.stop(); // stops Xvfb and removes the Xauthority file
}
```

A `VirtualDisplay` has `display` (for example `:91`), `pid`, `xauthority`
(the cookie file, or `null`), `warnings`, `env(base?)` and `stop()`.

## Lower-level pieces

For tools that build their own command lines: `buildFfmpegArgs(plan)` turns
a `CapturePlan` (a `VideoInput`, an optional `AudioInput`, fps, encoder,
output path) into ffmpeg arguments, `pickH264Encoder` picks the encoder from
`ffmpeg -encoders` output, and `videoFilter` gives the filter for a backend.
`parseSampleLine` and `samplesToEvents` turn the sidecar's `PointerSample`
lines into `InteractionEvent`s.

## Tests

The real-recording tests in `test/linux.integration.test.ts` run only on
Linux with Xvfb and an ffmpeg that has x11grab and libx264 (Debian/Ubuntu:
`sudo apt-get install ffmpeg xvfb xauth libxtst6`); elsewhere they are skipped
and the rest of the suite still runs.
