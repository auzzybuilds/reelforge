/**
 * Postgres store contract tests. They only run when TEST_DATABASE_URL points at a throwaway
 * Postgres database, for example:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:5432/reelforge_test npm run test:unit
 */

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { PostgresJobStore } from '../../src/jobs/postgres-store.js';
import { EMPTY_PROGRESS, type JobRecord } from '../../src/jobs/types.js';

const databaseUrl = process.env.TEST_DATABASE_URL;

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const now = Date.now();
  return {
    id: `pg-${randomUUID()}`,
    title: 'postgres test job',
    template: 'launch',
    scenePath: null,
    spec: null,
    options: {},
    status: 'queued',
    progress: EMPTY_PROGRESS,
    outputPath: null,
    outputBytes: null,
    error: null,
    attempts: 0,
    maxAttempts: 3,
    workerId: null,
    cancelRequested: false,
    nextRunAt: now,
    createdAt: now,
    updatedAt: now,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

describe('PostgresJobStore', { skip: databaseUrl ? false : 'set TEST_DATABASE_URL to run Postgres store tests' }, () => {
  async function withStore<T>(fn: (store: PostgresJobStore) => Promise<T>): Promise<T> {
    const store = new PostgresJobStore({ connectionString: databaseUrl!, maxConnections: 2 });
    await store.init();
    try {
      return await fn(store);
    } finally {
      await store.close();
    }
  }

  it('creates, reads, lists and updates a job', async () => {
    await withStore(async (store) => {
      const job = makeJob();
      await store.create(job);
      const loaded = await store.get(job.id);
      assert.ok(loaded);
      assert.equal(loaded.id, job.id);
      assert.equal(loaded.status, 'queued');
      assert.equal(loaded.template, 'launch');
      assert.equal(loaded.attempts, 0);
      const listed = await store.list(200);
      assert.ok(listed.some((j) => j.id === job.id));
      const updated = await store.update(job.id, { status: 'failed', error: 'nope' }, Date.now());
      assert.equal(updated?.status, 'failed');
      assert.equal(updated?.error, 'nope');
      assert.equal(await store.get(job.id).then((j) => j?.error), 'nope');
    });
  });

  it('lets exactly one worker claim a queued job', async () => {
    await withStore(async (store) => {
      const job = makeJob();
      await store.create(job);
      const now = Date.now();
      const [a, b] = await Promise.all([store.claimNext('worker-a', now), store.claimNext('worker-b', now)]);
      const claimed = [a, b].filter((j): j is JobRecord => j !== null);
      assert.equal(claimed.length, 1);
      assert.equal(claimed[0]!.id, job.id);
      assert.equal(claimed[0]!.status, 'running');
      assert.equal(claimed[0]!.attempts, 1);
      assert.equal((await store.claimNext('worker-c', now))?.id === job.id, false);
    });
  });

  it('only finalizes or records progress for the owning worker', async () => {
    await withStore(async (store) => {
      const job = makeJob();
      await store.create(job);
      const claimed = (await store.claimNext('owner', Date.now()))!;
      const progress = { ...EMPTY_PROGRESS, frame: 3, totalFrames: 10, renderedFrames: 4, percent: 40 };
      assert.equal(await store.progress(job.id, 'intruder', progress, Date.now()), null);
      const afterProgress = await store.progress(job.id, 'owner', progress, Date.now());
      assert.equal(afterProgress?.progress.percent, 40);
      assert.equal(await store.finalize(job.id, 'intruder', { status: 'succeeded' }, Date.now()), null);
      const done = await store.finalize(job.id, 'owner', { status: 'succeeded', outputPath: '/tmp/x.mp4', outputBytes: 123 }, Date.now());
      assert.equal(done?.status, 'succeeded');
      assert.equal(done?.outputBytes, 123);
      assert.equal(claimed.workerId, 'owner');
    });
  });

  it('cancels queued jobs, flags running jobs and ignores finished ones', async () => {
    await withStore(async (store) => {
      const queued = makeJob();
      await store.create(queued);
      const first = await store.requestCancel(queued.id, Date.now());
      assert.equal(first.outcome, 'canceled');
      assert.equal(first.job?.status, 'canceled');
      const again = await store.requestCancel(queued.id, Date.now());
      assert.equal(again.outcome, 'finished');

      const running = makeJob();
      await store.create(running);
      const now = Date.now();
      const other = makeJob({ nextRunAt: now + 60_000 });
      await store.create(other);
      const claimed = await store.claimNext('worker', now);
      assert.ok(claimed);
      const targetId = claimed.id;
      const requested = await store.requestCancel(targetId, now);
      assert.equal(requested.outcome, 'requested');
      assert.equal(requested.job?.cancelRequested, true);
      assert.equal(await store.isCancelRequested(targetId), true);
      await store.finalize(targetId, 'worker', { status: 'canceled', cancelRequested: true, finishedAt: now }, now);
      const missing = await store.requestCancel('does-not-exist', now);
      assert.equal(missing.outcome, 'not_found');
    });
  });

  it('requeues stale running jobs and honours nextRunAt', async () => {
    await withStore(async (store) => {
      const job = makeJob();
      await store.create(job);
      const now = Date.now();
      const claimed = (await store.claimNext('dead', now))!;
      assert.equal(claimed.id, job.id);
      const requeued = await store.requeueStale(now + 60_000, now + 61_000, 'worker heartbeat timed out');
      assert.ok(requeued >= 1);
      const after = (await store.get(job.id))!;
      assert.equal(after.status, 'queued');
      assert.equal(after.workerId, null);
      assert.match(after.error ?? '', /heartbeat timed out/);
      const future = makeJob({ nextRunAt: now + 60_000 });
      await store.create(future);
      // Clear any older queued rows from earlier tests in this run so the next claim is deterministic.
      for (const row of await store.list(200)) {
        if (row.status === 'queued' && row.id !== future.id) await store.update(row.id, { status: 'canceled' }, now);
      }
      assert.equal(await store.claimNext('worker', now + 30_000), null);
      const claimedFuture = await store.claimNext('worker', now + 60_001);
      assert.equal(claimedFuture?.id, future.id);
    });
  });
});
