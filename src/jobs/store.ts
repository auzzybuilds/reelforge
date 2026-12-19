/** Job store contract shared by the SQLite and Postgres backends. */

import type { CancelResult, JobProgress, JobRecord, JobStatus } from './types.js';

/** Fields a worker may change on a running job. */
export interface JobFinalizePatch {
  readonly status: JobStatus;
  readonly progress?: JobProgress;
  readonly outputPath?: string | null;
  readonly outputBytes?: number | null;
  readonly error?: string | null;
  readonly workerId?: string | null;
  readonly cancelRequested?: boolean;
  readonly nextRunAt?: number;
  readonly startedAt?: number | null;
  readonly finishedAt?: number | null;
}

export interface JobStore {
  /** Create tables and prepare the connection. Idempotent. */
  init(): Promise<void>;
  create(job: JobRecord): Promise<void>;
  get(id: string): Promise<JobRecord | null>;
  /** Newest first. */
  list(limit: number): Promise<JobRecord[]>;
  /**
   * Atomically move the oldest eligible queued job (`status = 'queued'` and
   * `next_run_at <= now`) to `running`, assign `workerId`, increment `attempts` and
   * clear `cancelRequested`. Returns null when no job is ready.
   */
  claimNext(workerId: string, now: number): Promise<JobRecord | null>;
  /**
   * Update progress for a job that is still running under `workerId`.
   * Returns the updated job, or null when the job is no longer owned by this worker.
   */
  progress(id: string, workerId: string, progress: JobProgress, now: number): Promise<JobRecord | null>;
  /**
   * Apply a patch to a job that is still running under `workerId`.
   * Returns the updated job, or null when the job is no longer owned by this worker.
   */
  finalize(id: string, workerId: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null>;
  /**
   * Unconditional patch. Used for administrative fixes and tests; workers use `finalize`.
   */
  update(id: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null>;
  isCancelRequested(id: string): Promise<boolean>;
  /**
   * Cancel a queued job immediately (status becomes `canceled`), or flag a running job
   * (`cancelRequested = true`, outcome `requested`). Finished jobs return `finished`.
   */
  requestCancel(id: string, now: number): Promise<CancelResult>;
  /**
   * Requeue jobs that are still `running` but have not been updated since `staleBefore`.
   * Returns the number of jobs requeued.
   */
  requeueStale(staleBefore: number, now: number, reason: string): Promise<number>;
  close(): Promise<void>;
}

export interface StoreOptions {
  /** SQLite file path (or `:memory:`). Defaults to `.reelforge/reelforge.db`. */
  readonly sqlitePath?: string;
  /** Postgres connection string. When set, Postgres is used instead of SQLite. */
  readonly databaseUrl?: string;
}

export function resolveStoreOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): StoreOptions {
  return {
    sqlitePath: env.REELFORGE_DB && env.REELFORGE_DB.length > 0 ? env.REELFORGE_DB : undefined,
    databaseUrl: env.REELFORGE_DATABASE_URL && env.REELFORGE_DATABASE_URL.length > 0 ? env.REELFORGE_DATABASE_URL : undefined,
  };
}

/** True when the value looks like a Postgres connection string. */
export function isPostgresUrl(value: string): boolean {
  return /^postgres(ql)?:\/\//i.test(value);
}
