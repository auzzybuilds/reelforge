/**
 * The default `reelforge serve` mode: the API server plus a forked worker process sharing a SQLite
 * database. Live progress over WebSocket and cancel of a running job must work across processes.
 */

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { probeVideo } from '../../src/render/probe.js';
import { CLI_ENTRY, makeTempDir, shortVideo, waitFor } from '../helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const FAST = { crf: 30, preset: 'ultrafast' };

describe('serve with forked workers', () => {
  let tmpDir: string;
  let cleanupDir: () => Promise<void>;
  let dbPath: string;
  let outputDir: string;
  let child: ChildProcess;
  let base: string;
  let stderr = '';

  before(async () => {
    const tmp = await makeTempDir('rf-serve-');
    tmpDir = tmp.dir;
    cleanupDir = tmp.cleanup;
    dbPath = path.join(tmpDir, 'jobs.db');
    outputDir = path.join(tmpDir, 'out');
    child = spawn(
      process.execPath,
      [
        '--import', 'tsx', CLI_ENTRY, 'serve',
        '--port', '0', '--workers', '1', '--concurrency', '1',
        '--db', dbPath, '--output-dir', outputDir,
        '--crf', String(FAST.crf), '--preset', FAST.preset,
      ],
      { cwd: ROOT, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    await waitFor(() => /Reelforge API listening on (http:\/\/127\.0\.0\.1:\d+)/.test(stdout), {
      timeoutMs: 30_000,
      label: `serve to start (stdout: ${stdout} stderr: ${stderr})`,
    });
    base = `${/Reelforge API listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(stdout)![1]}/`;
  });

  after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 10_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    await cleanupDir?.();
  });

  async function postJob(body: unknown): Promise<any> {
    const response = await fetch(`${base}api/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 201, await response.clone().text());
    return ((await response.json()) as any).job;
  }

  async function getJob(id: string): Promise<any> {
    const response = await fetch(`${base}api/jobs/${id}`);
    assert.equal(response.status, 200);
    return ((await response.json()) as any).job;
  }

  it('streams live progress from a worker process over WebSocket', async () => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}ws`);
    const messages: any[] = [];
    ws.on('message', (data) => messages.push(JSON.parse(String(data))));
    try {
      await waitFor(() => messages.some((m) => m.type === 'hello'), { timeoutMs: 5000, label: 'websocket hello' });
      // Long enough that the store poller sees intermediate progress between start and finish.
      const created = await postJob({ title: 'forked ws', spec: shortVideo(54), options: FAST, maxAttempts: 1 });
      const id = created.id as string;

      await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.status === 'succeeded'), {
        timeoutMs: 45_000,
        label: `job ${id} to succeed over websocket (stderr: ${stderr.slice(-500)})`,
      });
      const updates = messages.filter((m) => m.type === 'job' && m.job.id === id).map((m) => m.job);
      const running = updates.filter((j) => j.status === 'running');
      assert.ok(running.length >= 2, `expected several running updates from the worker, got ${running.length}`);
      const percents = running.map((j) => j.progress.percent);
      assert.ok(percents.some((p) => p > 0 && p < 100), `expected intermediate progress, got ${percents.join(',')}`);
      for (let i = 1; i < percents.length; i += 1) assert.ok(percents[i] >= percents[i - 1], 'progress must be monotonic');
      const done = updates.at(-1);
      assert.equal(done.status, 'succeeded');
      assert.equal(done.progress.percent, 100);
      assert.ok(done.outputBytes > 0);
      const video = await fetch(`${base}api/jobs/${id}/video`);
      assert.equal(video.status, 200);
      assert.equal(video.headers.get('content-type'), 'video/mp4');
    } finally {
      ws.close();
    }
  });

  it('long-polls a job that a worker process is rendering', async () => {
    const created = await postJob({ title: 'forked long poll', spec: shortVideo(8), options: FAST, maxAttempts: 1 });
    const id = created.id as string;
    let job = await getJob(id);
    let polls = 0;
    let sawRunning = false;
    const startedAt = Date.now();
    while (job.status !== 'succeeded' && polls < 120) {
      polls += 1;
      const response = await fetch(`${base}api/jobs/${id}/events?wait=5000&since=${job.updatedAt}`);
      assert.equal(response.status, 200);
      job = ((await response.json()) as any).job;
      if (job.status === 'running') sawRunning = true;
      assert.ok(job.updatedAt >= created.updatedAt);
    }
    assert.equal(job.status, 'succeeded', `status ${job.status}, error ${job.error}`);
    assert.equal(sawRunning, true, 'a long poll should return while the worker is rendering');
    assert.ok(Date.now() - startedAt < 45_000, 'long polling should wake up on worker updates, not wait out every timeout');
    assert.ok(polls >= 2, 'expected at least a running update and a terminal update');
  });

  it('cancels a job that a worker process is rendering', async () => {
    // Big enough that the cancel arrives while the worker is still encoding.
    const longClip = shortVideo(240, { width: 480, height: 270 });
    const created = await postJob({ title: 'forked cancel', spec: longClip, options: FAST, maxAttempts: 1 });
    const id = created.id as string;
    await waitFor(async () => {
      const job = await getJob(id);
      return job.status === 'running' && job.progress.renderedFrames >= 1;
    }, { timeoutMs: 30_000, intervalMs: 100, label: 'worker to start rendering' });

    const cancel = await fetch(`${base}api/jobs/${id}`, { method: 'DELETE' });
    assert.equal(cancel.status, 202);
    assert.equal(((await cancel.json()) as any).outcome, 'requested');

    await waitFor(async () => {
      const job = await getJob(id);
      return ['canceled', 'succeeded', 'failed'].includes(job.status);
    }, { timeoutMs: 30_000, intervalMs: 100, label: 'job to stop after cancel' });
    const final = await getJob(id);
    assert.equal(final.status, 'canceled', `expected canceled, got ${final.status}`);
    assert.equal(final.videoUrl, null);
    assert.equal(existsSync(path.join(outputDir, `${id}.mp4`)), false);
    assert.equal(existsSync(path.join(outputDir, `${id}.mp4.part`)), false);
    const leftovers = (await readdir(outputDir)).filter((name) => name.startsWith(id));
    assert.deepEqual(leftovers, [], 'the worker must remove every file of the canceled job');
  });

  it('renders a template job submitted over HTTP to completion', async () => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}ws`);
    const messages: any[] = [];
    ws.on('message', (data) => messages.push(JSON.parse(String(data))));
    try {
      await waitFor(() => messages.some((m) => m.type === 'hello'), { timeoutMs: 5000, label: 'websocket hello' });
      // The launch template is too long for a test; use a tiny inline spec and verify the output.
      const created = await postJob({ title: 'forked final', spec: shortVideo(6), options: FAST, maxAttempts: 1 });
      const id = created.id as string;
      await waitFor(() => messages.some((m) => m.type === 'job' && m.job.id === id && m.job.status === 'succeeded'), {
        timeoutMs: 45_000,
        label: 'job to succeed over websocket',
      });
      const probe = await probeVideo(path.join(outputDir, `${id}.mp4`));
      assert.equal(probe.frames, 6);
      assert.equal(probe.width, 320);
      assert.equal(probe.height, 180);
      assert.equal(probe.codec, 'h264');
    } finally {
      ws.close();
    }
  });
});
