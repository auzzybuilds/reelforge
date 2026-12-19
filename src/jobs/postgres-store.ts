/** Optional Postgres job store. Enabled with `REELFORGE_DATABASE_URL` or `--database-url`. */

import { StoreError, errorMessage } from '../errors.js';
import type { JobFinalizePatch, JobStore } from './store.js';
import { EMPTY_PROGRESS, isTerminalStatus, type CancelResult, type JobProgress, type JobRecord, type JobStatus } from './types.js';

const TABLE = 'reelforge_jobs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ${TABLE} (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  template TEXT,
  scene_path TEXT,
  spec JSONB,
  options JSONB NOT NULL,
  status TEXT NOT NULL,
  progress JSONB NOT NULL,
  output_path TEXT,
  output_bytes BIGINT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  worker_id TEXT,
  cancel_requested BOOLEAN NOT NULL DEFAULT FALSE,
  next_run_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  started_at BIGINT,
  finished_at BIGINT
);
CREATE INDEX IF NOT EXISTS reelforge_jobs_queue_idx ON ${TABLE} (status, next_run_at, created_at);
`;

const COLUMNS = `id, title, template, scene_path, spec, options, status, progress, output_path, output_bytes, error,
  attempts, max_attempts, worker_id, cancel_requested, next_run_at, created_at, updated_at, started_at, finished_at`;

const STATUSES: readonly JobStatus[] = ['queued', 'running', 'succeeded', 'failed', 'canceled'];

interface PgRow {
  id: string;
  title: string;
  template: string | null;
  scene_path: string | null;
  spec: JobRecord['spec'] | null;
  options: JobRecord['options'];
  status: string;
  progress: JobProgress;
  output_path: string | null;
  output_bytes: string | number | null;
  error: string | null;
  attempts: number;
  max_attempts: number;
  worker_id: string | null;
  cancel_requested: boolean;
  next_run_at: string | number;
  created_at: string | number;
  updated_at: string | number;
  started_at: string | number | null;
  finished_at: string | number | null;
}

function num(value: string | number | null): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function rowToJob(row: PgRow): JobRecord {
  if (!STATUSES.includes(row.status as JobStatus)) {
    throw new StoreError(`Job ${row.id} has an unknown status "${row.status}"`);
  }
  return {
    id: row.id,
    title: row.title,
    template: row.template,
    scenePath: row.scene_path,
    spec: row.spec,
    options: row.options ?? {},
    status: row.status as JobStatus,
    progress: row.progress,
    outputPath: row.output_path,
    outputBytes: num(row.output_bytes),
    error: row.error,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    workerId: row.worker_id,
    cancelRequested: row.cancel_requested === true,
    nextRunAt: Number(row.next_run_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    startedAt: num(row.started_at),
    finishedAt: num(row.finished_at),
  };
}

// Minimal structural types for the parts of `pg` we use, so the package stays optional.
interface PgQueryResult<R> {
  rows: R[];
  rowCount: number | null;
}
interface PgClient {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  release(): void;
}
interface PgPool extends PgClient {
  connect(): Promise<PgClient>;
  end(): Promise<void>;
}

export interface PostgresStoreOptions {
  readonly connectionString: string;
  /** Maximum pool connections. Defaults to 5. */
  readonly maxConnections?: number;
}

export class PostgresJobStore implements JobStore {
  private readonly connectionString: string;
  private readonly maxConnections: number;
  private pool: PgPool | null = null;
  private closed = false;

  constructor(options: PostgresStoreOptions | string) {
    const opts = typeof options === 'string' ? { connectionString: options } : options;
    if (!opts.connectionString || !/^postgres(ql)?:\/\//i.test(opts.connectionString)) {
      throw new StoreError('Postgres connection string must start with postgres:// or postgresql://');
    }
    this.connectionString = opts.connectionString;
    this.maxConnections = opts.maxConnections ?? 5;
  }

  private get db(): PgPool {
    if (!this.pool) throw new StoreError('The job store is not initialised. Call init() first.');
    return this.pool;
  }

  async init(): Promise<void> {
    if (this.pool) return;
    if (this.closed) throw new StoreError('The job store is closed');
    let pg: { Pool: new (config: { connectionString: string; max: number }) => PgPool };
    try {
      pg = (await import('pg')) as unknown as { Pool: new (config: { connectionString: string; max: number }) => PgPool };
    } catch (error) {
      throw new StoreError(
        `Postgres support needs the optional "pg" package (npm install pg): ${errorMessage(error)}`,
        { cause: error },
      );
    }
    const pool = new pg.Pool({ connectionString: this.connectionString, max: this.maxConnections });
    try {
      await pool.query(SCHEMA);
    } catch (error) {
      await pool.end().catch(() => undefined);
      throw new StoreError(`Cannot initialise the Postgres schema: ${errorMessage(error)}`, { cause: error });
    }
    this.pool = pool;
  }

  async create(job: JobRecord): Promise<void> {
    try {
      await this.db.query(
        `INSERT INTO ${TABLE} (${COLUMNS}) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7,$8::jsonb,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
        [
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
          job.cancelRequested,
          job.nextRunAt,
          job.createdAt,
          job.updatedAt,
          job.startedAt,
          job.finishedAt,
        ],
      );
    } catch (error) {
      throw new StoreError(`Cannot create job ${job.id}: ${errorMessage(error)}`, { cause: error });
    }
  }

  async get(id: string): Promise<JobRecord | null> {
    const result = await this.db.query<PgRow>(`SELECT ${COLUMNS} FROM ${TABLE} WHERE id = $1`, [id]);
    return result.rows[0] ? rowToJob(result.rows[0]) : null;
  }

  async list(limit: number): Promise<JobRecord[]> {
    const capped = Math.min(500, Math.max(1, Math.floor(limit)));
    const result = await this.db.query<PgRow>(`SELECT ${COLUMNS} FROM ${TABLE} ORDER BY created_at DESC, id DESC LIMIT $1`, [capped]);
    return result.rows.map(rowToJob);
  }

  async claimNext(workerId: string, now: number): Promise<JobRecord | null> {
    const result = await this.db.query<PgRow>(
      `UPDATE ${TABLE}
       SET status = 'running', worker_id = $1, attempts = attempts + 1, started_at = $2, updated_at = $2, cancel_requested = FALSE
       WHERE id = (
         SELECT id FROM ${TABLE}
         WHERE status = 'queued' AND next_run_at <= $2
         ORDER BY created_at ASC, id ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED
       ) AND status = 'queued'
       RETURNING ${COLUMNS}`,
      [workerId, now],
    );
    return result.rows[0] ? rowToJob(result.rows[0]) : null;
  }

  async progress(id: string, workerId: string, progress: JobProgress, now: number): Promise<JobRecord | null> {
    const result = await this.db.query<PgRow>(
      `UPDATE ${TABLE} SET progress = $1::jsonb, updated_at = $2
       WHERE id = $3 AND worker_id = $4 AND status = 'running'
       RETURNING ${COLUMNS}`,
      [JSON.stringify(progress), now, id, workerId],
    );
    return result.rows[0] ? rowToJob(result.rows[0]) : null;
  }

  private patchAssignments(patch: JobFinalizePatch, startIndex: number): { sets: string[]; values: unknown[] } {
    const sets: string[] = [];
    const values: unknown[] = [];
    let index = startIndex;
    const set = (column: string, value: unknown, cast = ''): void => {
      sets.push(`${column} = $${index}${cast}`);
      values.push(value);
      index += 1;
    };
    if (patch.status !== undefined) set('status', patch.status);
    if (patch.progress !== undefined) set('progress', JSON.stringify(patch.progress), '::jsonb');
    if (patch.outputPath !== undefined) set('output_path', patch.outputPath);
    if (patch.outputBytes !== undefined) set('output_bytes', patch.outputBytes);
    if (patch.error !== undefined) set('error', patch.error);
    if (patch.workerId !== undefined) set('worker_id', patch.workerId);
    if (patch.cancelRequested !== undefined) set('cancel_requested', patch.cancelRequested);
    if (patch.nextRunAt !== undefined) set('next_run_at', patch.nextRunAt);
    if (patch.startedAt !== undefined) set('started_at', patch.startedAt);
    if (patch.finishedAt !== undefined) set('finished_at', patch.finishedAt);
    return { sets, values };
  }

  async finalize(id: string, workerId: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null> {
    const { sets, values } = this.patchAssignments(patch, 1);
    sets.push(`updated_at = $${values.length + 1}`);
    values.push(now);
    values.push(id, workerId);
    const result = await this.db.query<PgRow>(
      `UPDATE ${TABLE} SET ${sets.join(', ')}
       WHERE id = $${values.length - 1} AND worker_id = $${values.length} AND status = 'running'
       RETURNING ${COLUMNS}`,
      values,
    );
    return result.rows[0] ? rowToJob(result.rows[0]) : null;
  }

  async update(id: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null> {
    const { sets, values } = this.patchAssignments(patch, 1);
    sets.push(`updated_at = $${values.length + 1}`);
    values.push(now);
    values.push(id);
    const result = await this.db.query<PgRow>(`UPDATE ${TABLE} SET ${sets.join(', ')} WHERE id = $${values.length} RETURNING ${COLUMNS}`, values);
    return result.rows[0] ? rowToJob(result.rows[0]) : null;
  }

  async isCancelRequested(id: string): Promise<boolean> {
    const result = await this.db.query<{ cancel_requested: boolean }>(`SELECT cancel_requested FROM ${TABLE} WHERE id = $1`, [id]);
    return result.rows[0]?.cancel_requested === true;
  }

  async requestCancel(id: string, now: number): Promise<CancelResult> {
    const client = await this.db.connect();
    try {
      await client.query('BEGIN');
      const found = await client.query<PgRow>(`SELECT ${COLUMNS} FROM ${TABLE} WHERE id = $1 FOR UPDATE`, [id]);
      const row = found.rows[0];
      if (!row) {
        await client.query('COMMIT');
        return { outcome: 'not_found', job: null };
      }
      const job = rowToJob(row);
      if (isTerminalStatus(job.status)) {
        await client.query('COMMIT');
        return { outcome: 'finished', job };
      }
      let updated: PgRow | undefined;
      if (job.status === 'queued') {
        const result = await client.query<PgRow>(
          `UPDATE ${TABLE} SET status = 'canceled', cancel_requested = TRUE, updated_at = $2, finished_at = $2
           WHERE id = $1 AND status = 'queued' RETURNING ${COLUMNS}`,
          [id, now],
        );
        updated = result.rows[0];
      } else {
        const result = await client.query<PgRow>(
          `UPDATE ${TABLE} SET cancel_requested = TRUE, updated_at = $2 WHERE id = $1 RETURNING ${COLUMNS}`,
          [id, now],
        );
        updated = result.rows[0];
      }
      await client.query('COMMIT');
      return { outcome: job.status === 'queued' ? 'canceled' : 'requested', job: updated ? rowToJob(updated) : job };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw new StoreError(`Cannot cancel job ${id}: ${errorMessage(error)}`, { cause: error });
    } finally {
      client.release();
    }
  }

  async requeueStale(staleBefore: number, now: number, reason: string): Promise<number> {
    // A job the user asked to cancel must never be picked up again: finish it as canceled.
    const canceled = await this.db.query(
      `UPDATE ${TABLE}
       SET status = 'canceled', worker_id = NULL, cancel_requested = TRUE, error = NULL, finished_at = $1, updated_at = $1
       WHERE status = 'running' AND updated_at < $2 AND cancel_requested = TRUE`,
      [now, staleBefore],
    );
    const requeued = await this.db.query(
      `UPDATE ${TABLE}
       SET status = 'queued', worker_id = NULL, started_at = NULL, finished_at = NULL, next_run_at = $1, updated_at = $1,
           progress = $4::jsonb, error = $2
       WHERE status = 'running' AND updated_at < $3 AND cancel_requested = FALSE`,
      [now, reason, staleBefore, JSON.stringify(EMPTY_PROGRESS)],
    );
    return (canceled.rowCount ?? 0) + (requeued.rowCount ?? 0);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const pool = this.pool;
    this.pool = null;
    if (pool) {
      try {
        await pool.end();
      } catch (error) {
        throw new StoreError(`Cannot close the Postgres pool: ${errorMessage(error)}`, { cause: error });
      }
    }
  }
}
