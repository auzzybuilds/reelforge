# Contributing to Reelforge

Thanks for taking a look. Reelforge is small on purpose: a typed scene model, a deterministic render
pipeline, a job queue and a thin HTTP/WebSocket API. Contributions that keep it that way are welcome.

## Development setup

Requirements: Node.js 22.13 or newer (the job store uses the built-in `node:sqlite`), `ffmpeg` and
`ffprobe` with `libx264`, and Chromium for Playwright.

```bash
npm install
npm run setup          # downloads the Chromium build used by playwright-core
npm run doctor         # checks Node, ffmpeg, ffprobe and Chromium
```

| Command | What it does |
| --- | --- |
| `npm run typecheck` | Strict TypeScript check, no emit |
| `npm run lint` | ESLint over `src`, `test`, `scripts` and `examples` |
| `npm run build` | Emits `dist/` and copies the studio assets |
| `npm test` | Unit tests, then end-to-end tests (needs ffmpeg and Chromium) |
| `npm run test:unit` | Fast tests only: timeline math, easing, tracks, queue, stores, HTTP API |
| `npm run test:e2e` | Real renders, browser pool, worker processes and the live service |
| `npm run demo` | Rebuilds the demo videos and screenshots in `docs/` |
| `npm run bench` | Rebuilds the benchmark numbers in `docs/benchmarks.md` |

The Postgres store tests are skipped unless `TEST_DATABASE_URL` points at a throwaway database:

```bash
TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/reelforge_test npm run test:unit
```

## Ground rules

- **Keep the scene model plain data.** A `Video` must stay JSON-serialisable, because jobs carry it
  through the queue and over HTTP. No functions, class instances or DOM nodes in a scene definition.
- **Keep rendering deterministic.** The same scene, frame and output size must produce the same
  pixels. Do not use `Math.random()`, `Date.now()` or `requestAnimationFrame` in the browser runtime.
- **Keep the browser runtime and the TypeScript code in sync.** `src/browser/runtime.ts` mirrors
  easing, track evaluation and timeline resolution from `src/easing.ts`, `src/tracks.ts` and
  `src/timeline.ts`. Change one, change the other; `test/e2e/runtime.test.ts` compares them frame by
  frame and fails when they drift.
- **Do not weaken the security posture of the servers.** The API binds to loopback by default, checks
  `Host` and `Origin`, confines output and scene files to configured directories, caps request bodies
  and WebSocket payloads, and refuses scene file jobs unless explicitly enabled. New endpoints need
  the same treatment and tests for it.
- **Add tests with behaviour.** Bug fixes get a regression test. New options get a test that would
  fail without the option. End-to-end tests should use tiny videos (a handful of frames) so the
  suite stays fast.
- **Match the existing style.** TypeScript strict mode, explicit return types on exported functions,
  short comments that explain *why*, no new runtime dependencies without a strong reason. The runtime
  dependencies are `playwright-core`, `ws` and the optional `pg`.

## Pull requests

1. Fork, branch, make your change.
2. Run `npm run typecheck && npm run lint && npm run build && npm test`.
3. Describe what changed and how you checked it. Screenshots or a rendered frame help for anything
   that touches visuals.
4. Keep commits focused; one concern per commit.

## Reporting issues

Include your OS, Node version, `ffmpeg -version` output, the scene definition (or a small reproduction)
and the full error output. For rendering mismatches, say which frame and what you expected to see.

## Code of conduct

Be direct, be kind, assume good faith. Harassment or personal attacks are not welcome here.
