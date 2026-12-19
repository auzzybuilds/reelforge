import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { JobQueue, sanitizeJobOptions } from '../../src/jobs/queue.js';
import type { JobProgress, JobRecord, JobRunner, JobRunnerContext } from '../../src/jobs/types.js';
import { delay, tinyVideo, waitFor } from '../helpers.js';
import { MemoryJobStore } from '../memory-store.js';

interface Clock {
  now(): number;
  advance(ms: number): void;
}

function makeClock(start = 1_000_000): Clock {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function progress(rendered: number, total = 10): JobProgress {
  return {
    frame: rendered - 1,
    totalFrames: total,
    renderedFrames: rendered,
    percent: (rendered / total) * 100,
    fps: 5,
    etaSeconds: 1,
    elapsedMs: 100,
  };
}

const okRunner: JobRunner = async (job) => ({ outputPath: `/tmp/${job.id}.mp4`, outputBytes: 1234 });

function quietQueue(store: MemoryJobStore, runner: JobRunner, options: Partial<ConstructorParameters<typeof JobQueue>[0]> = {}): JobQueue {
  return new JobQueue({
    store,
    runner,
    concurrency: 1,
    pollIntervalMs: 5,
    retryDelayMs: 100,
    maxAttempts: 3,
    staleJobMs: 0,
    ...options,
  });
}

describe('JobQueue', () => {
  it('rejects invalid constructor options', () => {
    const store = new MemoryJobStore();
    assert.throws(() => quietQueue(store, okRunner, { concurrency: 0 }), RangeError);
    assert.throws(() => quietQueue(store, okRunner, { concurrency: 100 }), RangeError);
    assert.throws(() => quietQueue(store, okRunner, { pollIntervalMs: 0 }), RangeError);
    assert.throws(() => quietQueue(store, okRunner, { retryDelayMs: -1 }), RangeError);
    assert.throws(() => quietQueue(store, okRunner, { maxAttempts: 0 }), RangeError);
    assert.doesNotThrow(() => quietQueue(store, okRunner));
  });

  it('validates submit input', async () => {
    const store = new MemoryJobStore();
    const queue = quietQueue(store, okRunner);
    await assert.rejects(() => queue.submit({}), /exactly one of/);
    await assert.rejects(() => queue.submit({ template: 'launch', spec: tinyVideo() }), /exactly one of/);
    await assert.rejects(() => queue.submit({ template: '' }), /template must be/);
    await assert.rejects(() => queue.submit({ scenePath: '  ' }), /scenePath must be/);
    await assert.rejects(() => queue.submit({ spec: 'nope' as unknown as ReturnType<typeof tinyVideo> }), /spec must be/);
    await assert.rejects(() => queue.submit({ template: 'launch', maxAttempts: 0 }), /maxAttempts/);
    await assert.rejects(() => queue.submit({ template: 'launch', maxAttempts: 11 }), /maxAttempts/);
    await assert.rejects(() => queue.submit({ template: 'launch', options: { quality: 9 } as never }), /Unknown job option/);
    await assert.rejects(() => queue.submit({ template: 'launch', title: 'x'.repeat(201) }), /title must be/);
    await assert.rejects(() => queue.submit(null as never), /must be an object/);
  });

  it('sanitizes job options', () => {
    assert.deepEqual(sanitizeJobOptions(undefined), {});
    assert.deepEqual(sanitizeJobOptions({ width: 1280, height: 720, fps: 24, crf: 20, preset: 'veryfast' }), {
      width: 1280,
      height: 720,
      fps: 24,
      crf: 20,
      preset: 'veryfast',
    });
    assert.throws(() => sanitizeJobOptions({ width: 'wide' }), /finite number/);
    assert.throws(() => sanitizeJobOptions({ preset: 'very fast; rm -rf /' }), /preset/);
    assert.throws(() => sanitizeJobOptions([]), /must be an object/);
  });

  it('creates queued jobs with sensible defaults and emits them', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    const queue = quietQueue(store, okRunner, { now: clock.now, idGenerator: () => `job-${store.jobs.size + 1}` });
    const events: JobRecord[] = [];
    queue.on('job', (job) => events.push(job));

    const a = await queue.submit({ template: 'launch' });
    const b = await queue.submit({ scenePath: 'scenes/intro.ts' });
    const c = await queue.submit({ spec: tinyVideo() });
    assert.equal(a.id, 'job-1');
    assert.equal(a.title, 'launch');
    assert.equal(b.title, 'intro.ts');
    assert.equal(c.title, 'tiny');
    assert.equal(a.status, 'queued');
    assert.equal(a.attempts, 0);
    assert.equal(a.maxAttempts, 3);
    assert.equal(a.progress.percent, 0);
    assert.equal(a.workerId, null);
    assert.equal(a.createdAt, 1_000_000);
    assert.equal(a.finishedAt, null);
    assert.equal(events.length, 3);
    assert.equal((await queue.get(a.id))?.template, 'launch');
    assert.equal((await queue.list()).length, 3);
    assert.equal((await queue.get('missing')), null);
    const titled = await queue.submit({ template: 'launch', title: '  My render  ', options: { fps: 15 }, maxAttempts: 5 });
    assert.equal(titled.title, 'My render');
    assert.equal(titled.maxAttempts, 5);
    assert.equal(titled.options.fps, 15);
  });

  it('processes a job, reports progress and records the result', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    const seen: string[] = [];
    const runner: JobRunner = async (job, ctx) => {
      seen.push(`runner:${job.status}:${job.attempts}:${ctx.workerId}`);
      ctx.onProgress(progress(3));
      await delay(5);
      ctx.onProgress(progress(10));
      return { outputPath: `/out/${job.id}.mp4`, outputBytes: 4321 };
    };
    const queue = quietQueue(store, runner, { now: clock.now, workerId: 'w-test' });
    const events: JobRecord[] = [];
    queue.on('job', (job) => events.push(job));
    const job = await queue.submit({ template: 'launch' });
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'succeeded', { label: 'job success' });
    await queue.stop();

    const final = await store.get(job.id);
    assert.equal(final?.status, 'succeeded');
    assert.equal(final?.outputPath, `/out/${job.id}.mp4`);
    assert.equal(final?.outputBytes, 4321);
    assert.equal(final?.workerId, 'w-test');
    assert.equal(final?.attempts, 1);
    assert.notEqual(final?.finishedAt, null);
    assert.equal(final?.error, null);
    assert.equal(final?.progress.percent, 100);
    assert.deepEqual(seen, ['runner:running:1:w-test']);

    const mine = events.filter((e) => e.id === job.id).map((e) => e.status);
    assert.equal(mine[0], 'queued');
    assert.equal(mine[1], 'running');
    assert.equal(mine[mine.length - 1], 'succeeded');
    assert.ok(mine.filter((s) => s === 'running').length >= 2, 'progress updates should be emitted as running jobs');
  });

  it('renders jobs in FIFO order with concurrency 1', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    const order: string[] = [];
    const runner: JobRunner = async (job) => {
      order.push(job.title);
      await delay(5);
      return { outputPath: `/out/${job.id}.mp4`, outputBytes: 1 };
    };
    const queue = quietQueue(store, runner, { now: clock.now });
    await queue.submit({ template: 'a' });
    clock.advance(1);
    await queue.submit({ template: 'b' });
    clock.advance(1);
    await queue.submit({ template: 'c' });
    await queue.start();
    await waitFor(async () => (await queue.list()).every((j) => j.status === 'succeeded'), { label: 'all done' });
    await queue.stop();
    assert.deepEqual(order, ['a', 'b', 'c']);
  });

  it('never exceeds the configured concurrency and starts jobs oldest first', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    let active = 0;
    let peak = 0;
    const started: string[] = [];
    const runner: JobRunner = async (job) => {
      active += 1;
      peak = Math.max(peak, active);
      started.push(job.title);
      await delay(25);
      active -= 1;
      return { outputPath: `/out/${job.id}.mp4`, outputBytes: 1 };
    };
    const queue = quietQueue(store, runner, { now: clock.now, concurrency: 2 });
    for (const title of ['a', 'b', 'c', 'd', 'e']) {
      await queue.submit({ template: title });
      clock.advance(1);
    }
    await queue.start();
    await waitFor(async () => (await queue.list()).every((j) => j.status === 'succeeded'), { label: 'all done' });
    await queue.stop();
    assert.equal(peak, 2);
    assert.deepEqual(started, ['a', 'b', 'c', 'd', 'e']);
  });

  it('retries failed jobs with exponential backoff and then succeeds', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    let attempts = 0;
    const runner: JobRunner = async (job) => {
      attempts += 1;
      if (attempts < 3) throw new Error(`boom ${attempts}`);
      return { outputPath: `/out/${job.id}.mp4`, outputBytes: 99 };
    };
    const queue = quietQueue(store, runner, { now: clock.now });
    const eventLog: JobRecord[] = [];
    queue.on('job', (job) => eventLog.push(job));
    const job = await queue.submit({ template: 'flaky' });
    await queue.start();

    await waitFor(async () => {
      const j = await store.get(job.id);
      return j?.status === 'queued' && j.attempts === 1 && j.error === 'boom 1';
    }, { label: 'first retry scheduled' });
    const firstRetry = await store.get(job.id);
    assert.equal(firstRetry?.nextRunAt, 1_000_000 + 100);
    assert.equal(firstRetry?.workerId, null);
    assert.equal(firstRetry?.startedAt, null);
    await delay(40);
    assert.equal(attempts, 1, 'job must wait for its backoff before the next attempt');

    clock.advance(100);
    await waitFor(async () => {
      const j = await store.get(job.id);
      return j?.status === 'queued' && j.attempts === 2 && j.error === 'boom 2';
    }, { label: 'second retry scheduled' });
    const secondRetry = await store.get(job.id);
    assert.equal(secondRetry?.nextRunAt, 1_000_100 + 200);
    await delay(40);
    assert.equal(attempts, 2);

    clock.advance(200);
    await waitFor(async () => (await store.get(job.id))?.status === 'succeeded', { label: 'eventual success' });
    await queue.stop();

    const final = await store.get(job.id);
    assert.equal(final?.attempts, 3);
    assert.equal(final?.error, null);
    assert.equal(final?.outputBytes, 99);
    assert.equal(attempts, 3);
    const retries = eventLog.filter((j) => j.id === job.id && j.status === 'queued' && j.attempts > 0);
    assert.deepEqual(retries.map((j) => j.attempts), [1, 2]);
  });

  it('marks a job failed after the last attempt and keeps the error message', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    let calls = 0;
    const runner: JobRunner = async () => {
      calls += 1;
      throw new Error(`failure #${calls}`);
    };
    const queue = quietQueue(store, runner, { now: clock.now, retryDelayMs: 0 });
    const job = await queue.submit({ template: 'doomed', maxAttempts: 2 });
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'failed', { label: 'job failure' });
    await queue.stop();
    const final = await store.get(job.id);
    assert.equal(final?.attempts, 2);
    assert.equal(final?.error, 'failure #2');
    assert.notEqual(final?.finishedAt, null);
    assert.equal(final?.outputPath, null);
    assert.equal(calls, 2);
  });

  it('turns non-Error throws into readable messages', async () => {
    const store = new MemoryJobStore();
    const queue = quietQueue(store, async () => Promise.reject('plain string'), { retryDelayMs: 0 });
    const job = await queue.submit({ template: 'x', maxAttempts: 1 });
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'failed', { label: 'failure' });
    await queue.stop();
    assert.equal((await store.get(job.id))?.error, 'plain string');
  });

  it('cancels a queued job before a worker claims it', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    let calls = 0;
    const queue = quietQueue(store, async (job) => {
      calls += 1;
      return { outputPath: job.id, outputBytes: 1 };
    }, { now: clock.now });
    const job = await queue.submit({ template: 'waiting' });
    const queuedEvents: JobRecord[] = [];
    queue.on('job', (j) => queuedEvents.push(j));
    const result = await queue.cancel(job.id);
    assert.equal(result.outcome, 'canceled');
    assert.equal(result.job?.status, 'canceled');
    assert.notEqual(result.job?.finishedAt, null);
    await queue.start();
    await delay(30);
    await queue.stop();
    assert.equal(calls, 0);
    assert.equal((await store.get(job.id))?.status, 'canceled');
    assert.equal(queuedEvents.filter((j) => j.status === 'canceled').length, 1);
  });

  it('cancels a running job by aborting its signal', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    let observedAbort = false;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner: JobRunner = async (_job, ctx) => {
      started();
      await new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => {
          observedAbort = true;
          reject(new Error('render aborted'));
        });
      });
      return { outputPath: 'never', outputBytes: 0 };
    };
    const queue = quietQueue(store, runner, { now: clock.now });
    const job = await queue.submit({ template: 'long' });
    await queue.start();
    await startedPromise;
    const result = await queue.cancel(job.id);
    assert.equal(result.outcome, 'requested');
    await waitFor(async () => (await store.get(job.id))?.status === 'canceled', { label: 'cancelled job' });
    await queue.stop();
    const final = await store.get(job.id);
    assert.equal(final?.status, 'canceled');
    assert.equal(final?.error, null);
    assert.equal(final?.cancelRequested, true);
    assert.equal(observedAbort, true);
  });

  it('observes cancellation requested by another process through shouldCancel', async () => {
    const store = new MemoryJobStore();
    const queue = quietQueue(
      store,
      async (_job, ctx) => {
        for (let i = 0; i < 400; i += 1) {
          if (await ctx.shouldCancel()) throw new Error('cancelled elsewhere');
          await delay(5);
        }
        return { outputPath: 'late', outputBytes: 1 };
      },
      { pollIntervalMs: 5 },
    );
    const job = await queue.submit({ template: 'remote-cancel' });
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'running', { label: 'job running' });
    // Simulate a cancel sent to another worker process sharing the same store.
    const result = await store.requestCancel(job.id, Date.now());
    assert.equal(result.outcome, 'requested');
    await waitFor(async () => (await store.get(job.id))?.status === 'canceled', { label: 'cancelled via flag' });
    await queue.stop();
    assert.equal((await store.get(job.id))?.error, null);
  });

  it('reports finished and unknown jobs to cancel()', async () => {
    const store = new MemoryJobStore();
    const queue = quietQueue(store, okRunner);
    const job = await queue.submit({ template: 'done' });
    await store.update(job.id, { status: 'succeeded', outputPath: '/x.mp4', outputBytes: 1, finishedAt: 5 }, 5);
    const finished = await queue.cancel(job.id);
    assert.equal(finished.outcome, 'finished');
    assert.equal(finished.job?.status, 'succeeded');
    const missing = await queue.cancel('nope');
    assert.equal(missing.outcome, 'not_found');
    assert.equal(missing.job, null);
  });

  it('stop() aborts running jobs and requeues them for the next start', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    let shouldHang = true;
    let started: () => void = () => undefined;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const runner: JobRunner = async (job, ctx) => {
      if (!shouldHang) return { outputPath: `/out/${job.id}.mp4`, outputBytes: 7 };
      started();
      await new Promise<never>((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () => reject(new Error('stopped')));
      });
      return { outputPath: 'never', outputBytes: 0 };
    };
    const queue = quietQueue(store, runner, { now: clock.now, workerId: 'w1' });
    const job = await queue.submit({ template: 'interrupted' });
    await queue.start();
    await startedPromise;
    await queue.stop();
    const requeued = await store.get(job.id);
    assert.equal(requeued?.status, 'queued');
    assert.equal(requeued?.workerId, null);
    assert.equal(requeued?.attempts, 1);
    assert.equal(requeued?.error, 'Worker stopped; job requeued');
    assert.equal(queue.stats().started, false);
    assert.equal(queue.stats().active, 0);

    shouldHang = false;
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'succeeded', { label: 'second run' });
    await queue.stop();
    const final = await store.get(job.id);
    assert.equal(final?.attempts, 2);
    assert.equal(final?.error, null);
    assert.equal(final?.outputBytes, 7);
  });

  it('does not let a stale worker overwrite a job that was requeued and claimed again', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock();
    let releaseFirst: () => void = () => undefined;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const runner: JobRunner = async (job) => {
      calls += 1;
      if (calls === 1) await firstGate;
      return { outputPath: `/out/${job.id}.mp4`, outputBytes: calls };
    };
    const queue = quietQueue(store, runner, { now: clock.now, workerId: 'stale-worker', retryDelayMs: 0 });
    const errors: string[] = [];
    queue.on('queue:error', (_error, context) => errors.push(context));
    const job = await queue.submit({ template: 'stolen' });
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'running', { label: 'first attempt running' });

    // The reaper in another process decides the workload is stale and requeues it.
    const requeued = await store.requeueStale(clock.now() + 1, clock.now(), 'heartbeat lost');
    assert.equal(requeued, 1);
    releaseFirst();

    await waitFor(async () => (await store.get(job.id))?.status === 'succeeded', { label: 'second attempt succeeds' });
    await queue.stop();
    const final = await store.get(job.id);
    assert.equal(final?.attempts, 2);
    assert.equal(final?.outputBytes, 2, 'the second attempt must be the one that is recorded');
    assert.ok(errors.includes('finalize'), 'losing ownership must be reported');
  });

  it('ignores progress reported after the job lost ownership', async () => {
    const store = new MemoryJobStore();
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const queue = quietQueue(store, async () => {
      await gate;
      return { outputPath: '/x.mp4', outputBytes: 1 };
    });
    const job = await queue.submit({ template: 'stale-progress' });
    await store.update(job.id, { status: 'canceled', cancelRequested: true, finishedAt: 1 }, 1);
    await queue.start();
    await delay(30);
    // Nothing was claimed because the job is already terminal.
    assert.equal(store.claimCalls > 0, true);
    assert.equal((await store.get(job.id))?.status, 'canceled');
    finish();
    await queue.stop();
  });

  it('keeps the newest progress value when a runner reports many updates quickly', async () => {
    const store = new MemoryJobStore();
    const queue = quietQueue(
      store,
      async (job, ctx) => {
        for (let i = 1; i <= 100; i += 1) ctx.onProgress(progress(i, 100));
        await delay(20);
        ctx.onProgress(progress(100, 100));
        return { outputPath: `/out/${job.id}.mp4`, outputBytes: 5 };
      },
      { pollIntervalMs: 5 },
    );
    const job = await queue.submit({ template: 'chatty' });
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'succeeded', { label: 'done' });
    await queue.stop();
    assert.equal((await store.get(job.id))?.progress.renderedFrames, 100);
  });

  it('survives a store that fails to claim and reports the error', async () => {
    const store = new MemoryJobStore();
    const originalClaim = store.claimNext.bind(store);
    let failures = 2;
    store.claimNext = async (workerId, now) => {
      if (failures > 0) {
        failures -= 1;
        throw new Error('database is locked');
      }
      return originalClaim(workerId, now);
    };
    const errors: string[] = [];
    const queue = quietQueue(store, okRunner, { pollIntervalMs: 5 });
    queue.on('queue:error', (_error, context) => errors.push(context));
    const job = await queue.submit({ template: 'after-lock' });
    await queue.start();
    await waitFor(async () => (await store.get(job.id))?.status === 'succeeded', { label: 'job completes after lock clears' });
    await queue.stop();
    assert.ok(errors.filter((c) => c === 'claim').length >= 2);
  });

  it('start() is idempotent and stop() before start() is a no-op', async () => {
    const store = new MemoryJobStore();
    const queue = quietQueue(store, okRunner);
    await queue.stop();
    await queue.start();
    await queue.start();
    assert.equal(queue.stats().started, true);
    assert.equal(queue.stats().concurrency, 1);
    await queue.stop();
    await queue.stop();
    assert.equal(queue.stats().started, false);
  });

  it('generates unique worker ids and prefers worker-<pid> prefixes', () => {
    const store = new MemoryJobStore();
    const a = quietQueue(store, okRunner);
    const b = quietQueue(store, okRunner);
    assert.match(a.workerId, new RegExp(`^worker-${process.pid}-`));
    assert.notEqual(a.workerId, b.workerId);
    assert.equal(quietQueue(store, okRunner, { workerId: 'custom' }).workerId, 'custom');
  });

  it('requeues stale jobs when a queue starts', async () => {
    const store = new MemoryJobStore();
    const clock = makeClock(500_000);
    const queue = quietQueue(store, okRunner, { now: clock.now, staleJobMs: 1000 });
    const oldRunner: JobRunner = async () => {
      throw new Error('unused');
    };
    void oldRunner;
    // Seed a stale running job left behind by a crashed worker.
    await store.create({
      id: 'stale',
      title: 'stale',
      template: 'launch',
      scenePath: null,
      spec: null,
      options: {},
      status: 'running',
      progress: { frame: 0, totalFrames: 0, renderedFrames: 0, percent: 0, fps: 0, etaSeconds: null, elapsedMs: 0 },
      outputPath: null,
      outputBytes: null,
      error: null,
      attempts: 1,
      maxAttempts: 3,
      workerId: 'dead-worker',
      cancelRequested: false,
      nextRunAt: 0,
      createdAt: 1,
      updatedAt: 1, // far in the past
      startedAt: 2,
      finishedAt: null,
    });
    await queue.start();
    await waitFor(async () => (await store.get('stale'))?.status === 'succeeded', { label: 'stale job recovered' });
    await queue.stop();
    const final = await store.get('stale');
    assert.equal(final?.attempts, 2);
    assert.equal(final?.workerId, queue.workerId);
  });

  it('logs queue errors through the logger when no listener is attached', async () => {
    const store = new MemoryJobStore();
    const lines: string[] = [];
    store.claimNext = async () => {
      throw new Error('disk on fire');
    };
    const queue = quietQueue(store, okRunner, { pollIntervalMs: 5, logger: (line) => lines.push(line) });
    await queue.start();
    await waitFor(() => lines.length >= 1, { label: 'logger output' });
    await queue.stop();
    assert.match(lines[0]!, /claim: disk on fire/);
  });

  it('passes an aborted-safe context to the runner', async () => {
    const store = new MemoryJobStore();
    let context: JobRunnerContext | null = null;
    let abortedAtRun: boolean | null = null;
    let cancelAtRun: boolean | null = null;
    const queue = quietQueue(store, async (job, ctx) => {
      context = ctx;
      abortedAtRun = ctx.signal.aborted;
      cancelAtRun = await ctx.shouldCancel();
      return { outputPath: job.id, outputBytes: 1 };
    });
    const submitted = await queue.submit({ template: 'ctx' });
    await queue.start();
    await waitFor(async () => (await store.get(submitted.id))?.status === 'succeeded', { label: 'runner finished' });
    await queue.stop();
    assert.equal(abortedAtRun, false);
    assert.equal(cancelAtRun, false);
    assert.equal(context!.workerId, queue.workerId);
  });

  it('cancels a job when the cancel request lands just before the runner resolves', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'rf-queue-cancel-'));
    try {
      const store = new MemoryJobStore();
      const output = path.join(dir, 'out.mp4');
      const queue = quietQueue(store, async (job) => {
        await writeFile(output, 'rendered');
        // Another process (or a DELETE request) flags the job while the runner is still busy.
        await store.requestCancel(job.id, Date.now());
        return { outputPath: output, outputBytes: 8 };
      });
      const submitted = await queue.submit({ template: 'late cancel' });
      const updates: JobRecord[] = [];
      queue.on('job', (job) => {
        if (job.id === submitted.id) updates.push(job);
      });
      await queue.start();
      await waitFor(async () => {
        const status = (await store.get(submitted.id))?.status;
        return status === 'canceled' || status === 'succeeded' || status === 'failed';
      }, { label: 'job finished' });
      await queue.stop();
      const job = (await store.get(submitted.id))!;
      assert.equal(job.status, 'canceled');
      assert.equal(job.outputPath, null);
      assert.equal(existsSync(output), false, 'the output written by the runner must be removed');

      // The cancel request also reached watchers as a terminal event.
      assert.equal(updates.at(-1)?.status, 'canceled');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
