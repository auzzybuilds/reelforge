# Reelforge

**Code-first video rendering: write a typed scene definition in TypeScript, get a finished MP4 — and run renders as background jobs with live progress.**

[![CI](https://github.com/auzzybuilds/reelforge/actions/workflows/ci.yml/badge.svg)](https://github.com/auzzybuilds/reelforge/actions/workflows/ci.yml)

Reelforge is a small library and service. A video is plain data: scenes, layers (text, shapes, images),
keyframes, easing presets and transitions. Headless Chromium (through Playwright) paints one frame at a
time at a fixed size and frame rate, the PNG frames are piped into ffmpeg, and the result is an H.264
MP4. Around that sits a job queue with worker processes, retries, cancellation, progress over
WebSocket and an HTTP API, SQLite by default (Postgres optional), plus a small studio page.

![Title frame of the launch template rendered with Reelforge](docs/assets/launch-1-title.jpg)

| Launch template (1920×1080, 30 fps, 318 frames, 10.6 s) | Social template (1080×1920, 30 fps, 204 frames, 6.8 s) |
| --- | --- |
| ![Features scene](docs/assets/launch-2-features.jpg) | ![Social points scene](docs/assets/social-2-points.jpg) |

More real output: [title still](docs/assets/launch-1-title.jpg) ·
[outro still](docs/assets/launch-3-outro.jpg) · [social hook](docs/assets/social-1-hook.jpg) ·
[social call to action](docs/assets/social-3-cta.jpg) · [the studio page](docs/assets/studio.jpg)

These stills are frames from the two demo videos. `npm run demo` renders the full MP4s
(`docs/demo/launch.mp4`, `docs/demo/social.mp4`) and animated GIF previews; those large files are not
committed, but CI uploads them as build artifacts on every run.

## Contents

- [Requirements](#requirements) · [Quickstart](#quickstart) · [Templates](#templates)
- [Writing a scene](#writing-a-scene) · [CLI](#cli)
- [Render service](#render-service) · [HTTP API](#http-api) · [WebSocket](#websocket)
- [Library API](#library-api) · [Architecture](#architecture) · [Security model](#security-model)
- [Benchmarks](#benchmarks) · [Tests](#tests) · [What this does not do](#what-this-does-not-do)

## What you get

- **Typed scene model.** Scenes, layers, keyframes, easing names or `[x1, y1, x2, y2]` cubic-bezier
  curves, enter/exit presets (`fade`, `slideUp`, `slideDown`, `slideLeft`, `slideRight`, `zoomIn`,
  `zoomOut`), transitions (`fade`, `slide`, `wipe`, `zoom`, `none`) and linear/radial gradients.
  Everything is validated with a readable list of issues before anything launches.
- **Deterministic render pipeline.** One headless Chromium page per worker paints frame `n` from the
  timeline, screenshots it as PNG, and the frames are piped in order into ffmpeg (`libx264`, `yuv420p`,
  `+faststart`). The same scene and frame always produce the same pixels, with one worker or several.
- **1080p and 9:16 out of the box.** Templates come in landscape and vertical; any scene can be
  rendered at another size with the same aspect ratio, or retimed to another fps.
- **Job service.** Queue with concurrency, a real state machine (`queued → running → succeeded |
  failed | canceled`), retries with exponential backoff, cancellation that kills ffmpeg and removes
  partial files, stale-job recovery, crash-safe claiming (two workers cannot take the same job).
- **Live progress.** WebSocket stream of job updates, an HTTP long-poll endpoint, and a small studio
  page that lists jobs, shows progress bars and plays finished MP4s.
- **Two stores.** SQLite via the built-in `node:sqlite` module (default, zero dependencies) or
  Postgres when `REELFORGE_DATABASE_URL` / `--database-url` is set.
- **CLI.** `render`, `preview` (frame-by-frame player in the browser), `doctor`, `templates`, `serve`,
  `worker`, `bench`.
- **Real tests.** Unit tests for the maths and the queue, end-to-end tests that render MP4s and check
  them with ffprobe, worker-process tests, and tests that run the live HTTP + WebSocket service.
- **Benchmarks** you can reproduce with `npm run bench`.

## Requirements

- **Node.js 22.13 or newer** (uses the built-in `node:sqlite`).
- **ffmpeg and ffprobe** with `libx264`. Any recent build works. Set `REELFORGE_FFMPEG` /
  `REELFORGE_FFPROBE` (or `--ffmpeg`) if they are not on `PATH`.
- **Chromium** downloaded for `playwright-core`. `npm run setup` does this; on a fresh Linux machine
  use `npx playwright-core install --with-deps chromium`.

Run `npm run doctor` (or `reelforge doctor`) to check all three. It prints a table and exits non-zero
when something is missing.

## Quickstart

```bash
npm install
npm run setup                       # downloads Chromium for playwright-core
npm run doctor                      # checks Node, ffmpeg, ffprobe, Chromium, output dir

# Render a built-in template
npm run render -- --template launch -o out/launch.mp4 --workers 2

# Render your own scene file
npm run render -- examples/hello.ts -o out/hello.mp4

# Scrub a scene frame by frame in the browser
npm run preview -- examples/hello.ts

# Start the API, WebSocket, studio page and a worker process
npm run serve -- --port 4310
# open http://127.0.0.1:4310/
```

Or install the `reelforge` command globally from a clone (`npm install && npm run build && npm link`)
and use `reelforge render scene.ts -o out.mp4` directly.

A scene file default-exports a `Video` object. Types come from the `reelforge` package, so editors
give autocomplete for every layer field and easing name:

```ts
import type { Video } from 'reelforge';

const video: Video = {
  meta: { name: 'hello', width: 1280, height: 720, fps: 30 },
  background: '#070b16',
  transition: { type: 'fade', duration: 0.4, ease: 'easeInOutSine' },
  scenes: [
    {
      id: 'intro',
      duration: 2.4,
      background: { type: 'linear', angle: 150, stops: [{ color: '#12204a', at: 0 }, { color: '#070b16', at: 1 }] },
      layers: [
        {
          type: 'shape',
          shape: 'ring',
          x: 640,
          y: 330,
          width: 460,
          height: 460,
          ringWidth: 3,
          fill: '#5b8cff',
          opacity: 0.7,
          scale: [{ at: 0, value: 0.9, ease: 'easeInOutSine' }, { at: 2.4, value: 1.08 }],
        },
        {
          type: 'text',
          text: 'Hello, Reelforge',
          x: 640,
          y: 330,
          fontSize: 96,
          fontWeight: 800,
          paint: { type: 'linear', angle: 90, stops: [{ color: '#ffffff', at: 0 }, { color: '#9db7ff', at: 1 }] },
          enter: { type: 'zoomIn', duration: 0.6, ease: 'easeOutCubic' },
        },
      ],
    },
  ],
};

export default video;
```

When a scene file imports `reelforge`, run it from a project where the package is installed (this
repo works after `npm run build`). `examples/hello.ts` is the complete version of the scene above.

## Templates

`reelforge templates` lists them; `reelforge render --template <name> -o out.mp4` renders one.

| Name | Title | Size | FPS | Frames | Duration | What it shows |
| --- | --- | --- | --- | --- | --- | --- |
| `launch` | Launch video | 1920×1080 | 30 | 318 | 10.60 s | Three scenes: title, feature cards, closing command |
| `social` | Vertical social clip | 1080×1920 | 30 | 204 | 6.80 s | 9:16 hook, three quick points, call to action |

Both are plain `Video` values in `src/templates/`: copy them into your own scene file and edit.

## Writing a scene

A `Video` has `meta` (`width`, `height`, `fps`, optional `name`), an optional canvas `background`, an
optional default `transition`, and a non-empty list of `scenes`.

- **Scenes** have a `duration` in seconds, an optional `background` paint (defaults to transparent, so
  the video background shows through), an optional `transition` from the previous scene, and `layers`.
  Transitions overlap the end of the previous scene and the start of the new one, so the total length
  is `sum(durations) − sum(transitions)`. Transitions cannot overlap each other.
- **Layers** are positioned by their centre (`x`, `y` in pixels from the top-left). `opacity`, `scale`
  and `rotate` (degrees) are animatable, and so are `x` and `y`. Layers can fade in and out on their
  own with `from` / `to`, `enter` and `exit`, in scene-local seconds.
- **Keyframes** are `{ at, value, ease? }`. `at` is in seconds from the start of the scene. The easy
  run from one keyframe to the next; before the first and after the last keyframe the value is held.
  An animatable value is either a constant or a keyframe list.
- **Easing** is one of 31 names (`linear`, `easeIn/Out/InOut` × `Quad`, `Cubic`, `Quart`, `Quint`,
  `Sine`, `Expo`, `Circ`, `Back`, `Elastic`, `Bounce`) or a cubic-bezier tuple `[x1, y1, x2, y2]`.
- **Text layers** support `fontSize`, `fontWeight` (100–900), `fontStyle`, `lineHeight`,
  `letterSpacing`, `align`, `width` (wraps at this width), `color`, gradient `paint`,
  `textTransform`, `stroke` (`{ color, width }`) and `shadow` (`{ color, blur, x, y }`).
- **Shape layers** are `rect` (with `radius`), `circle`, `ring` (with `ringWidth`), `triangle` and
  `line`. `fill` accepts a colour or a gradient; `rect`, `circle` and `ring` also take `stroke` and
  `strokeWidth`.
- **Image layers** take `src` (a path relative to the scene file, an absolute path, an `https:` URL or
  a `data:` URL), `width`, `height`, `fit` (`cover`, `contain`, `fill`) and `radius`. Local files are
  read, size-checked (20 MB max) and inlined as data URLs before the browser starts; remote URLs are
  fetched at render time unless `allowRemoteImages: false` is passed to `renderVideo`/`compileVideo`.
  Remote images make a render depend on the network.
- **Limits** (validation errors, not crashes): 200 scenes, 300 layers per scene, 4000 characters of
  text per layer, dimensions from 16 to 7680 and even, fps from 1 to 120, 16 gradient stops.

`validateVideo(input)` returns a list of issues (empty when the definition is valid) and never throws;
`isValidVideo(input)` is the boolean guard. `assertValidVideo` and `compileVideo` throw a
`ValidationError` whose `issues` name the exact path (for example `scenes[1].layers[0].x[2].at`).

## CLI

```
reelforge render [scene.ts] -o out.mp4 [options]
reelforge render --template <name> -o out.mp4 [options]
reelforge preview [scene.ts] [--template <name>] [--port 5173] [--host 127.0.0.1]
reelforge doctor [--json] [--ffmpeg <path>] [--ffprobe <path>] [--output-dir <dir>] [--skip-browser]
reelforge templates [--json]
reelforge serve [--port 4310] [--host 127.0.0.1] [--workers 1] [--concurrency 1] [--inline] ...
reelforge worker [--db <path>] [--output-dir <dir>] [--concurrency 1] [--drain] [--stale-job-ms 60000] ...
reelforge bench [--frames 90] [--workers 1,2] [--clips 4] [--clip-frames 45] [--concurrency 2] [--json]
```

`render` options: `--width`, `--height` (must keep the scene aspect ratio; set both), `--fps`, `--from`
/ `--to` (inclusive timeline frames), `--crf` (0–51, default 18), `--preset` (x264 preset, default
`veryfast`), `--workers` (pages capturing in parallel, default 1), `--ffmpeg`, `--json`, `--quiet`.
Exit codes: `0` success, `1` runtime or validation failure, `2` usage error.

```bash
reelforge render scene.ts -o out/video.mp4 --workers 2 --crf 20 --json
reelforge render --template social -o out/social.mp4
reelforge render scene.ts -o out/loop.mp4 --from 0 --to 59      # first 60 frames only
```

`preview` starts a small local server that embeds the compiled scene and the same browser runtime the
renderer uses. Space plays and pauses, arrow keys step one frame, Home/End jump to the ends. Nothing
leaves your machine.

`serve` options: `--port`, `--host` (use `0.0.0.0` to expose on your network — see
[Security model](#security-model)), `--db`, `--database-url`, `--output-dir`, `--workers` (worker
processes to fork, default 1), `--concurrency` (jobs per worker), `--inline` (run jobs in the server
process instead of forking), `--scenes-dir`, `--allow-scene-files`, `--ffmpeg`, `--preset`, `--crf`.

Environment: `REELFORGE_DATABASE_URL` (Postgres, takes precedence), `REELFORGE_DB` (SQLite file,
default `.reelforge/reelforge.db`), `REELFORGE_OUTPUT_DIR` (default `.reelforge/out`),
`REELFORGE_FFMPEG`, `REELFORGE_FFPROBE`.
