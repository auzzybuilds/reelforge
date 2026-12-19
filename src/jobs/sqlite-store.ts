/** SQLite job store on top of Node's built-in `node:sqlite`. Safe for several worker processes on one file. */

import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { StoreError, errorMessage } from '../errors.js';
import type { JobFinalizePatch, JobStore } from './store.js';
import { EMPTY_PROGRESS, isTerminalStatus, type CancelResult, type JobProgress, type JobRecord, type JobStatus } from './types.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS reelforge_jobs (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  template TEXT,
  scene_path TEXT,
  spec TEXT,
  options TEXT NOT NULL,
  status TEXT NOT NULL,
  progress TEXT NOT NULL,
  output_path TEXT,
  output_bytes INTEGER,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  worker_id TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  next_run_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS reelforge_jobs_queue_idx ON reelforge_jobs (status, next_run_at, created_at);
`;

const COLUMNS = `id, title, template, scene_path, spec, options, status, progress, output_path, output_bytes, error,
  attempts, max_attempts, worker_id, cancel_requested, next_run_at, created_at, updated_at, started_at, finished_at`;

const STATUSES: readonly JobStatus[] = ['queued', 'running', 'succeeded', 'failed', 'canceled'];

interface JobRow {
  id: string;
  title: string;
  template: string | null;
  scene_path: string | null;
  spec: string | null;
  options: string;
  status: string;
  progress: string;
  output_path: string | null;
  output_bytes: number | null;
  error: string | null;
  attempts: number;
  max_attempts: number;
  worker_id: string | null;
  cancel_requested: number;
  next_run_at: number;
  created_at: number;
  updated_at: number;
  started_at: number | null;
  finished_at: number | null;
}

function parseJson<T>(text: string | null, fallback: T, what: string, id: string): T {
  if (text === null) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    throw new StoreError(`Job ${id} has a corrupt ${what} column: ${errorMessage(error)}`);
  }
}

function rowToJob(row: JobRow): JobRecord {
  if (!STATUSES.includes(row.status as JobStatus)) {
    throw new StoreError(`Job ${row.id} has an unknown status "${row.status}"`);
  }
  return {
    id: row.id,
    title: row.title,
    template: row.template,
    scenePath: row.scene_path,
    spec: parseJson<JobRecord['spec']>(row.spec, null, 'spec', row.id),
    options: parseJson<JobRecord['options']>(row.options, {}, 'options', row.id),
    status: row.status as JobStatus,
    progress: parseJson<JobProgress>(row.progress, { frame: 0, totalFrames: 0, renderedFrames: 0, percent: 0, fps: 0, etaSeconds: null, elapsedMs: 0 }, 'progress', row.id),
    outputPath: row.output_path,
    outputBytes: row.output_bytes,
    error: row.error,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    workerId: row.worker_id,
    cancelRequested: row.cancel_requested === 1,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export interface SqliteStoreOptions {
  /** File path or `:memory:`. */
  readonly path: string;
  /** How long a connection waits on a locked database, in milliseconds. Defaults to 5000. */
  readonly busyTimeoutMs?: number;
}

export class SqliteJobStore implements JobStore {
  readonly path: string;
  private readonly busyTimeoutMs: number;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(options: SqliteStoreOptions | string) {
    const opts = typeof options === 'string' ? { path: options } : options;
    this.path = opts.path;
    this.busyTimeoutMs = opts.busyTimeoutMs ?? 5000;
  }

  private get database(): DatabaseSync {
    if (!this.db) throw new StoreError('The job store is not initialised. Call init() first.');
    return this.db;
  }

  async init(): Promise<void> {
    if (this.db) return;
    if (this.closed) throw new StoreError('The job store is closed');
    if (this.path !== ':memory:') {
      const dir = path.dirname(path.resolve(this.path));
      try {
        mkdirSync(dir, { recursive: true });
      } catch (error) {
        throw new StoreError(`Cannot create database directory ${dir}: ${errorMessage(error)}`, { cause: error });
      }
    }
    try {
      const db = new DatabaseSync(this.path);
      db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(this.busyTimeoutMs))}`);
      if (this.path !== ':memory:') {
        db.exec('PRAGMA journal_mode = WAL');
        db.exec('PRAGMA synchronous = NORMAL');
      }
      db.exec('PRAGMA foreign_keys = ON');
      db.exec(SCHEMA);
      this.db = db;
    } catch (error) {
      throw new StoreError(`Cannot open SQLite database ${this.path}: ${errorMessage(error)}`, { cause: error });
    }
  }

  private tx<T>(fn: () => T): T {
    const db = this.database;
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // The transaction may already be rolled back by SQLite.
      }
      throw error;
    }
  }

  async create(job: JobRecord): Promise<void> {
    try {
      this.database
        .prepare(`INSERT INTO reelforge_jobs (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          job.id,
          job.title,
          job.template,
          job.scenePath,
          job.spec === null ? null : JSON.stringify(job.spec),
          JSON.stringify(job.options),
          job.status,
          JSON.stringify(job.progress),
          job.outputPath,
          job.outputBytes,
          job.error,
          job.attempts,
          job.maxAttempts,
          job.workerId,
          job.cancelRequested ? 1 : 0,
          job.nextRunAt,
          job.createdAt,
          job.updatedAt,
          job.startedAt,
          job.finishedAt,
        );
    } catch (error) {
      throw new StoreError(`Cannot create job ${job.id}: ${errorMessage(error)}`, { cause: error });
    }
  }

  async get(id: string): Promise<JobRecord | null> {
    const row = this.database.prepare(`SELECT ${COLUMNS} FROM reelforge_jobs WHERE id = ?`).get(id) as unknown as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  async list(limit: number): Promise<JobRecord[]> {
    const capped = Math.min(500, Math.max(1, Math.floor(limit)));
    const rows = this.database
      .prepare(`SELECT ${COLUMNS} FROM reelforge_jobs ORDER BY created_at DESC, id DESC LIMIT ?`)
      .all(capped) as unknown as JobRow[];
    return rows.map(rowToJob);
  }

  async claimNext(workerId: string, now: number): Promise<JobRecord | null> {
    return this.tx(() => {
      const db = this.database;
      const row = db
        .prepare(
          `UPDATE reelforge_jobs
           SET status = 'running', worker_id = ?, attempts = attempts + 1, started_at = ?, updated_at = ?, cancel_requested = 0
           WHERE id = (
             SELECT id FROM reelforge_jobs
             WHERE status = 'queued' AND next_run_at <= ?
             ORDER BY created_at ASC, id ASC
             LIMIT 1
           ) AND status = 'queued'
           RETURNING ${COLUMNS}`,
        )
        .get(workerId, now, now, now) as unknown as JobRow | undefined;
      return row ? rowToJob(row) : null;
    });
  }

  async progress(id: string, workerId: string, progress: JobProgress, now: number): Promise<JobRecord | null> {
    const row = this.database
      .prepare(
        `UPDATE reelforge_jobs SET progress = ?, updated_at = ?
         WHERE id = ? AND worker_id = ? AND status = 'running'
         RETURNING ${COLUMNS}`,
      )
      .get(JSON.stringify(progress), now, id, workerId) as unknown as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  private patchAssignments(patch: JobFinalizePatch): { sets: string[]; values: SQLInputValue[] } {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    const set = (column: string, value: SQLInputValue): void => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.status !== undefined) set('status', patch.status);
    if (patch.progress !== undefined) set('progress', JSON.stringify(patch.progress));
    if (patch.outputPath !== undefined) set('output_path', patch.outputPath);
    if (patch.outputBytes !== undefined) set('output_bytes', patch.outputBytes);
    if (patch.error !== undefined) set('error', patch.error);
    if (patch.workerId !== undefined) set('worker_id', patch.workerId);
    if (patch.cancelRequested !== undefined) set('cancel_requested', patch.cancelRequested ? 1 : 0);
    if (patch.nextRunAt !== undefined) set('next_run_at', patch.nextRunAt);
    if (patch.startedAt !== undefined) set('started_at', patch.startedAt);
    if (patch.finishedAt !== undefined) set('finished_at', patch.finishedAt);
    return { sets, values };
  }

  async finalize(id: string, workerId: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null> {
    const { sets, values } = this.patchAssignments(patch);
    sets.push('updated_at = ?');
    values.push(now);
    const row = this.database
      .prepare(
        `UPDATE reelforge_jobs SET ${sets.join(', ')}
         WHERE id = ? AND worker_id = ? AND status = 'running'
         RETURNING ${COLUMNS}`,
      )
      .get(...values, id, workerId) as unknown as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  async update(id: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null> {
    const { sets, values } = this.patchAssignments(patch);
    sets.push('updated_at = ?');
    values.push(now);
    const row = this.database
      .prepare(`UPDATE reelforge_jobs SET ${sets.join(', ')} WHERE id = ? RETURNING ${COLUMNS}`)
      .get(...values, id) as unknown as JobRow | undefined;
    return row ? rowToJob(row) : null;
  }

  async isCancelRequested(id: string): Promise<boolean> {
    const row = this.database.prepare('SELECT cancel_requested FROM reelforge_jobs WHERE id = ?').get(id) as unknown as
      | { cancel_requested: number }
      | undefined;
    return row !== undefined && row.cancel_requested === 1;
  }

  async requestCancel(id: string, now: number): Promise<CancelResult> {
    return this.tx(() => {
      const db = this.database;
      const row = db
        .prepare(`SELECT ${COLUMNS} FROM reelforge_jobs WHERE id = ?`)
        .get(id) as unknown as JobRow | undefined;
      if (!row) return { outcome: 'not_found', job: null } as CancelResult;
      const job = rowToJob(row);
      if (isTerminalStatus(job.status)) return { outcome: 'finished', job } as CancelResult;
      if (job.status === 'queued') {
        const updated = db
          .prepare(
            `UPDATE reelforge_jobs SET status = 'canceled', cancel_requested = 1, updated_at = ?, finished_at = ?
             WHERE id = ? AND status = 'queued' RETURNING ${COLUMNS}`,
          )
          .get(now, now, id) as unknown as JobRow | undefined;
        return { outcome: 'canceled', job: updated ? rowToJob(updated) : job } as CancelResult;
      }
      const updated = db
        .prepare(`UPDATE reelforge_jobs SET cancel_requested = 1, updated_at = ? WHERE id = ? RETURNING ${COLUMNS}`)
        .get(now, id) as unknown as JobRow | undefined;
      return { outcome: 'requested', job: updated ? rowToJob(updated) : job } as CancelResult;
    });
  }

  async requeueStale(staleBefore: number, now: number, reason: string): Promise<number> {
    // A job the user asked to cancel must never be picked up again: finish it as canceled.
    const canceled = this.database
      .prepare(
        `UPDATE reelforge_jobs
         SET status = 'canceled', worker_id = NULL, cancel_requested = 1, error = NULL, finished_at = ?, updated_at = ?
         WHERE status = 'running' AND updated_at < ? AND cancel_requested = 1`,
      )
      .run(now, now, staleBefore);
    const requeued = this.database
      .prepare(
        `UPDATE reelforge_jobs
         SET status = 'queued', worker_id = NULL, started_at = NULL, finished_at = NULL, next_run_at = ?, updated_at = ?,
             progress = ?, error = ?
         WHERE status = 'running' AND updated_at < ? AND cancel_requested = 0`,
      )
      .run(now, now, JSON.stringify(EMPTY_PROGRESS), reason, staleBefore);
    return Number(canceled.changes) + Number(requeued.changes);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const db = this.db;
    this.db = null;
    if (db) {
      try {
        db.close();
      } catch (error) {
        throw new StoreError(`Cannot close SQLite database: ${errorMessage(error)}`, { cause: error });
      }
    }
  }
}
