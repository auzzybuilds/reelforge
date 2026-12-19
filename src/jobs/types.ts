/** Shared job types for the queue, the stores and the HTTP API. */

import type { Video } from '../types.js';

export type JobStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface JobProgress {
  /** Source timeline frame of the last written frame. */
  readonly frame: number;
  readonly totalFrames: number;
  readonly renderedFrames: number;
  /** 0 to 100. */
  readonly percent: number;
  /** Render speed so far in frames per second. */
  readonly fps: number;
  readonly etaSeconds: number | null;
  readonly elapsedMs: number;
}

export const EMPTY_PROGRESS: JobProgress = Object.freeze({
  frame: 0,
  totalFrames: 0,
  renderedFrames: 0,
  percent: 0,
  fps: 0,
  etaSeconds: null,
  elapsedMs: 0,
});

/** Per-job output overrides. */
export interface JobRenderOptions {
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly crf?: number;
  readonly preset?: string;
}

export interface JobRecord {
  readonly id: string;
  readonly title: string;
  /** Built-in template name, when the job renders a template. */
  readonly template: string | null;
  /** Scene file path (relative to the scenes directory), when the job renders a file. */
  readonly scenePath: string | null;
  /** Inline video definition, when the job was submitted as data. */
  readonly spec: Video | null;
  readonly options: JobRenderOptions;
  readonly status: JobStatus;
  readonly progress: JobProgress;
  readonly outputPath: string | null;
  readonly outputBytes: number | null;
  readonly error: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly workerId: string | null;
  readonly cancelRequested: boolean;
  /** Epoch milliseconds. The job is eligible to be claimed at or after this time. */
  readonly nextRunAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export interface NewJobInput {
  readonly title?: string;
  readonly template?: string;
  readonly scenePath?: string;
  readonly spec?: Video;
  readonly options?: JobRenderOptions;
  readonly maxAttempts?: number;
}

export type CancelOutcome = 'canceled' | 'requested' | 'finished' | 'not_found';

export interface CancelResult {
  readonly outcome: CancelOutcome;
  readonly job: JobRecord | null;
}

export interface JobRunnerContext {
  /** Report render progress. Calls are safe to make after cancellation; the queue ignores them. */
  onProgress(progress: JobProgress): void;
  /** True when cancellation was requested for this job (in this process or another one). */
  shouldCancel(): Promise<boolean>;
  /** Aborted when the job is cancelled or the queue stops. */
  readonly signal: AbortSignal;
  readonly workerId: string;
}

export interface JobRunnerResult {
  readonly outputPath: string;
  readonly outputBytes: number;
}

export type JobRunner = (job: JobRecord, ctx: JobRunnerContext) => Promise<JobRunnerResult>;

export const TERMINAL_STATUSES: readonly JobStatus[] = Object.freeze(['succeeded', 'failed', 'canceled']);

export function isTerminalStatus(status: JobStatus): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'canceled';
}

/** Public JSON shape of a job. `outputPath` is internal and never sent to clients. */
export interface PublicJob {
  readonly id: string;
  readonly title: string;
  readonly template: string | null;
  readonly scenePath: string | null;
  readonly options: JobRenderOptions;
  readonly status: JobStatus;
  readonly progress: JobProgress;
  readonly videoUrl: string | null;
  readonly outputBytes: number | null;
  readonly error: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export function toPublicJob(job: JobRecord): PublicJob {
  return {
    id: job.id,
    title: job.title,
    template: job.template,
    scenePath: job.scenePath,
    options: job.options,
    status: job.status,
    progress: job.progress,
    videoUrl: job.status === 'succeeded' ? `/api/jobs/${job.id}/video` : null,
    outputBytes: job.outputBytes,
    error: job.error,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
  };
}
