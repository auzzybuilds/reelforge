import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createJobStore } from '../../src/jobs/create-store.js';
import { JobQueue } from '../../src/jobs/queue.js';
import type { JobStore } from '../../src/jobs/store.js';
import { probeVideo } from '../../src/render/probe.js';
import { CLI_ENTRY, delay, makeTempDir, shortVideo } from '../helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures');

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runWorker(args: string[], timeoutMs = 60_000): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, 'worker', ...args], {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`worker timed out: ${args.join(' ')}\n${stderr}`));
    }, timeoutMs);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('worker processes with a SQLite store', () => {
  let tmpDir: string;
  let cleanupDir: () => Promise<void>;
  let dbPath: string;
  let outputDir: string;
  let store: JobStore;

  before(async () => {
    const tmp = await makeTempDir('rf-workers-');
    tmpDir = tmp.dir;
    cleanupDir = tmp.cleanup;
    dbPath = path.join(tmpDir, 'jobs.db');
    outputDir = path.join(tmpDir, 'out');
    store = await createJobStore({ sqlitePath: dbPath });
  });

  after(async () => {
    await store.close().catch(() => undefined);
    await cleanupDir();
  });

  async function submit(input: Parameters<JobQueue['submit']>[0]): Promise<string> {
    const queue = new JobQueue({ store, runner: async () => { throw new Error('the test process never runs jobs'); } });
    const job = await queue.submit(input);
    await queue.stop();
    return job.id;
  }

  const fast = { crf: 30, preset: 'ultrafast' };

  it('two worker processes drain a shared queue and split the work', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      ids.push(await submit({ title: `clip ${i}`, spec: shortVideo(6), options: fast, maxAttempts: 1 }));
    }
    const args = ['--db', dbPath, '--output-dir', outputDir, '--drain', '--quiet', '--concurrency', '1', '--crf', '30', '--preset', 'ultrafast'];
    const [a, b] = await Promise.all([runWorker(args), runWorker(args)]);
    assert.equal(a.code, 0, a.stderr);
    assert.equal(b.code, 0, b.stderr);

    const workers = new Set<string>();
    for (const id of ids) {
      const job = (await store.get(id))!;
      assert.equal(job.status, 'succeeded', `${id}: ${job.error}`);
      assert.ok(job.workerId);
      workers.add(job.workerId);
      assert.ok(job.outputPath);
      assert.equal(existsSync(job.outputPath), existsSync(job.outputPath) && job.outputPath.endsWith(`${id}.mp4`));
      const probe = await probeVideo(job.outputPath);
      assert.equal(probe.frames, 6);
      assert.equal(probe.width, 320);
      assert.equal(probe.height, 180);
      assert.equal(probe.codec, 'h264');
      assert.equal(job.outputBytes, probe.sizeBytes);
      assert.equal(job.attempts, 1);
      assert.equal(job.progress.percent, 100);
    }
    assert.equal(workers.size, 2, 'both worker processes should have claimed jobs');
    assert.notEqual(a.stderr.trim(), 'Worker started', 'quiet mode prints nothing at start-up');
  });

  it('requeues a job abandoned by a dead worker when --stale-job-ms allows it', async () => {
    const id = await submit({ title: 'stale', spec: shortVideo(4), options: fast, maxAttempts: 3 });
    // Simulate a worker that claimed the job and then died.
    const claimed = await store.claimNext('dead-worker', Date.now());
    assert.ok(claimed, 'the job should be claimable');
    assert.equal(claimed.id, id);
    assert.equal(claimed.workerId, 'dead-worker');
    await delay(25);
    const result = await runWorker(['--db', dbPath, '--output-dir', outputDir, '--drain', '--quiet', '--stale-job-ms', '5', '--crf', '30', '--preset', 'ultrafast']);
    assert.equal(result.code, 0, result.stderr);
    const job = (await store.get(id))!;
    assert.equal(job.status, 'succeeded', job.error ?? '');
    assert.notEqual(job.workerId, 'dead-worker');
    assert.equal(job.attempts, 2);
    assert.equal((await probeVideo(job.outputPath!)).frames, 4);
  });

  it('refuses scene file jobs unless --allow-scene-files is set', async () => {
    const id = await submit({ title: 'scene disabled', scenePath: 'scene-ok.ts', options: fast, maxAttempts: 1 });
    const result = await runWorker(['--db', dbPath, '--output-dir', outputDir, '--drain', '--quiet', '--scenes-dir', FIXTURES, '--crf', '30', '--preset', 'ultrafast']);
    assert.equal(result.code, 0, result.stderr);
    const job = (await store.get(id))!;
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /Scene file jobs are disabled/);
    assert.equal(existsSync(path.join(outputDir, `${id}.mp4`)), false);
  });

  it('renders a scene file when enabled and rejects paths outside the scenes directory', async () => {
    const okId = await submit({ title: 'scene ok', scenePath: 'scene-ok.ts', options: fast, maxAttempts: 1 });
    const escapeId = await submit({ title: 'escape', scenePath: '../helpers.ts', options: fast, maxAttempts: 1 });
    const missingId = await submit({ title: 'missing', scenePath: 'nope.ts', options: fast, maxAttempts: 1 });
    const badId = await submit({ title: 'broken', scenePath: 'scene-broken.ts', options: fast, maxAttempts: 1 });
    const result = await runWorker([
      '--db', dbPath, '--output-dir', outputDir, '--drain', '--quiet',
      '--scenes-dir', FIXTURES, '--allow-scene-files', '--crf', '30', '--preset', 'ultrafast',
    ]);
    assert.equal(result.code, 0, result.stderr);

    const ok = (await store.get(okId))!;
    assert.equal(ok.status, 'succeeded', ok.error ?? '');
    const probe = await probeVideo(ok.outputPath!);
    assert.equal(probe.frames, 6);
    assert.equal(probe.width, 320);
    assert.equal(probe.height, 180);

    const escape = (await store.get(escapeId))!;
    assert.equal(escape.status, 'failed');
    assert.match(escape.error ?? '', /must be inside the scenes directory/);

    const missing = (await store.get(missingId))!;
    assert.equal(missing.status, 'failed');
    assert.match(missing.error ?? '', /Scene file not found/);

    const bad = (await store.get(badId))!;
    assert.equal(bad.status, 'failed');
    assert.match(bad.error ?? '', /Invalid video definition|ERR_VALIDATION/);
  });
});
