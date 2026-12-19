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
