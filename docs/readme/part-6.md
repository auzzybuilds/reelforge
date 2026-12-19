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
