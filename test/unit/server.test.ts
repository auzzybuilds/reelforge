import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import WebSocket from 'ws';
import { JobQueue } from '../../src/jobs/queue.js';
import type { JobRunner } from '../../src/jobs/types.js';
import { createApp, parseRangeHeader, type AppOptions, type ReelforgeApp } from '../../src/server/app.js';
import { delay, freePort, makeTempDir, tinyVideo, waitFor } from '../helpers.js';
import { MemoryJobStore } from '../memory-store.js';

interface TestApp {
  readonly app: ReelforgeApp;
  readonly store: MemoryJobStore;
  readonly queue: JobQueue;
  readonly url: string;
  readonly port: number;
  readonly dir: string;
  close(): Promise<void>;
}

async function startTestApp(overrides: Partial<AppOptions> = {}, runner?: JobRunner): Promise<TestApp> {
  const temp = await makeTempDir('reelforge-api-');
  const store = new MemoryJobStore();
  await store.init();
  const queue = new JobQueue({
    store,
    runner: runner ?? (async (job) => ({ outputPath: path.join(temp.dir, `${job.id}.mp4`), outputBytes: 10 })),
    pollIntervalMs: 5,
    staleJobMs: 0,
    workerId: 'api-test-worker',
  });
  const app = createApp({ store, queue, outputDir: temp.dir, longPollMs: 2000, ...overrides });
  const address = await app.listen(0, '127.0.0.1');
  return {
    app,
    store,
    queue,
    url: address.url,
    port: address.port,
    dir: temp.dir,
    async close() {
      await queue.stop();
      await app.close();
      await queue.stop();
      await temp.cleanup();
    },
  };
}

function jsonRequest(url: string, method: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function rawRequest(options: http.RequestOptions, body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', ...options }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function connectWs(url: string, headers: Record<string, string> = {}): Promise<{ ws: WebSocket; inbox: any[]; next: () => Promise<any> }> {
  const ws = new WebSocket(url, { headers });
  const inbox: any[] = [];
  const waiters: ((msg: any) => void)[] = [];
  ws.on('message', (data) => {
    const parsed = JSON.parse(String(data));
    const waiter = waiters.shift();
    if (waiter) waiter(parsed);
    else inbox.push(parsed);
  });
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => reject(new Error(`unexpected response ${res.statusCode}`)));
  });
  return {
    ws,
    inbox,
    next: (): Promise<any> => (inbox.length > 0 ? Promise.resolve(inbox.shift()) : new Promise((resolve) => waiters.push(resolve))),
  };
}

describe('parseRangeHeader', () => {
  it('parses closed, open-ended and suffix ranges', () => {
    assert.deepEqual(parseRangeHeader('bytes=0-9', 100), { start: 0, end: 9 });
    assert.deepEqual(parseRangeHeader('bytes=10-', 100), { start: 10, end: 99 });
    assert.deepEqual(parseRangeHeader('bytes=-10', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRangeHeader('bytes=90-500', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRangeHeader('bytes=-500', 100), { start: 0, end: 99 });
    assert.deepEqual(parseRangeHeader('bytes=99-99', 100), { start: 99, end: 99 });
  });

  it('returns null without a range header', () => {
    assert.equal(parseRangeHeader(undefined, 100), null);
    assert.equal(parseRangeHeader('', 100), null);
    assert.equal(parseRangeHeader('   ', 100), null);
  });

  it('rejects malformed or unsatisfiable ranges', () => {
    for (const header of ['items=0-5', 'bytes=5-2', 'bytes=100-', 'bytes=-0', 'bytes=-', 'bytes=0-1,4-5', 'bytes=a-b', 'bytes=0-1.5']) {
      assert.equal(parseRangeHeader(header, 100), 'invalid', header);
    }
    assert.equal(parseRangeHeader('bytes=0-0', 0), 'invalid');
  });
});

describe('HTTP API', () => {
  it('serves the health and templates endpoints', async () => {
    const t = await startTestApp();
    try {
      const health = await fetch(`${t.url}/api/health`);
      assert.equal(health.status, 200);
      assert.equal(health.headers.get('content-type'), 'application/json; charset=utf-8');
      assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(health.headers.get('x-frame-options'), 'DENY');
      assert.equal(health.headers.get('referrer-policy'), 'no-referrer');
      assert.equal(health.headers.get('cache-control'), 'no-store');
      const body = (await health.json()) as any;
      assert.equal(body.ok, true);
      assert.equal(body.name, 'reelforge');
      assert.deepEqual(body.templates, ['launch', 'social']);
      assert.equal(body.allowSceneFiles, false);

      const templates = (await (await fetch(`${t.url}/api/templates`)).json()) as any;
      assert.equal(templates.templates.length, 2);
      assert.equal(templates.templates[0].name, 'launch');
      assert.equal(templates.templates[0].width, 1920);
      assert.equal(templates.templates[0].frames, 318);
      assert.equal(templates.templates[1].name, 'social');
      assert.equal(templates.templates[1].height, 1920);
      assert.equal(templates.templates[1].frames, 204);
    } finally {
      await t.close();
    }
  });

  it('serves the studio page and assets with a strict CSP', async () => {
    const t = await startTestApp();
    try {
      const page = await fetch(`${t.url}/`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type') ?? '', /text\/html/);
      const csp = page.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /frame-ancestors 'none'/);
      const html = await page.text();
      assert.match(html, /Reelforge Studio/);
      assert.doesNotMatch(html, /<script(?![^>]*src=)[^>]*>/, 'the studio page must not contain inline scripts');
      assert.equal(page.headers.get('x-content-type-options'), 'nosniff');

      const js = await fetch(`${t.url}/assets/app.js`);
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type') ?? '', /javascript/);
      assert.match(await js.text(), /WebSocket/);

      const css = await fetch(`${t.url}/assets/styles.css`);
      assert.equal(css.status, 200);
      assert.match(css.headers.get('content-type') ?? '', /text\/css/);

      const favicon = await fetch(`${t.url}/favicon.ico`);
      assert.equal(favicon.status, 204);

      const head = await fetch(`${t.url}/`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), '');
    } finally {
      await t.close();
    }
  });

  it('does not expose files outside the studio asset allowlist', async () => {
    const t = await startTestApp();
    try {
      for (const p of ['/assets/../server/app.ts', '/assets/%2e%2e/%2e%2e/package.json', '/package.json', '/src/server/app.ts', '/assets/app.js.map', '/assets/', '/assets']) {
        const res = await fetch(`${t.url}${p}`);
        assert.equal(res.status, 404, `${p} should be 404`);
        const body = await res.text();
        assert.doesNotMatch(body, /createApp|"dependencies"/);
      }
    } finally {
      await t.close();
    }
  });

  it('creates jobs from templates and returns the public shape only', async () => {
    const t = await startTestApp();
    try {
      const res = await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch', title: 'Launch cut' });
      assert.equal(res.status, 201);
      const { job } = (await res.json()) as any;
      assert.equal(job.title, 'Launch cut');
      assert.equal(job.template, 'launch');
      assert.equal(job.status, 'queued');
      assert.equal(job.videoUrl, null);
      assert.equal('outputPath' in job, false);
      assert.equal('spec' in job, false);
      assert.equal('workerId' in job, false);

      const fetched = (await (await fetch(`${t.url}/api/jobs/${job.id}`)).json()) as any;
      assert.equal(fetched.job.id, job.id);
      const listed = (await (await fetch(`${t.url}/api/jobs?limit=10`)).json()) as any;
      assert.equal(listed.jobs.length, 1);
      assert.equal(listed.jobs[0].id, job.id);
      assert.equal((await fetch(`${t.url}/api/jobs?limit=0`)).status, 400);
      assert.equal((await fetch(`${t.url}/api/jobs?limit=abc`)).status, 400);
      assert.equal((await fetch(`${t.url}/api/jobs/does-not-exist`)).status, 404);
    } finally {
      await t.close();
    }
  });

  it('validates POST /api/jobs bodies', async () => {
    const t = await startTestApp();
    try {
      const post = (body: unknown, headers: Record<string, string> = {}): Promise<Response> => jsonRequest(`${t.url}/api/jobs`, 'POST', body, headers);
      assert.equal((await fetch(`${t.url}/api/jobs`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{}' })).status, 415);
      assert.equal((await fetch(`${t.url}/api/jobs`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{not json' })).status, 400);
      assert.equal((await post([1, 2])).status, 400);
      assert.equal((await post({})).status, 400);
      assert.equal((await post({ template: 'launch', scenePath: 'x.ts' })).status, 400);
      assert.equal((await post({ template: 'launch', extra: 1 })).status, 400);

      const unknown = await post({ template: 'nope' });
      assert.equal(unknown.status, 404);
      const unknownBody = (await unknown.json()) as any;
      assert.equal(unknownBody.error.code, 'ERR_UNKNOWN_TEMPLATE');
      assert.deepEqual(unknownBody.error.available, ['launch', 'social']);

      assert.equal((await post({ template: 42 })).status, 400);
      assert.equal((await post({ template: 'launch', options: { width: 'wide' } })).status, 400);
      assert.equal((await post({ template: 'launch', options: { nope: 1 } })).status, 400);
      assert.equal((await post({ template: 'launch', maxAttempts: 'three' })).status, 400);
      assert.equal((await post({ template: 'launch', title: 5 })).status, 400);

      const badSpec = await post({ spec: { meta: { width: 1, height: 1, fps: 0 }, scenes: [] } });
      assert.equal(badSpec.status, 400);
      const badSpecBody = (await badSpec.json()) as any;
      assert.equal(badSpecBody.error.code, 'ERR_INVALID_SCENE');
      assert.ok(badSpecBody.error.issues.length >= 2);

      const disabled = await post({ scenePath: 'scenes/demo.ts' });
      assert.equal(disabled.status, 403);
      assert.equal(((await disabled.json()) as any).error.code, 'ERR_SCENE_FILES_DISABLED');

      const big = await post({ template: 'launch', title: 'x'.repeat(1024 * 1024 + 10) });
      assert.equal(big.status, 413);

      const good = await post({ spec: tinyVideo(), options: { width: 640, height: 360, fps: 15 }, maxAttempts: 2 });
      assert.equal(good.status, 201);
      const goodBody = (await good.json()) as any;
      assert.deepEqual(goodBody.job.options, { width: 640, height: 360, fps: 15 });
      assert.equal(goodBody.job.maxAttempts, 2);
      assert.equal(goodBody.job.title, 'tiny');
      assert.equal(t.store.jobs.size, 1, 'only the one valid job is stored');
    } finally {
      await t.close();
    }
  });

  it('accepts scenePath jobs only when scene files are enabled', async () => {
    const t = await startTestApp({ allowSceneFiles: true });
    try {
      const res = await jsonRequest(`${t.url}/api/jobs`, 'POST', { scenePath: 'demo.ts' });
      assert.equal(res.status, 201);
      const body = (await res.json()) as any;
      assert.equal(body.job.scenePath, 'demo.ts');
      assert.equal(body.job.title, 'demo.ts');
      const health = (await (await fetch(`${t.url}/api/health`)).json()) as any;
      assert.equal(health.allowSceneFiles, true);
    } finally {
      await t.close();
    }
  });

  it('cancels queued jobs over HTTP', async () => {
    const t = await startTestApp();
    try {
      const created = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
      const res = await fetch(`${t.url}/api/jobs/${created.job.id}`, { method: 'DELETE' });
      assert.equal(res.status, 202);
      const body = (await res.json()) as any;
      assert.equal(body.outcome, 'canceled');
      assert.equal(body.job.status, 'canceled');
      const again = await fetch(`${t.url}/api/jobs/${created.job.id}`, { method: 'DELETE' });
      assert.equal(again.status, 409);
      assert.equal(((await again.json()) as any).error.code, 'ERR_ALREADY_FINISHED');
      assert.equal((await fetch(`${t.url}/api/jobs/nope`, { method: 'DELETE' })).status, 404);
    } finally {
      await t.close();
    }
  });

  it('requests cancellation of running jobs over HTTP', async () => {
    let startedResolve: () => void = () => undefined;
    const started = new Promise<void>((resolve) => {
      startedResolve = resolve;
    });
    const runner: JobRunner = async (_job, ctx) => {
      startedResolve();
      await new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
      return { outputPath: 'never', outputBytes: 0 };
    };
    const t = await startTestApp({}, runner);
    try {
      await t.queue.start();
      const created = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
      await started;
      const res = await fetch(`${t.url}/api/jobs/${created.job.id}`, { method: 'DELETE' });
      assert.equal(res.status, 202);
      assert.equal(((await res.json()) as any).outcome, 'requested');
      await waitFor(async () => (await (await fetch(`${t.url}/api/jobs/${created.job.id}`)).json() as any).job.status === 'canceled', {
        label: 'job canceled',
      });
    } finally {
      await t.close();
    }
  });

  it('serves polling events, including long-poll waits', async () => {
    const t = await startTestApp();
    try {
      const created = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
      const id = created.job.id;
      const snapshot = (await (await fetch(`${t.url}/api/jobs/${id}/events`)).json()) as any;
      assert.equal(snapshot.job.status, 'queued');
      assert.equal((await fetch(`${t.url}/api/jobs/nope/events`)).status, 404);
      assert.equal((await fetch(`${t.url}/api/jobs/${id}/events?wait=abc`)).status, 400);
      assert.equal((await fetch(`${t.url}/api/jobs/${id}/events?since=abc`)).status, 400);

      // Long poll that resolves when the job changes.
      const startedAt = Date.now();
      const waiting = fetch(`${t.url}/api/jobs/${id}/events?wait=3000&since=${created.job.updatedAt}`);
      await delay(60);
      await fetch(`${t.url}/api/jobs/${id}`, { method: 'DELETE' });
      const updated = (await (await waiting).json()) as any;
      assert.equal(updated.job.status, 'canceled');
      assert.ok(Date.now() - startedAt < 2500, 'long poll should return as soon as the job changes');

      // Long poll that times out returns the current state of a still-running job.
      const fresh = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'social' })).json()) as any;
      const timeoutStart = Date.now();
      const timedOut = (await (await fetch(`${t.url}/api/jobs/${fresh.job.id}/events?wait=80&since=${fresh.job.updatedAt}`)).json()) as any;
      assert.equal(timedOut.job.id, fresh.job.id);
      assert.equal(timedOut.job.status, 'queued');
      assert.ok(Date.now() - timeoutStart >= 60, 'the long poll should wait before timing out');

      // Terminal jobs return immediately even when a wait is requested.
      const immediateStart = Date.now();
      const terminal = (await (await fetch(`${t.url}/api/jobs/${id}/events?wait=2000`)).json()) as any;
      assert.equal(terminal.job.status, 'canceled');
      assert.ok(Date.now() - immediateStart < 500);
    } finally {
      await t.close();
    }
  });

  it('streams finished videos with range support', async () => {
    const t = await startTestApp();
    try {
      const created = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
      const id = created.job.id;
      assert.equal((await fetch(`${t.url}/api/jobs/${id}/video`)).status, 409, 'not ready while queued');
      assert.equal((await fetch(`${t.url}/api/jobs/nope/video`)).status, 404);

      const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
      const file = path.join(t.dir, `${id}.mp4`);
      await writeFile(file, payload);
      await t.store.update(id, { status: 'succeeded', outputPath: file, outputBytes: payload.length, finishedAt: Date.now() }, Date.now());

      const job = (await (await fetch(`${t.url}/api/jobs/${id}`)).json()) as any;
      assert.equal(job.job.videoUrl, `/api/jobs/${id}/video`);

      const full = await fetch(`${t.url}/api/jobs/${id}/video`);
      assert.equal(full.status, 200);
      assert.equal(full.headers.get('content-type'), 'video/mp4');
      assert.equal(full.headers.get('accept-ranges'), 'bytes');
      assert.equal(full.headers.get('content-length'), String(payload.length));
      assert.equal(Buffer.from(await full.arrayBuffer()).toString(), payload.toString());
      const etag = full.headers.get('etag');
      assert.ok(etag);

      const partial = await fetch(`${t.url}/api/jobs/${id}/video`, { headers: { Range: 'bytes=5-9' } });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers.get('content-range'), `bytes 5-9/${payload.length}`);
      assert.equal(partial.headers.get('content-length'), '5');
      assert.equal(await partial.text(), '56789');

      const suffix = await fetch(`${t.url}/api/jobs/${id}/video`, { headers: { Range: 'bytes=-4' } });
      assert.equal(suffix.status, 206);
      assert.equal(await suffix.text(), 'wxyz');

      const openEnded = await fetch(`${t.url}/api/jobs/${id}/video`, { headers: { Range: 'bytes=30-' } });
      assert.equal(openEnded.status, 206);
      assert.equal(await openEnded.text(), 'uvwxyz');

      const bad = await fetch(`${t.url}/api/jobs/${id}/video`, { headers: { Range: 'bytes=999-1000' } });
      assert.equal(bad.status, 416);
      assert.equal(bad.headers.get('content-range'), `bytes */${payload.length}`);

      const notModified = await fetch(`${t.url}/api/jobs/${id}/video`, { headers: { 'If-None-Match': etag! } });
      assert.equal(notModified.status, 304);

      const head = await fetch(`${t.url}/api/jobs/${id}/video`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('content-length'), String(payload.length));
      assert.equal(await head.text(), '');
    } finally {
      await t.close();
    }
  });

  it('refuses to serve files outside the output directory or missing files', async () => {
    const t = await startTestApp();
    const other = await makeTempDir('reelforge-outside-');
    try {
      const outsideFile = path.join(other.dir, 'secret.mp4');
      await writeFile(outsideFile, 'top secret');
      const a = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
      await t.store.update(a.job.id, { status: 'succeeded', outputPath: outsideFile, outputBytes: 10 }, Date.now());
      const res = await fetch(`${t.url}/api/jobs/${a.job.id}/video`);
      assert.equal(res.status, 404);
      assert.doesNotMatch(await res.text(), /top secret/);

      const b = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'social' })).json()) as any;
      await t.store.update(b.job.id, { status: 'succeeded', outputPath: path.join(t.dir, 'missing.mp4'), outputBytes: 10 }, Date.now());
      const missing = await fetch(`${t.url}/api/jobs/${b.job.id}/video`);
      assert.equal(missing.status, 410);

      const c = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'social' })).json()) as any;
      await t.store.update(c.job.id, { status: 'failed', error: 'nope' }, Date.now());
      assert.equal((await fetch(`${t.url}/api/jobs/${c.job.id}/video`)).status, 409);
    } finally {
      await t.close();
      await other.cleanup();
    }
  });

  it('returns 405 with an Allow header for unsupported methods', async () => {
    const t = await startTestApp();
    try {
      const put = await fetch(`${t.url}/api/jobs`, { method: 'PUT' });
      assert.equal(put.status, 405);
      assert.equal(put.headers.get('allow'), 'GET, POST, HEAD');
      assert.equal(((await put.json()) as any).error.code, 'ERR_METHOD_NOT_ALLOWED');
      const del = await fetch(`${t.url}/api/health`, { method: 'DELETE' });
      assert.equal(del.status, 405);
      assert.equal(del.headers.get('allow'), 'GET, HEAD');
      assert.equal((await fetch(`${t.url}/`, { method: 'POST' })).status, 405);
      assert.equal((await fetch(`${t.url}/api/templates`, { method: 'PATCH' })).status, 405);
    } finally {
      await t.close();
    }
  });

  it('rejects foreign Host headers, cross-origin writes and unknown routes', async () => {
    const t = await startTestApp();
    try {
      const foreignHost = await rawRequest({ port: t.port, path: '/api/health', method: 'GET', headers: { Host: 'evil.example' } });
      assert.equal(foreignHost.status, 403);
      assert.match(foreignHost.body, /ERR_HOST/);

      const rebinding = await rawRequest({ port: t.port, path: '/', method: 'GET', headers: { Host: `evil.example:${t.port}` } });
      assert.equal(rebinding.status, 403);

      const crossOriginPost = await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' }, { Origin: 'http://evil.example' });
      assert.equal(crossOriginPost.status, 403);
      assert.equal(((await crossOriginPost.json()) as any).error.code, 'ERR_ORIGIN');

      const created = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' }, { Origin: t.url })).json()) as any;
      assert.ok(created.job.id);
      const crossDelete = await fetch(`${t.url}/api/jobs/${created.job.id}`, { method: 'DELETE', headers: { Origin: 'http://evil.example' } });
      assert.equal(crossDelete.status, 403);
      assert.equal((await fetch(`${t.url}/api/jobs/${created.job.id}`)).status, 200, 'the job was not cancelled by the cross-origin request');

      const missing = await fetch(`${t.url}/api/nope`);
      assert.equal(missing.status, 404);
      assert.equal(((await missing.json()) as any).error.code, 'ERR_NOT_FOUND');
    } finally {
      await t.close();
    }
  });

  it('rejects malformed job ids without touching the store', async () => {
    const t = await startTestApp();
    try {
      assert.equal((await fetch(`${t.url}/api/jobs/${encodeURIComponent('../etc/passwd')}`)).status, 404);
      assert.equal((await fetch(`${t.url}/api/jobs/%E0%A4%A`)).status, 400);
      assert.equal((await fetch(`${t.url}/api/jobs/${'a'.repeat(200)}`)).status, 404);
      assert.equal(await t.store.get('etc'), null);
    } finally {
      await t.close();
    }
  });
});

describe('WebSocket API', () => {
  it('sends a hello and job updates to connected clients', async () => {
    const t = await startTestApp();
    try {
      const client = await connectWs(`${t.url.replace('http', 'ws')}/ws`, { Origin: t.url });
      try {
        const hello = await client.next();
        assert.equal(hello.type, 'hello');
        assert.equal(hello.name, 'reelforge');

        const created = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
        const update = await client.next();
        assert.equal(update.type, 'job');
        assert.equal(update.job.id, created.job.id);
        assert.equal(update.job.status, 'queued');
        assert.equal('outputPath' in update.job, false);

        // Ping/pong keeps the socket useful for liveness checks.
        client.ws.send(JSON.stringify({ type: 'ping' }));
        await waitFor(() => client.inbox.some((m) => m.type === 'pong'), { label: 'pong' });
      } finally {
        client.ws.close();
      }
    } finally {
      await t.close();
    }
  });

  it('filters updates by jobId and supports subscribe messages', async () => {
    const t = await startTestApp();
    try {
      const first = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
      const second = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'social' })).json()) as any;
      const client = await connectWs(`${t.url.replace('http', 'ws')}/ws?jobId=${first.job.id}`, { Origin: t.url });
      try {
        await client.next(); // hello
        // A different job changes: nothing is delivered to this client.
        await fetch(`${t.url}/api/jobs/${second.job.id}`, { method: 'DELETE' });
        await delay(60);
        assert.equal(client.inbox.length, 0, 'updates for other jobs must not be delivered');

        await fetch(`${t.url}/api/jobs/${first.job.id}`, { method: 'DELETE' });
        const update = await client.next();
        assert.equal(update.job.id, first.job.id);
        assert.equal(update.job.status, 'canceled');

        // Switch the filter to a third job. Events for other jobs stay hidden.
        const third = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
        await delay(50);
        assert.equal(client.inbox.length, 0, 'the third job does not match the filter yet');
        client.ws.send(JSON.stringify({ type: 'subscribe', jobId: third.job.id }));
        await delay(30);
        const fourth = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'social' })).json()) as any;
        await delay(50);
        assert.equal(client.inbox.length, 0, 'the fourth job does not match the new filter');
        await t.queue.cancel(third.job.id);
        const filtered = await client.next();
        assert.equal(filtered.job.id, third.job.id);
        assert.equal(filtered.job.status, 'canceled');

        // Clearing the filter delivers every job again.
        client.ws.send(JSON.stringify({ type: 'subscribe', jobId: null }));
        await delay(30);
        const queued = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'launch' })).json()) as any;
        const anyUpdate = await client.next();
        assert.equal(anyUpdate.job.id, queued.job.id);
        assert.notEqual(anyUpdate.job.id, fourth.job.id);
      } finally {
        client.ws.close();
      }
    } finally {
      await t.close();
    }
  });

  it('rejects cross-origin upgrades, bad paths and malformed messages', async () => {
    const t = await startTestApp();
    const wsUrl = `${t.url.replace('http', 'ws')}/ws`;
    try {
      await assert.rejects(() => connectWs(wsUrl, { Origin: 'http://evil.example' }), /403/);
      await assert.rejects(() => connectWs(wsUrl, { Host: 'evil.example' }), /403/);
      await assert.rejects(() => connectWs(`${t.url.replace('http', 'ws')}/other`, { Origin: t.url }), /404/);

      const client = await connectWs(wsUrl, { Origin: t.url });
      try {
        await client.next();
        client.ws.send('not json');
        client.ws.send(JSON.stringify({ type: 'subscribe', jobId: '../bad id' }));
        client.ws.send(JSON.stringify([1, 2, 3]));
        client.ws.send(JSON.stringify({ type: 'ping' }));
        await waitFor(() => client.inbox.some((m) => m.type === 'pong'), { label: 'pong after junk' });
        assert.equal(client.ws.readyState, WebSocket.OPEN);
      } finally {
        client.ws.close();
      }
    } finally {
      await t.close();
    }
  });

  it('rejects oversized WebSocket messages without crashing', async () => {
    const t = await startTestApp();
    try {
      const client = await connectWs(`${t.url.replace('http', 'ws')}/ws`, { Origin: t.url });
      await client.next();
      client.ws.send('x'.repeat(10_000));
      await new Promise<void>((resolve) => client.ws.once('close', () => resolve()));
      const health = await fetch(`${t.url}/api/health`);
      assert.equal(health.status, 200);
    } finally {
      await t.close();
    }
  });

  it('emits progress updates to WebSocket clients when jobs run', async () => {
    const runner: JobRunner = async (job, ctx) => {
      ctx.onProgress({ frame: 0, totalFrames: 4, renderedFrames: 2, percent: 50, fps: 10, etaSeconds: 0.2, elapsedMs: 100 });
      await delay(20);
      return { outputPath: `/tmp/${job.id}.mp4`, outputBytes: 5 };
    };
    const t = await startTestApp({}, runner);
    try {
      const client = await connectWs(`${t.url.replace('http', 'ws')}/ws`, { Origin: t.url });
      try {
        await client.next();
        await t.queue.start();
        const created = (await (await jsonRequest(`${t.url}/api/jobs`, 'POST', { template: 'social' })).json()) as any;
        await waitFor(() => client.inbox.some((m) => m.type === 'job' && m.job.id === created.job.id && m.job.status === 'succeeded'), {
          label: 'succeeded update over ws',
        });
        const statuses = client.inbox.filter((m) => m.type === 'job' && m.job.id === created.job.id).map((m) => m.job.status);
        assert.equal(statuses[0], 'queued');
        assert.ok(statuses.includes('running'));
        assert.equal(statuses[statuses.length - 1], 'succeeded');
        const progressUpdate = client.inbox.find((m) => m.type === 'job' && m.job.id === created.job.id && m.job.progress.percent === 50);
        assert.ok(progressUpdate, 'progress update should be delivered');
      } finally {
        client.ws.close();
      }
    } finally {
      await t.close();
    }
  });
});

describe('createApp', () => {
  it('fails with a clear message when studio assets are missing', async () => {
    const store = new MemoryJobStore();
    const queue = new JobQueue({ store, runner: async () => ({ outputPath: 'x', outputBytes: 1 }) });
    assert.throws(() => createApp({ store, queue, outputDir: '/tmp', studioDir: '/definitely/not/here' }), /Studio assets are missing/);
  });

  it('supports a second listen target on a free port', async () => {
    const store = new MemoryJobStore();
    const queue = new JobQueue({ store, runner: async () => ({ outputPath: 'x', outputBytes: 1 }) });
    const temp = await makeTempDir();
    const app = createApp({ store, queue, outputDir: temp.dir });
    const port = await freePort();
    try {
      const address = await app.listen(port, '127.0.0.1');
      assert.equal(address.port, port);
      assert.equal(address.url, `http://127.0.0.1:${port}`);
      assert.equal((await fetch(`${address.url}/api/health`)).status, 200);
    } finally {
      await app.close();
      await temp.cleanup();
    }
  });
});
