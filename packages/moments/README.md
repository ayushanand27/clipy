# @clipy/moments

Picks the moments of a screen recording worth a screenshot. It runs the same
detectors and planner as Clipy's hosted service, packaged to run on your
machine.

This is a workspace package. Its `package.json` has `"private": true`, so it
is not published to npm. Inside this pnpm workspace, depend on it with
`"@clipy/moments": "workspace:*"`.

```bash
pnpm --filter @clipy/moments test
pnpm --filter @clipy/moments typecheck
pnpm --filter @clipy/moments build   # writes dist/
```

## What it finds

With rules alone (always on, no network), from the interaction events of the
recording:

| `source` | What it is |
|---|---|
| `flare` | A hold-to-highlight: holding Control (macOS key codes 59 and 62) to highlight a spot. A Control hold that is part of a shortcut (another, non-modifier key pressed during it) is not a flare. |
| `draw` | A pen drawing on the screen (`annotation` events). |
| `click` | A click, or a cluster of clicks on the same spot, with the label of what was clicked when the app sent one. |
| `hover` | A pointer rest: the pointer held still on one spot. |

When the transcript has speech near a rule moment, its `reason` quotes it
(for example `Clicks 'Save', while saying: "Now I save the form."`).

With a model provider, the planner also sends the transcript and a summary of
the pointer evidence to the model, which looks for spoken cues: "this button",
"it breaks here", "watch what happens when", "scratch that". Each cue becomes
a moment and is tied to the nearest gesture where there is one, which also
picks the frame: a click near the cue gives a `fused` moment that names the
clicked label; otherwise a flare or a drawing near the cue gives a `flare` or
`draw` moment, and a pointer rest, or a pointer that is not moving fast at
that time, gives a `hover` moment. A cue with none of these is a `spoken`
moment. The model is only asked when the transcript has at least one
segment.

## Plan moments

```ts
import { planMoments, type LocalMomentInput } from "@clipy/moments";

const input: LocalMomentInput = {
  schemaVersion: 2,
  durationMs: 20_000,
  transcript: [{ startMs: 4_000, endMs: 6_000, text: "Now I save the form." }],
  interactions: [
    { kind: "move", time_ms: 4_900, x: 400, y: 300 },
    { kind: "down", time_ms: 5_000, x: 400, y: 300, button: 0 },
    { kind: "up", time_ms: 5_080, x: 400, y: 300, button: 0 },
  ],
  clickElements: [{ time_ms: 5_000, role: "button", label: "Save" }],
  interactionSelection: "bounded sample; full stream retained locally",
  capture: { x: 0, y: 0, width: 1600, height: 1000, output_width: 1600, output_height: 1000 },
};

const { plan, planner } = await planMoments(input); // rules only
// planner -> "rules"
// plan    -> { schemaVersion: 2, moments: [{ timestamp_ms: 5000, frame_at_ms: 5000,
//              reason: "Clicks 'Save', while saying: \"Now I save the form.\"",
//              source: "click", x: 0.25, y: 0.3 }] }
```

`planMoments(input, options)` validates `input` against `localMomentInput`
(a zod schema; `LocalMomentInput` is its type) and returns a `PlanResult`:

- `plan`: a `LocalMomentPlan`. With `schemaVersion: 2` in the input, each
  `LocalMoment` has `timestamp_ms` (when it happens), `frame_at_ms` (the
  frame to screenshot), `reason`, `source` (a `LocalMomentSource`) and, when
  `capture` is given, `x` and `y` as fractions of the frame. Without
  `schemaVersion`, the plan is the older shape: at most 12 moments of
  `{ timestamp_ms, reason }`, where `timestamp_ms` is the frame time.
- `planner` (`PlannerUsed`): `"rules+model"` only when a model's answer went
  into the plan, otherwise `"rules"`.
- `modelFallback`: set only after a fallback to rules (see below).

`PlanOptions`:

- `provider`: a `ModelProvider` (`baseUrl` up to and including `/v1`,
  optional `apiKey`, `model`, optional `headers`). `null` or omitted means
  rules only, and nothing leaves the machine. The provider applies to this
  call only, so concurrent calls with different providers do not mix.
- `signal`: an `AbortSignal` to cancel the call.
- `onModelFailure`: what happens when the provider still fails after the
  planner's retries (up to 3 attempts). `"throw"` (the default) rejects.
  `"rules"` plans again on rules alone and sets `modelFallback` to the kind of
  failure (`describePlannerError(error).kind`, for example `provider_error`,
  `network` or `timeout`), so a provider outage never costs the gesture
  moments. A cancelled call still rejects.

`describePlannerError(error)` and `isTransientPlannerError(error)` classify a
planner error without exposing its text. A provider that answers with an HTTP
error, no completion, unparseable JSON or an answer over 2 MiB throws an
`LLMError`, whose message is one of `MODEL_ERROR` or names only the HTTP
status; the response body is never included.

## Long recordings

The planner accepts at most `MAX_PLANNER_INTERACTIONS` (8000) interaction
events. `planMoments` thins a longer list with `boundInteractions` before it
plans, so a long take is planned instead of rejected. You can call it
yourself:

```ts
import { boundInteractions } from "@clipy/moments";

const bounded = boundInteractions(events); // limit defaults to 8000
```

It keeps the original order and returns the array unchanged when it is
within the limit. Button, key and annotation events go first and are thinned
only when they alone pass the limit. Even then every Control and annotation
event, and every non-modifier key press during a Control hold, is kept
(unless those alone pass the limit), and other key presses and clicks are
dropped only as whole down/up pairs. Scrolls come next, and pointer moves are
thinned evenly into what is left.

## Providers

`PROVIDER_BASE_URLS` holds the base URLs of the providers the CLI and the app
offer. Any other OpenAI-compatible chat completions endpoint works too.

| Key | Base URL |
|---|---|
| `openrouter` | `https://openrouter.ai/api/v1` |
| `openai` | `https://api.openai.com/v1` |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta/openai` |
| `groq` | `https://api.groq.com/openai/v1` |
| `ollama` | `http://127.0.0.1:11434/v1` |
| `lmstudio` | `http://127.0.0.1:1234/v1` |

`DEFAULT_OPENROUTER_MODEL` (`google/gemini-3.1-flash-lite`) is the model the
hosted planner uses, so results match when the key is OpenRouter. The model
in `provider.model` is always the one sent. `@clipy/local-config` builds a
`ModelProvider` from the user's settings.

## Where your data goes

This matches the "Where your data goes" table in the
[root README](../../README.md#where-your-data-goes):

| Choice | What leaves your machine |
|---|---|
| No provider | Nothing. |
| `ollama` or `lmstudio` | Nothing: the model runs on your machine. |
| A hosted provider (OpenRouter, OpenAI, Gemini, Groq or a custom URL) | The transcript text, the labels of what you clicked, and a bounded sample of pointer and key events go to that provider, under its terms. Video and screenshots do not. |

The package never reads video or images; it plans from the transcript and the
interaction events only. Any `headers` in the provider are sent with each
request; `@clipy/local-config` uses them for OpenRouter's `HTTP-Referer` and
`X-Title`, as the root README says.

## `src/generated/`

The files in `src/generated/` are copied from the code the hosted Clipy uses,
by `scripts/sync-from-monorepo.mjs` at the repository root, so both pick
moments the same way. Do not edit them here: propose a change in a pull
request as usual, and a maintainer applies it at its source so the next sync
keeps it. Outside Clipy's monorepo the sync script does nothing, so the
committed files are what the tests run.
