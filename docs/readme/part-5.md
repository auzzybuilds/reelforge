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
