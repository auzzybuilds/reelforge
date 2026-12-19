import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { StoreError } from '../../src/errors.js';
import { SqliteJobStore } from '../../src/jobs/sqlite-store.js';
import { EMPTY_PROGRESS, type JobRecord } from '../../src/jobs/types.js';
import { makeTempDir, tinyVideo } from '../helpers.js';

function makeJob(id: string, overrides: Partial<JobRecord> = {}): JobRecord {
  return {
    id,
    title: `job ${id}`,
    template: 'launch',
    scenePath: null,
    spec: null,
    options: { fps: 30 },
    status: 'queued',
    progress: EMPTY_PROGRESS,
    outputPath: null,
    outputBytes: null,
    error: null,
    attempts: 0,
    maxAttempts: 3,
    workerId: null,
    cancelRequested: false,
    nextRunAt: 0,
    createdAt: 1000,
    updatedAt: 1000,
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

async function withStore(fn: (store: SqliteJobStore, file: string) => Promise<void>): Promise<void> {
  const temp = await makeTempDir();
  const file = path.join(temp.dir, 'nested', 'jobs.db');
  const store = new SqliteJobStore({ path: file });
  await store.init();
  try {
    await fn(store, file);
  } finally {
    await store.close();
    await temp.cleanup();
  }
}

describe('SqliteJobStore', () => {
  it('creates the database file and schema, and is idempotent on init', async () => {
    await withStore(async (store, file) => {
      await store.init();
      const raw = new DatabaseSync(file);
      const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
      const indexes = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[];
      raw.close();
      assert.ok(tables.some((t) => t.name === 'reelforge_jobs'));
      assert.ok(indexes.some((i) => i.name === 'reelforge_jobs_queue_idx'));
    });
  });

  it('round-trips every field of a job', async () => {
    await withStore(async (store) => {
      const job = makeJob('j1', {
        spec: tinyVideo(),
        options: { width: 640, height: 360, fps: 24, crf: 20, preset: 'fast' },
        progress: { frame: 4, totalFrames: 10, renderedFrames: 5, percent: 50, fps: 8.5, etaSeconds: 0.6, elapsedMs: 590 },
        error: 'previous problem',
        attempts: 2,
        workerId: 'w-1',
        cancelRequested: true,
        nextRunAt: 5000,
        startedAt: 1200,
        finishedAt: null,
      });
      await store.create(job);
      const loaded = await store.get('j1');
      assert.deepEqual(loaded, job);
      assert.equal(await store.get('missing'), null);
    });
  });

  it('rejects duplicate ids and unknown stores', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('dup'));
      await assert.rejects(() => store.create(makeJob('dup')), StoreError);
      const unopened = new SqliteJobStore({ path: ':memory:' });
      await assert.rejects(() => unopened.get('x'), /not initialised/);
      await unopened.init();
      await unopened.create(makeJob('ok'));
      assert.equal((await unopened.get('ok'))?.id, 'ok');
      await unopened.close();
      await assert.rejects(() => unopened.get('ok'), /not initialised/);
    });
  });

  it('lists jobs newest first with a limit', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('a', { createdAt: 10 }));
      await store.create(makeJob('b', { createdAt: 30 }));
      await store.create(makeJob('c', { createdAt: 20 }));
      assert.deepEqual((await store.list(10)).map((j) => j.id), ['b', 'c', 'a']);
      assert.deepEqual((await store.list(2)).map((j) => j.id), ['b', 'c']);
      assert.deepEqual((await store.list(0)).map((j) => j.id), ['b']);
    });
  });

  it('claims the oldest eligible queued job atomically', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('late', { createdAt: 10, nextRunAt: 500 }));
      await store.create(makeJob('first', { createdAt: 10, nextRunAt: 100 }));
      await store.create(makeJob('second', { createdAt: 20, nextRunAt: 100 }));
      await store.create(makeJob('running', { status: 'running', createdAt: 1 }));
      const claimed = await store.claimNext('w1', 200);
      assert.equal(claimed?.id, 'first');
      assert.equal(claimed?.status, 'running');
      assert.equal(claimed?.workerId, 'w1');
      assert.equal(claimed?.attempts, 1);
      assert.equal(claimed?.startedAt, 200);
      assert.equal(claimed?.updatedAt, 200);
      const next = await store.claimNext('w2', 200);
      assert.equal(next?.id, 'second');
      assert.equal(await store.claimNext('w3', 200), null);
      const later = await store.claimNext('w3', 500);
      assert.equal(later?.id, 'late');
      assert.equal(await store.claimNext('w3', 500), null);
    });
  });

  it('clears cancelRequested when a job is claimed again', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('c1', { cancelRequested: true, attempts: 1 }));
      const claimed = await store.claimNext('w', 10);
      assert.equal(claimed?.cancelRequested, false);
      assert.equal(claimed?.attempts, 2);
    });
  });

  it('never hands the same job to two connections', async () => {
    const temp = await makeTempDir();
    const file = path.join(temp.dir, 'shared.db');
    const a = new SqliteJobStore({ path: file });
    const b = new SqliteJobStore({ path: file });
    await a.init();
    await b.init();
    try {
      const total = 24;
      for (let i = 0; i < total; i += 1) {
        await a.create(makeJob(`job-${String(i).padStart(2, '0')}`, { createdAt: i }));
      }
      const claimedA: string[] = [];
      const claimedB: string[] = [];
      const drain = async (store: SqliteJobStore, out: string[]): Promise<void> => {
        for (;;) {
          const job = await store.claimNext(out === claimedA ? 'worker-a' : 'worker-b', 10_000);
          if (!job) return;
          out.push(job.id);
        }
      };
      await Promise.all([drain(a, claimedA), drain(b, claimedB)]);
      const all = [...claimedA, ...claimedB];
      assert.equal(all.length, total, 'every job must be claimed exactly once');
      assert.equal(new Set(all).size, total);
    } finally {
      await a.close();
      await b.close();
      await temp.cleanup();
    }
  });

  it('guards progress and finalize by worker id and running status', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('g1'));
      assert.equal(await store.progress('g1', 'w1', { ...EMPTY_PROGRESS, percent: 10 }, 5), null, 'queued jobs reject progress');
      const claimed = await store.claimNext('w1', 10);
      assert.ok(claimed);
      const updated = await store.progress('g1', 'w1', { ...EMPTY_PROGRESS, renderedFrames: 3, percent: 30 }, 20);
      assert.equal(updated?.progress.percent, 30);
      assert.equal(updated?.updatedAt, 20);
      assert.equal(await store.progress('g1', 'w2', { ...EMPTY_PROGRESS, percent: 99 }, 21), null, 'other workers cannot write progress');
      assert.equal(await store.finalize('g1', 'w2', { status: 'succeeded', outputPath: '/hack.mp4' }, 22), null);
      const done = await store.finalize('g1', 'w1', { status: 'succeeded', outputPath: '/out/g1.mp4', outputBytes: 777, finishedAt: 30 }, 30);
      assert.equal(done?.status, 'succeeded');
      assert.equal(done?.outputBytes, 777);
      assert.equal(done?.finishedAt, 30);
      assert.equal(await store.finalize('g1', 'w1', { status: 'failed', error: 'late' }, 31), null, 'finished jobs are immutable for workers');
      assert.equal(await store.progress('g1', 'w1', { ...EMPTY_PROGRESS, percent: 5 }, 32), null);
    });
  });

  it('update() patches unconditionally', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('u1'));
      const updated = await store.update('u1', { status: 'failed', error: 'manual', finishedAt: 77, outputBytes: 10, nextRunAt: 99 }, 80);
      assert.equal(updated?.status, 'failed');
      assert.equal(updated?.error, 'manual');
      assert.equal(updated?.finishedAt, 77);
      assert.equal(updated?.outputBytes, 10);
      assert.equal(updated?.nextRunAt, 99);
      assert.equal(updated?.updatedAt, 80);
      assert.equal(await store.update('missing', { status: 'failed' }, 1), null);
    });
  });

  it('requestCancel handles queued, running, finished and unknown jobs', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('queued'));
      await store.create(makeJob('running', { createdAt: 2 }));
      await store.create(makeJob('done', { createdAt: 3, status: 'succeeded', finishedAt: 5 }));

      const queued = await store.requestCancel('queued', 50);
      assert.equal(queued.outcome, 'canceled');
      assert.equal(queued.job?.status, 'canceled');
      assert.equal(queued.job?.cancelRequested, true);
      assert.equal(queued.job?.finishedAt, 50);
      assert.equal((await store.get('queued'))?.status, 'canceled');

      // Pretend the running job was claimed by a worker.
      await store.claimNext('w', 10);
      const running = await store.requestCancel('running', 60);
      // 'queued' was cancelled, so the claim picked the older remaining job: 'running'.
      assert.equal(running.outcome, 'requested');
      assert.equal(running.job?.status, 'running');
      assert.equal(running.job?.cancelRequested, true);
      assert.equal(await store.isCancelRequested('running'), true);
      assert.equal(await store.isCancelRequested('done'), false);
      assert.equal(await store.isCancelRequested('nope'), false);

      const finished = await store.requestCancel('done', 70);
      assert.equal(finished.outcome, 'finished');
      assert.equal(finished.job?.status, 'succeeded');
      assert.equal(finished.job?.finishedAt, 5);

      const missing = await store.requestCancel('nope', 80);
      assert.equal(missing.outcome, 'not_found');
      assert.equal(missing.job, null);
    });
  });

  it('cancelling a queued job twice reports it as finished', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('twice'));
      assert.equal((await store.requestCancel('twice', 1)).outcome, 'canceled');
      assert.equal((await store.requestCancel('twice', 2)).outcome, 'finished');
    });
  });

  it('requeues only stale running jobs', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('old', { createdAt: 1 }));
      await store.create(makeJob('fresh', { createdAt: 2 }));
      await store.create(makeJob('waiting', { createdAt: 3 }));
      await store.claimNext('dead', 100);
      await store.progress('old', 'dead', { ...EMPTY_PROGRESS, percent: 10 }, 100);
      await store.claimNext('alive', 100);
      await store.progress('fresh', 'alive', { ...EMPTY_PROGRESS, percent: 10 }, 900);
      const count = await store.requeueStale(500, 1000, 'heartbeat lost');
      assert.equal(count, 1);
      const old = await store.get('old');
      assert.equal(old?.status, 'queued');
      assert.equal(old?.workerId, null);
      assert.equal(old?.error, 'heartbeat lost');
      assert.equal(old?.nextRunAt, 1000);
      assert.equal(old?.startedAt, null);
      const fresh = await store.get('fresh');
      assert.equal(fresh?.status, 'running');
      assert.equal((await store.get('waiting'))?.status, 'queued');
    });
  });

  it('persists jobs across close and reopen, including WAL sidecars', async () => {
    const temp = await makeTempDir();
    const file = path.join(temp.dir, 'persist.db');
    try {
      const first = new SqliteJobStore({ path: file });
      await first.init();
      await first.create(makeJob('p1', { spec: tinyVideo(), title: 'persisted' }));
      await first.close();
      const second = new SqliteJobStore({ path: file });
      await second.init();
      const loaded = await second.get('p1');
      assert.equal(loaded?.title, 'persisted');
      assert.equal(loaded?.spec?.meta.name, 'tiny');
      await second.close();
    } finally {
      await temp.cleanup();
    }
  });

  it('reports corrupt JSON columns as StoreError', async () => {
    await withStore(async (store, file) => {
      await store.create(makeJob('corrupt'));
      const raw = new DatabaseSync(file);
      raw.prepare("UPDATE reelforge_jobs SET progress = 'not json' WHERE id = 'corrupt'").run();
      raw.close();
      await assert.rejects(() => store.get('corrupt'), /corrupt progress column/);
    });
  });

  it('supports in-memory databases that are isolated from each other', async () => {
    const a = new SqliteJobStore({ path: ':memory:' });
    const b = new SqliteJobStore({ path: ':memory:' });
    await a.init();
    await b.init();
    await a.create(makeJob('only-a'));
    assert.equal((await a.get('only-a'))?.id, 'only-a');
    assert.equal(await b.get('only-a'), null);
    await a.close();
    await b.close();
  });

  it('rejects an unknown status stored in the database', async () => {
    await withStore(async (store, file) => {
      await store.create(makeJob('weird'));
      const raw = new DatabaseSync(file);
      raw.prepare("UPDATE reelforge_jobs SET status = 'exploded' WHERE id = 'weird'").run();
      raw.close();
      await assert.rejects(() => store.get('weird'), /unknown status/);
    });
  });

  it('requeueStale resets progress and finishes cancel-requested jobs as canceled', async () => {
    await withStore(async (store) => {
      await store.create(makeJob('a'));
      await store.create(makeJob('b'));
      const now = 10_000;
      assert.equal((await store.claimNext('dead', now))?.id, 'a');
      const claimedB = await store.claimNext('dead', now);
      assert.equal(claimedB?.id, 'b');
      const withProgress = { ...EMPTY_PROGRESS, frame: 4, totalFrames: 10, renderedFrames: 5, percent: 50 };
      assert.ok(await store.progress('a', 'dead', withProgress, now));
      // The user cancels job b while the dead worker still "owns" it.
      const cancel = await store.requestCancel('b', now);
      assert.equal(cancel.outcome, 'requested');

      const processed = await store.requeueStale(now + 1, now + 5, 'heartbeat lost');
      assert.equal(processed, 2);

      const a = (await store.get('a'))!;
      assert.equal(a.status, 'queued');
      assert.equal(a.workerId, null);
      assert.equal(a.error, 'heartbeat lost');
      assert.deepEqual(a.progress, EMPTY_PROGRESS, 'a requeued job starts with clean progress');
      assert.equal(a.finishedAt, null);

      const b = (await store.get('b'))!;
      assert.equal(b.status, 'canceled');
      assert.equal(b.workerId, null);
      assert.equal(b.error, null);
      assert.equal(b.finishedAt, now + 5);
      assert.equal(b.cancelRequested, true);
      // The canceled job can never be claimed again; only job a is left.
      const next = await store.claimNext('alive', now + 6);
      assert.equal(next?.id, 'a');
      assert.equal(next?.attempts, 2);
      assert.equal(next?.cancelRequested, false);
      assert.equal(await store.claimNext('alive', now + 6), null);
    });
  });
});
