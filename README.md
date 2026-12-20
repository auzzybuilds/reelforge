# Reelforge

**Code-first video rendering: write a typed scene definition in TypeScript, get a finished MP4 — and run renders as background jobs with live progress.**

[![CI](https://github.com/verkstaddev/reelforge/actions/workflows/ci.yml/badge.svg)](https://github.com/verkstaddev/reelforge/actions/workflows/ci.yml)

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
## Render service

```bash
reelforge serve --workers 2 --concurrency 2 --port 4310
# Reelforge API listening on http://127.0.0.1:4310
# Studio: http://127.0.0.1:4310/
# Workers: 2 process(es) × concurrency 2
```

`serve` starts the HTTP API, the WebSocket endpoint and the studio page, and forks `--workers` worker
processes that share the same database. Workers claim jobs atomically from the store, so you can also
run workers on other machines against the same Postgres database (`reelforge worker --database-url ...`).
`--inline` runs the queue inside the server process, which is handy for development and single-process
deployments.

- **Job states:** `queued`, `running`, `succeeded`, `failed`, `canceled`.
- **Retries:** a failed attempt is retried while `attempts < maxAttempts` (default 3) after
  `retryDelayMs × 2^(attempts−1)` (base 500 ms). Jobs that fail validation are not special-cased;
  set `maxAttempts: 1` if you do not want retries.
- **Cancellation:** cancelling a queued job marks it `canceled` immediately. Cancelling a running job
  sets a flag in the store that the worker polls every 250 ms; the renderer aborts, kills ffmpeg,
  deletes the partial file and marks the job `canceled`. A cancel request that arrives just after the
  render finished also wins: the output is removed and the job ends `canceled`. A job that was asked
  to cancel and then lost its worker is finished as `canceled`, never requeued.
- **Live updates across processes:** workers only write to the shared store, so the server bridges
  the gap with a lightweight store poller. It runs only while at least one WebSocket client or
  long-poll waiter is listening, and stops when nobody is. State changes from worker processes
  therefore reach WebSocket clients, long pollers and the studio within about 250 ms (set
  `externalPollMs` on `createApp` to change or disable it).
- **Stale jobs:** on start, a worker requeues `running` jobs whose heartbeat is older than
  `--stale-job-ms` (default 60 s), so a killed worker does not strand work.
- **Outputs:** one file per job, `<output-dir>/<jobId>.mp4`. The path is never sent to clients; the
  video is served through `/api/jobs/:id/video`.
- **Studio:** a single page (no framework) that lists templates and jobs, shows live progress bars
  over WebSocket, offers cancel and download buttons, and plays finished MP4s.

![Reelforge Studio](docs/assets/studio.jpg)
### HTTP API

All JSON responses are `{ ... }` on success and `{ "error": { "code": "...", "message": "..." } }` on
failure. Request bodies are capped at 1 MiB.

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/api/health` | `{ ok, name, version, uptimeSeconds, allowSceneFiles, templates }` |
| `GET` | `/api/templates` | Built-in templates with size, fps, frames and duration |
| `GET` | `/api/jobs?limit=50` | Newest jobs first (limit 1–200) |
| `POST` | `/api/jobs` | Create a job (title, template, scenePath or spec; optional options and maxAttempts) → `201 { job }` |
| `GET` | `/api/jobs/:id` | One job → `{ job }` |
| `GET` | `/api/jobs/:id/events?wait=15000&since=0` | Long poll: returns as soon as the job changes (within about 250 ms for changes made by worker processes) or the wait ends → `{ job }` |
| `GET` | `/api/jobs/:id/video` | Finished MP4. Supports `Range` (206), `ETag` / `If-None-Match` (304) and `HEAD`. `409` until the job succeeded |
| `DELETE` | `/api/jobs/:id` | Cancel → `202 { outcome: "canceled" or "requested", job }`; `409 ERR_ALREADY_FINISHED` for finished jobs |

A job body must contain exactly one source: `template` (a built-in name), `scenePath` (a `.ts`/`.mts`/
`.js`/`.mjs` file inside `--scenes-dir`, only accepted when the server runs with `--allow-scene-files`)
or `spec` (an inline `Video` object). Public job objects never include server paths; `videoUrl` is set
once the job succeeded.

```js
// Create a job, wait for it to finish, then download the MP4
const base = 'http://127.0.0.1:4310';
const res = await fetch(base + '/api/jobs', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ title: 'Launch', template: 'launch' }),
});
const { job } = await res.json();
const done = await (await fetch(base + '/api/jobs/' + job.id + '/events?wait=15000&since=0')).json();
// done.job.status is 'succeeded' when the render is ready, then:
const video = await fetch(base + '/api/jobs/' + job.id + '/video');
```
### WebSocket

Connect to `/ws` (optionally `/ws?jobId=ID` to subscribe to one job). On connect the server sends
`{ "type": "hello", name, version, time }`. Every job change (created, started, progress, retry,
terminal) is broadcast as `{ "type": "job", job: PublicJob }`. Clients can send
`{ "type": "subscribe", jobId: "ID" or null }` to change the filter and `{ "type": "ping" }` to get
`{ "type": "pong" }`. Slow clients that are not reading are skipped for progress updates (terminal
updates are always sent); the server pings every 30 s and drops dead sockets. Message size is capped
at 4 KiB, with at most 200 concurrent clients.

```js
const ws = new WebSocket('ws://127.0.0.1:4310/ws?jobId=' + id);
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.type === 'job') console.log(message.job.status, message.job.progress.percent);
};
```
## Library API

Everything exported from `reelforge` is usable without the CLI or the server.

```ts
import { BrowserPool, JobQueue, SqliteJobStore, createApp, createRenderRunner, renderVideo } from 'reelforge';
```

### Rendering

- `renderVideo(video, options): Promise<RenderResult>` — the whole pipeline. Options include `output`
  (required), `width`/`height`, `fps`, `from`/`to`, `crf`, `preset`, `ffmpegPath`, `workers` (1–16),
  `pool` (share a `BrowserPool`), `launch` (Playwright launch options), `signal` (abort), `baseDir`
  (for relative images), `allowRemoteImages`, `onProgress`, `onFrame`. Resolves with `{ output, frames,
  timelineFrames, width, height, fps, durationSeconds, elapsedMs, renderFps, bytes }`. Rejects with
  `RenderError` codes `ERR_OPTIONS`, `ERR_ABORTED` or `ERR_RENDER`; invalid definitions reject with
  `ValidationError` (`ERR_VALIDATION`). The output is written to `<output>.part` and renamed when
  ffmpeg exits cleanly, so a failed or cancelled render never leaves a half-written MP4 at `output`.
- `compileVideo(input, options?)` / `normalizeVideo(input)` — validate and normalise a definition into
  a `CompiledVideo` (`meta`, `scenes`, `timeline`), inlining local images and precomputing transitions.
- `applyRenderOverrides(compiled, { width, height, fps })` — rescale or retime an already compiled
  video; rejects aspect-ratio changes rather than stretching.
- `probeVideo(file)` — ffprobe metadata: `{ container, codec, width, height, pixelFormat, fps, frames,
  durationSeconds, sizeBytes, bitRate }`.
- `FrameEncoder` — the ffmpeg side on its own: `write(png)`, `finish()`, `abort()`, `framesWritten`,
  `stateName`, `stderrTail`. It rejects frames of the wrong size or that are not PNGs without
  corrupting the stream. `buildFfmpegArgs`, `readPngSize`, `defaultFfmpegPath` and `defaultFfprobePath`
  are exported too.
- `BrowserPool` — `new BrowserPool({ size, launch?, launchTimeoutMs? })`, `acquire(): Promise<BrowserLease>`,
  `stats()`, `close()`. A lease has `id`, `browser`, `reused`, `newPage({ width, height })` and
  `release()`. Each lease gets a fresh browser context (cookies and storage do not leak between
  renders), pages with a non-default viewport are resized, a disconnected browser is relaunched on the
  next acquire, and waiters are rejected with `ERR_POOL_CLOSED` on `close()`.
- `startPreviewServer({ video, port, host, baseDir? })` — the preview server behind `reelforge preview`.
- `runDoctor(options?)` — the checks behind `reelforge doctor`.

### Jobs

- `JobQueue` — `new JobQueue({ store, runner, concurrency?, workerId?, pollIntervalMs?, retryDelayMs?,
  maxAttempts?, staleJobMs?, now?, idGenerator?, logger? })`. Methods: `start()`, `stop()` (waits for
  active jobs and requeues them), `submit(input): Promise<JobRecord>`, `cancel(id): Promise<CancelResult>`,
  `get(id)`, `list(limit)`, `stats()`. Events: `job` (every state change) and `queue:error`.
- `JobStore` contract (`init`, `create`, `get`, `list`, `claimNext`, `progress`, `finalize`, `update`,
  `isCancelRequested`, `requestCancel`, `requeueStale`, `close`) with two implementations:
  `SqliteJobStore` (`new SqliteJobStore(path | { path, busyTimeoutMs? })`) and `PostgresJobStore`
  (`new PostgresJobStore(connectionString | { connectionString, maxConnections? })`). `createJobStore({
  sqlitePath, databaseUrl, defaultSqlitePath })` picks one; with a Postgres URL it dynamically imports
  the optional `pg` package.
- `createRenderRunner({ outputDir, pool?, workersPerJob?, ffmpegPath?, crf?, preset?, scenesDir?,
  allowSceneFiles?, loadSceneFile?, resolveTemplate?, cancelPollMs? })` — the default `JobRunner`:
  renders a template, inline spec or scene file into `<outputDir>/<jobId>.mp4`, and polls
  `ctx.shouldCancel()` every `cancelPollMs` (default 250 ms) so cancellation works from any process.
- `createApp({ store, queue, outputDir, templates?, studioDir?, allowSceneFiles?, longPollMs?,
  externalPollMs?, wsHeartbeatMs?, logger? })` — the HTTP + WebSocket app. Returns `{ server,
  listen(port?, host?), close() }`.

```ts
import { JobQueue, SqliteJobStore, createApp, createRenderRunner } from 'reelforge';

const store = new SqliteJobStore('.reelforge/reelforge.db');
await store.init();
const queue = new JobQueue({
  store,
  runner: createRenderRunner({ outputDir: '.reelforge/out', workersPerJob: 2 }),
  concurrency: 2,
});
await queue.start();
const app = createApp({ store, queue, outputDir: '.reelforge/out' });
const { url } = await app.listen(4310, '127.0.0.1');
```

### Errors, maths and helpers

- `ReelforgeError` with subclasses `ValidationError`, `RenderError`, `EncoderError`, `BrowserError`,
  `StoreError`; every error carries a stable `code` (`ERR_OPTIONS`, `ERR_VALIDATION`, `ERR_ABORTED`,
  `ERR_RENDER`, `ERR_ENCODER`, `ERR_LAUNCH`, `ERR_POOL_CLOSED`, `ERR_LEASE_RELEASED`,
  `ERR_BROWSER_DISCONNECTED`, `ERR_STORE`, `ERR_SCENE`, `ERR_PROBE`, ...).
- `applyEasing(easing, t)`, `easings`, `EASING_NAMES`, `cubicBezier(x1, y1, x2, y2)`, `isEasingName`.
- `buildTimeline(scenes, fps)`, `resolveFrame(timeline, frame)`, `framesForDuration`,
  `frameToTime`, `timeToFrame`, `clampFrame`, `sceneStartTime`.
- `evaluateNumber(track, time)`, `isKeyframeList`, `isSortedKeyframes`, `validateNumberTrack`.
- `parseColor`, `formatColor`, `normalizeColor`, `mixColor`, `withAlpha`, `paintToCss`, ...
- `getTemplate`, `listTemplates`, `templateNames`, `launchTemplate`, `socialTemplate`, `presets`.
- `benchmarkRender`, `benchmarkThroughput`, `benchmarkVideo`.
## Architecture

```
 scene.ts (Video)  ──►  validate + compile  ──►  CompiledVideo { meta, scenes, timeline }
                                                        │
                 ┌──────────────────────────────────────┴───────────────────────────────┐
                 │  CLI: reelforge render                Job service: serve / worker   │
                 │                                                                       │
                 │   FrameEncoder (ffmpeg stdin)  ◄──  ordered frame buffer  ◄──  N pages │
                 │        │                           (backpressure + onFrame)   │     │
                 │        │  PNG frames in timeline order                        │ Chromium
                 │        ▼                                                      │ (Playwright)
                 │   out.mp4.part ──► out.mp4                      runtime: paint(frame)  │
                 └───────────────────────────────────────────────────────────────┬──────┘
                                                                                 │
   HTTP + WS API (createApp) ◄── JobQueue ◄── JobStore (SQLite | Postgres) ◄── claim / progress / finalize
        │                          │
        ├── studio page            └── JobRunner: createRenderRunner ──► renderVideo(...) ──► <outputDir>/<id>.mp4
        ├── /api/jobs, /events, /video
        └── /ws (live job updates)
```

A render runs like this:

1. `compileVideo` validates the definition, resolves images (local files become data URLs), fills in
   defaults and builds the timeline: per-scene segments with start/end times, transition overlap and
   the exact frame count `round((sum(durations) − sum(overlaps)) × fps)`.
2. `renderVideo` acquires `workers` leases from a `BrowserPool`, prepares one page per lease (stage
   HTML + the browser runtime script + the compiled scene), and creates a `FrameEncoder`.
3. Each page pulls the next unassigned frame, calls `runtime.paint(frame)` (which rebuilds the scene
   DOM for that frame from the timeline) and screenshots it as PNG. Frames are buffered by index and
   written to ffmpeg strictly in order, with backpressure (`workers × 3` frames in flight), so the
   video timeline never depends on which worker was faster.
4. `FrameEncoder` pipes PNGs into `ffmpeg -f image2pipe -vcodec png -framerate <fps> -i pipe:0 -c:v
   libx264 -pix_fmt yuv420p -movflags +faststart`. On `finish()` it waits for a clean exit and renames
   the `.part` file. On any error or abort it kills ffmpeg and deletes the partial file.
5. The job runner reports progress through the queue, which persists it and broadcasts it over
   WebSocket and to long-polling clients.

Why headless Chromium instead of a canvas library? Text layout, gradients, blending, shadows, letter
spacing and web fonts come from a real browser engine, so what you author is what you get. The cost is
speed: a 1080p frame takes a screenshot and an encode. The `workers` option scales across CPU cores,
and the frame buffer keeps ffmpeg fed while pages render.

## Security model

Reelforge's API is meant for local use or a trusted network. What it does to stay safe by default:

- **Loopback by default.** `serve` and `preview` bind to `127.0.0.1`. When bound to loopback, requests
  with a non-loopback `Host` header are rejected (DNS-rebinding guard), and WebSocket upgrades require
  an allowed `Host` and `Origin`.
- **Origin checks on mutations.** `POST` and `DELETE` requests with a foreign `Origin` get `403`.
  Non-browser clients that send no `Origin` header are allowed.
- **No path traversal.** Video downloads are resolved and checked to be inside the output directory.
  Scene-file jobs must resolve (after `realpath`) to a file inside `--scenes-dir` with a `.ts`/`.mts`/
  `.js`/`.mjs` extension, and they are rejected entirely unless the server was started with
  `--allow-scene-files`. Rendering a scene file runs its code, so treat that flag as "run my code on
  the server".
- **Bounded inputs.** 1 MiB JSON body cap, 4 KiB WebSocket messages before parsing, 200 WebSocket
  clients, 200 scenes, 300 layers per scene, 4000 characters of text, 20 MB per image, 7680 px
  maximum dimension.
- **Headers.** Studio and preview pages are served with a Content-Security-Policy; API and preview
  responses set `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and the studio
  forbids framing.
- **Errors don't leak paths.** Public job objects omit `outputPath`; server errors return a generic
  message with a stable code and log details to stderr.

If you bind to `0.0.0.0`, put it behind a reverse proxy with authentication and TLS. There is no
built-in user system.

## Benchmarks

Measured with `npm run bench` on a small 2-core cloud VM, so treat these as a floor, not a ceiling. Raw
data and the generated table live in [docs/benchmarks.md](docs/benchmarks.md) and
[docs/benchmarks.json](docs/benchmarks.json).

- Environment: Intel Xeon E-2386G (2 cores), 3.8 GB RAM, Linux x64, Node v24.22.1, ffmpeg N-130314.

**1080p render speed** — 1920×1080 at 30 fps, 90 frames, crf 20, preset `veryfast`; wall-clock from
call to finished MP4 including browser start-up:

| Workers (pages) | Frames per second | Wall time | Output size |
| --- | --- | --- | --- |
| 1 | 2.00 | 44.98 s | 375 KB |
| 2 | 3.86 | 23.34 s | 375 KB |

**Job throughput** — 4 clips of 45 frames (1920×1080, crf 26, preset `ultrafast`) through a real queue
with concurrency 2, SQLite store and the default render runner:

| Clips | Frames per clip | Concurrency | Total time | Clips per minute | Failures |
| --- | --- | --- | --- | --- | --- |
| 4 | 45 | 2 | 61.04 s | 3.93 | 0 |

Two pages per render nearly double throughput on a 2-core box; more workers only help while cores are
free. ffmpeg, Chromium and the PNG pipe all compete for the same CPU. For faster output use a faster
x264 preset, a higher CRF, a smaller size, or shorter `--from`/`--to` ranges for drafts.
## Tests

```bash
npm test          # unit tests, then end-to-end tests (needs ffmpeg + Chromium)
npm run test:unit # fast: timeline, easing, tracks, validation, compile, queue, SQLite store, API, preview, encoder helpers
npm run test:e2e  # real renders + ffprobe, browser pool, runtime parity, templates, CLI, workers, live service
```

**241 tests** (187 unit + 54 end-to-end), all passing; the suite takes about 55 seconds on a 2-core
VM. The Postgres store has 5 contract tests that run when `TEST_DATABASE_URL` is set and are skipped
otherwise.

What the tests actually check:

- **Timeline math:** frame counts, transition overlap, retiming, boundary frames, invalid overlaps.
- **Easing and tracks:** named curves match their formulas, bezier curves are monotonic and bounded,
  keyframe holds, interpolation and validation errors.
- **Validation and compile:** every layer field, limits, error paths, gradient and colour parsing,
  image inlining and size limits.
- **Queue and SQLite store:** atomic claim from two connections, concurrent workers, retries with
  backoff, cancel while queued and while running, stale-job requeue, heartbeats, persistence across
  reopen, corrupt-row resilience.
- **HTTP API and preview server:** every route, long polling, range requests, ETags, origin and host
  checks, path traversal attempts, body limits, WebSocket subscribe/ping, CSP headers.
- **Encoder:** PNG size checks, ffmpeg argument construction, a real MP4 probed with ffprobe, `.part`
  handling, abort and error paths.
- **Browser pool (real Chromium):** reuse, private contexts, queueing, close semantics, relaunch after
  a crash, launch failures.
- **Runtime parity:** the browser runtime is compared with the TypeScript implementation for all 31
  easings, a bezier curve and every frame of a video; DOM output is checked for each layer type,
  shape, enter/exit preset and transition; repeated paints produce byte-identical PNGs.
- **End to end:** a 30-frame MP4 probed for size, duration, codec and pixel format; 9:16 output; fps
  retiming; frame ranges; identical frames with 1 and 2 workers; cancellation leaves no files;
  templates render distinct full-resolution frames; the CLI renders a scene file and a template;
  two worker processes drain a shared SQLite queue; a dead worker's job is recovered; scene file
  jobs are refused without the flag and path escapes are rejected; the live service streams progress
  over WebSocket, long-polls, serves range requests and cancels a running job; and the default
  `serve` mode (API server plus forked worker process) streams live progress, long-polls and cancels
  a running job across processes.

CI runs on GitHub Actions (`.github/workflows/ci.yml`): Ubuntu, Node 24, ffmpeg from apt, Chromium for
Playwright, then `typecheck`, `lint`, `build`, `test` and `demo`, with the rendered demo media
uploaded as an artifact.

## Demo media

`npm run demo` renders the two demo videos and all previews in `docs/`. The JPEG stills are committed
and shown in this README; the videos, GIFs and their sizes below are from the latest local run:

- `docs/demo/launch.mp4` — launch template, 1920×1080, 30 fps, 318 frames, 10.6 s, H.264 / yuv420p, ~1.0 MB (generated, git-ignored)
- `docs/demo/social.mp4` — social template, 1080×1920, 30 fps, 204 frames, 6.8 s, H.264 / yuv420p, ~0.9 MB (generated, git-ignored)
- `docs/assets/launch.gif` (~1.6 MB), `docs/assets/social.gif` (~0.7 MB) — animated previews (generated, git-ignored)
- `docs/assets/launch-1-title.jpg`, `launch-2-features.jpg`, `launch-3-outro.jpg` — launch stills (committed)
- `docs/assets/social-1-hook.jpg`, `social-2-points.jpg`, `social-3-cta.jpg` — social stills (committed)
- `docs/assets/studio.jpg` — the studio page with finished jobs (committed)

The studio screenshot is taken from a live `serve` session; the two small clips rendered for it are
removed afterwards.

## What this does not do

- **No audio.** Videos are silent; there is no audio track, volume or music support.
- **No real-time playback engine or interactive timeline UI.** Preview is frame-by-frame scrubbing of
  the same runtime; there is no drag-and-drop editor.
- **Not a general-purpose NLE.** No video clips as layers, no keyframed masks, filters or effects
  beyond the listed layer properties, no 3D, no motion blur, no subtitles.
- **No font management.** It uses fonts already installed on the machine through a portable sans-serif
  stack; renders on different machines can differ if fonts or Chromium versions differ.
- **No authentication, users or multi-tenancy.** The API is for local or trusted networks; put it
  behind your own proxy if you expose it. Any client that can reach the API can submit render jobs
  (inline specs and templates) and consume CPU.
- **No cloud storage or CDN.** Outputs stay in the local output directory.
- **No H.265/VP9/AV1 or GIF export** from the renderer (the demo GIFs are made with ffmpeg separately).
- **No resumable renders.** A cancelled or failed job restarts from frame 0 on retry.
- **No Windows-specific testing.** The code avoids shell strings and uses `spawn`/`execFile` directly,
  and CI runs on Linux; Windows and macOS are expected to work but are not covered by CI.
- **No bounded disk usage.** Finished MP4s are kept until you delete them; there is no automatic
  retention policy.
- **Not suited to very long videos in one job.** The whole timeline is held in memory as compiled
  scenes, and each frame is a full-page screenshot; multi-minute 4K renders are slow and untested.

## License

[MIT](LICENSE)
