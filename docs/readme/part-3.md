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
