# How Clipy Local picks moments

When you stop a recording, Clipy Local picks the moments worth a screenshot
and puts each one in the AREC with its frame, so your agent sees what you
showed it. This page explains how it decides, so you know what to do while
you record.

It works in two layers:

- **Rules**, always on and offline. They read what you did with the pointer
  and keyboard: highlights, pen drawings, clicks and pointer rests. Nothing
  leaves your machine.
- **Spoken cues**, only when you have set up a model provider. A model reads
  the transcript for things like "this button" or "it breaks here", and each
  cue is tied to what you did on screen around it.

The same rules, with the same numbers, run in the desktop app (the Rust
crate `desktop/src-tauri/crates/clipy-local-moments`) and in the TypeScript
package `packages/moments`. All times below are on the
recording clock.

## Hold Control to highlight

Hold the Control key and move the pointer over what you mean. Clipy calls
this a Flare. It is the strongest signal you can give: it tells Clipy you are
pointing at something on purpose.

- The highlight starts 120 ms after you press Control, and ends when you let
  go.
- A Control press that is part of a shortcut (Control plus another key, such
  as Control+C) is not a highlight.
- The frame is taken just before you let go (120 ms before the release), at
  the spot where the pointer is then. So move to the thing, hold, and let go
  while the pointer is on it.
- A highlight with nothing said about it still becomes a moment of its own
  when it lasts at least 400 ms. Longer highlights are picked first.

## Draw with the pen

Pen strokes you draw on the screen become a moment too.

- Strokes less than 2500 ms apart count as one drawing, so a circle and an
  arrow drawn one after the other are one moment.
- The frame is taken when the drawing is complete, so the screenshot shows
  everything you drew.
- If you write text with the pen tool, the moment's reason quotes it.

## Clicks

Clicks are inferred evidence: Clipy cannot tell a meaningful click from a
routine one, so they rank below highlights and drawings.

- Clicks in a row on the same spot are one click moment: each click within
  1500 ms of the first one and within 28 px of it joins it, unless the two
  name different elements: when both clicks have a label (or a selector), it
  must be the same, and a click that has none joins either way. Three quick
  clicks on Retry are one moment, and its reason says how many times you
  clicked.
- The frame is taken at the click. When the app knows what was under the
  pointer (a button's accessibility label), the reason names it.
- At most 8 click moments of their own; the clicks clicked most often come
  first.

## Pointer rests

When the pointer stays put, you are often looking at or reading what is under
it.

- A rest is the pointer staying within 28 px of where it stopped for at
  least 900 ms. Rests of that length help the model tie a spoken cue to a
  spot.
- A rest that no spoken cue used becomes a moment of its own when it lasts
  at least 2000 ms and no moment is already picked from 2000 ms before the
  rest starts to 2000 ms after it ends. Speech around the rest does not stop
  it; the reason quotes what you said. Longer rests come first, and there are
  at most 6 of them.
- The frame is taken at the end of the rest, where the pointer settled.

Highlights and drawings that start within 2000 ms of a moment that is
already picked are left out, and so are rests with such a moment near them
(above), so one action does not give two screenshots.

## What a model adds

With a model provider set up (Ollama or LM Studio on your machine, or a
hosted one with your key), the model reads the transcript and a summary of
your pointer activity and returns spoken cues: "this button", "it fails
here", "watch what happens when I click", "scratch that". It cannot see the
video. Clipy then ties each cue to what you did from 3000 ms before it to
5000 ms after it:

1. a click in that window (a click after the cue is preferred): the frame is
   taken at the click, and the reason names what was clicked;
2. otherwise a highlight in that window: the frame is taken at the end of the
   highlight;
3. otherwise a drawing in that window: the frame is taken when the drawing is
   complete;
4. otherwise a pointer rest in that window, or where the pointer was at the
   cue if it was moving no faster than 180 px per second: the frame is taken
   there;
5. otherwise the cue keeps the transcript time on its own.

So talking while you point works best: say "this one here" while you hold
Control over it, or just before you click it.

With no model provider, nothing is sent anywhere and only the rules above
run. See "Where your data goes" in the [README](../README.md#where-your-data-goes)
for what a provider receives.

## What it looks like in the AREC

Each moment is a section under "Important moments and screenshots". This is
the highlight from the sample recording in
`packages/moments/test/fixtures/flare-sample.json`, planned on rules alone:

```markdown
### 00:00:20.223

- Moment: 20223 ms; frame requested at 22633 ms; extracted frame: 00:00:22.633 (22633 ms).
- Evidence: Flare highlight (hold-Control gesture); frame taken at the end of the sweep
- Pointer at frame (normalized capture space): x=0.2427, y=0.4796
- Reason (recording evidence): Highlights this spot with Flare for 2.5s, while saying: "at the same step every single time I run it it fails here let me open the build log and look this is the line …"

![Screenshot at 00:00:22.633](frames/000000020223.jpg)
```

The moment is when the highlight began (Control pressed, plus 120 ms); the
frame is from just before Control was let go, where the pointer rested. The
pointer position is a fraction of the captured area, so your agent can find
the spot in the screenshot. The extracted frame time is the video frame
nearest the requested one.
