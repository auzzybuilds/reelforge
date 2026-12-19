import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createJobStore } from '../../src/jobs/create-store.js';
import { JobQueue } from '../../src/jobs/queue.js';
import type { JobStore } from '../../src/jobs/store.js';
import { createRenderRunner } from '../../src/jobs/runner.js';
import { probeVideo } from '../../src/render/probe.js';
import { createApp, type ReelforgeApp } from '../../src/server/app.js';
import type { TemplateSummary } from '../../src/templates/index.js';
import { makeTempDir, shortVideo, tinyVideo, waitFor } from '../helpers.js';

const FAST = { crf: 30, preset: 'ultrafast' } as const;

function templateSummary(): TemplateSummary {
  return { name: 'tiny', title: 'Tiny test template', description: 'Two short scenes for tests', width: 320, height: 180, fps: 30, scenes: 2, frames: 36, durationSeconds: 1.2 };
}

describe('render service end to end', () => {
  let tmpDir: string;
  let cleanupDir: () => Promise<void>;
  let store: JobStore;
  let queue: JobQueue;
  let app: ReelforgeApp;
  let url: string;
  let outputDir: string;

  before(async () => {
    const tmp = await makeTempDir('rf-service-');
    tmpDir = tmp.dir;
    cleanupDir = tmp.cleanup;
    outputDir = path.join(tmpDir, 'out');
    store = await createJobStore({ sqlitePath: path.join(tmpDir, 'jobs.db') });
    queue = new JobQueue({
      store,
      runner: createRenderRunner({
        outputDir,
        workersPerJob: 1,
        preset: FAST.preset,
        crf: FAST.crf,
        resolveTemplate: (name) => (name === 'tiny' ? tinyVideo() : undefined),
      }),
      concurrency: 1,
      pollIntervalMs: 25,
    });
    await queue.start();
    app = createApp({ store, queue, outputDir, templates: [templateSummary()], longPollMs: 3000 });
    url = `${(await app.listen(0, '127.0.0.1')).url}/`;
  });

  after(async () => {
    await app?.close().catch(() => undefined);
    await queue?.stop().catch(() => undefined);
    await store?.close().catch(() => undefined);
    await cleanupDir?.();
  });

  async function postJob(body: unknown): Promise<{ status: number; json: any }> {
    const response = await fetch(`${url}api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() };
  }

  async function getJob(id: string): Promise<any> {
    const response = await fetch(`${url}api/jobs/${id}`);
    assert.equal(response.status, 200);
    return ((await response.json()) as any).job;
  }

  async function waitForStatus(id: string, statuses: string[], timeoutMs = 40_000): Promise<any> {
    let latest: any = null;
    await waitFor(
      async () => {
        latest = await getJob(id);
        return statuses.includes(latest.status);
      },
      { timeoutMs, intervalMs: 100, label: `job ${id} to reach ${statuses.join('/')} (last ${latest?.status}: ${latest?.error})` },
    );
    return latest;
  }

  it('renders an inline spec job and streams progress over WebSocket', async () => {
    const ws = new WebSocket(`${url.replace(/^http/, 'ws')}ws`);
    const messages: any[] = [];
    ws.on('message', (data) => {
      messages.push(JSON.parse(String(data)));
    });
    await waitFor(() => messages.some((m) => m.type === 'hello'), { timeoutMs: 5000, label: 'websocket hello' });
    assert.equal(messages.find((m) => m.type === 'hello').name, 'reelforge');

    try {
      const { status, json } = await postJob({ title: 'ws render', spec: shortVideo(8), options: FAST, maxAttempts: 1 });
      assert.equal(status, 201);
      const id = json.job.id as string;
      assert.equal(json.job.status, 'queued');
      assert.equal(json.job.videoUrl, null);
      assert.equal('outputPath' in json.job, false, 'internal paths must not be exposed');

      // Progress arrives over the socket, then the terminal success.
      await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.status === 'succeeded'), {
        timeoutMs: 40_000,
        label: 'job succeeded over websocket',
      });
      const updates = messages.filter((m) => m.type === 'job' && m.job.id === id).map((m) => m.job);
      const states = updates.map((j) => j.status);
      assert.equal(states.includes('running'), true, `expected a running update, saw ${states.join(',')}`);
      assert.equal(states.at(-1), 'succeeded');
      const percents = updates.map((j) => j.progress.percent);
      for (let i = 1; i < percents.length; i += 1) assert.ok(percents[i] >= percents[i - 1], 'progress must be monotonic');
      const running = updates.filter((j) => j.status === 'running');
      assert.equal(running.length >= 2, true, 'expected the start update and at least one progress update');
      assert.equal(running[0].progress.totalFrames, 0, 'the start update has no frame progress yet');
      assert.equal(running.at(-1).progress.totalFrames, 8);
      assert.ok(running.at(-1).progress.renderedFrames >= 0);
      const done = updates.at(-1);
      assert.equal(done.progress.percent, 100);
      assert.equal(done.videoUrl, `/api/jobs/${id}/video`);
      assert.ok(done.outputBytes > 0);

      // The video is downloadable, supports range requests and probes as a real MP4.
      const video = await fetch(`${url}api/jobs/${id}/video`);
      assert.equal(video.status, 200);
      assert.equal(video.headers.get('content-type'), 'video/mp4');
      assert.equal(video.headers.get('accept-ranges'), 'bytes');
      const bytes = Buffer.from(await video.arrayBuffer());
      assert.equal(bytes.length, done.outputBytes);
      const file = path.join(tmpDir, 'downloaded.mp4');
      await writeFile(file, bytes);
      const probe = await probeVideo(file);
      assert.equal(probe.frames, 8);
      assert.equal(probe.width, 320);
      assert.equal(probe.height, 180);
      assert.equal(probe.codec, 'h264');

      const partial = await fetch(`${url}api/jobs/${id}/video`, { headers: { range: 'bytes=0-99' } });
      assert.equal(partial.status, 206);
      assert.equal(partial.headers.get('content-range'), `bytes 0-99/${bytes.length}`);
      assert.equal((await partial.arrayBuffer()).byteLength, 100);

      // The events endpoint returns the finished job immediately.
      const events = await fetch(`${url}api/jobs/${id}/events?wait=5000`);
      assert.equal(events.status, 200);
      assert.equal(((await events.json()) as any).job.status, 'succeeded');

      // The jobs list contains the job.
      const list = (await (await fetch(`${url}api/jobs?limit=10`)).json()) as any;
      assert.ok(list.jobs.some((j: any) => j.id === id));
    } finally {
      ws.close();
    }
  });

  it('long-polls job events until the job changes state', async () => {
    const { json } = await postJob({ title: 'polled', spec: shortVideo(6), options: FAST, maxAttempts: 1 });
    const id = json.job.id as string;
    const created = json.job;
    // No change yet: the long poll waits for the first update.
    const first = await fetch(`${url}api/jobs/${id}/events?wait=3000&since=${created.updatedAt - 1}`);
    assert.equal(first.status, 200);
    const firstJob = ((await first.json()) as any).job;
    assert.equal(firstJob.id, id);
    assert.ok(firstJob.updatedAt >= created.updatedAt);
    // Polling again with a fresh `since` returns immediately once the job is terminal.
    let last = firstJob;
    for (let i = 0; i < 100 && last.status !== 'succeeded'; i += 1) {
      const response = await fetch(`${url}api/jobs/${id}/events?wait=3000&since=${last.updatedAt}`);
      assert.equal(response.status, 200);
      last = ((await response.json()) as any).job;
    }
    assert.equal(last.status, 'succeeded', `last status ${last.status}: ${last.error}`);
    assert.equal(last.progress.percent, 100);
  });

  it('renders a template job through the configured template list', async () => {
    const { status, json } = await postJob({ title: 'tiny template', template: 'tiny', options: FAST, maxAttempts: 1 });
    assert.equal(status, 201);
    const done = await waitForStatus(json.job.id, ['succeeded', 'failed', 'canceled']);
    assert.equal(done.status, 'succeeded', done.error ?? '');
    const probe = await probeVideo(path.join(outputDir, `${json.job.id}.mp4`));
    assert.equal(probe.frames, 36);
    assert.equal(probe.width, 320);
    assert.equal(probe.height, 180);
  });

  it('cancels a running job, removes its partial output and rejects a second cancel', async () => {
    // A longer clip so the cancel request arrives while ffmpeg is still encoding.
    const longClip = shortVideo(150, { width: 480, height: 270 });
    const { status, json } = await postJob({ title: 'to cancel', spec: longClip, options: FAST, maxAttempts: 1 });
    assert.equal(status, 201);
    const id = json.job.id as string;
    await waitForStatus(id, ['running']);
    await waitFor(async () => (await getJob(id)).progress.renderedFrames >= 1, { timeoutMs: 30_000, intervalMs: 50, label: 'first frame written' });

    const cancel = await fetch(`${url}api/jobs/${id}`, { method: 'DELETE' });
    assert.equal(cancel.status, 202);
    const cancelBody = (await cancel.json()) as any;
    assert.equal(cancelBody.outcome, 'requested');

    const final = await waitForStatus(id, ['canceled', 'succeeded', 'failed']);
    assert.equal(final.status, 'canceled', `expected canceled, got ${final.status}: ${final.error}`);
    assert.equal(final.videoUrl, null);
    assert.equal(existsSync(path.join(outputDir, `${id}.mp4`)), false, 'no MP4 should remain for a canceled job');
    assert.equal(existsSync(path.join(outputDir, `${id}.mp4.part`)), false, 'no .part file should remain');

    const again = await fetch(`${url}api/jobs/${id}`, { method: 'DELETE' });
    assert.equal(again.status, 409);
    assert.equal(((await again.json()) as any).error.code, 'ERR_ALREADY_FINISHED');
  });

  it('exposes the studio page and keeps error responses consistent', async () => {
    const studio = await fetch(`${url}`);
    assert.equal(studio.status, 200);
    assert.match(studio.headers.get('content-type') ?? '', /text\/html/);
    assert.match(studio.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    const html = await studio.text();
    assert.match(html, /Reelforge/);

    const missing = await fetch(`${url}api/jobs/does-not-exist`);
    assert.equal(missing.status, 404);
    assert.equal(((await missing.json()) as any).error.code, 'ERR_NOT_FOUND');

    const missingVideo = await fetch(`${url}api/jobs/does-not-exist/video`);
    assert.equal(missingVideo.status, 404);

    const badTemplate = await postJob({ template: 'nope' });
    assert.equal(badTemplate.status, 404);
    assert.equal(badTemplate.json.error.code, 'ERR_UNKNOWN_TEMPLATE');

    const badBody = await fetch(`${url}api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json' });
    assert.equal(badBody.status, 400);

    const notReady = await postJob({ title: 'queued behind', spec: shortVideo(20), options: FAST, maxAttempts: 1 });
    const id = notReady.json.job.id as string;
    const early = await fetch(`${url}api/jobs/${id}/video`);
    assert.ok(early.status === 409 || early.status === 200, `unexpected status ${early.status}`);
    if (early.status === 409) assert.equal(((await early.json()) as any).error.code, 'ERR_NOT_READY');
    const final = await waitForStatus(id, ['succeeded', 'failed', 'canceled']);
    assert.equal(final.status, 'succeeded', final.error ?? '');
  });
});
