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
