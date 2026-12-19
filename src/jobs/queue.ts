/**
 * Job queue: in-process workers that claim jobs from a shared store.
 *
 * Several `JobQueue` instances (in one process or in several worker processes) can share one
 * store. Claims are atomic, progress writes and final writes are guarded by the worker id, and
 * cancellation works both in-process (through an AbortController) and across processes
 * (through the `cancel_requested` flag in the store).
 */

import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { errorMessage } from '../errors.js';
import type { JobStore } from './store.js';
import {
  EMPTY_PROGRESS,
  type CancelResult,
  type JobProgress,
  type JobRecord,
  type JobRenderOptions,
  type JobRunner,
  type JobRunnerContext,
  type NewJobInput,
} from './types.js';

export interface JobQueueOptions {
  readonly store: JobStore;
  readonly runner: JobRunner;
  /** Number of jobs this queue runs at the same time. Defaults to 1. */
  readonly concurrency?: number;
  /** Identifier written to jobs claimed by this queue. Defaults to `worker-<pid>-<random>`. */
  readonly workerId?: string;
  /** How often an idle worker checks the store, in milliseconds. Defaults to 200. */
  readonly pollIntervalMs?: number;
  /** Base delay for retries, in milliseconds. Retry n waits `retryDelayMs * 2^(n-1)`. Defaults to 500. */
  readonly retryDelayMs?: number;
  /** Default maximum attempts for submitted jobs. Defaults to 3. */
  readonly maxAttempts?: number;
  /** Requeue running jobs that have not reported progress for this many milliseconds at start(). 0 disables it. Defaults to 60000. */
  readonly staleJobMs?: number;
  /** Injectable clock for tests. Defaults to `Date.now`. */
  readonly now?: () => number;
  /** Injectable id generator for tests. Defaults to `crypto.randomUUID`. */
  readonly idGenerator?: () => string;
  /** Optional log sink for queue-level problems (claim errors, lost ownership). */
  readonly logger?: (message: string) => void;
}

export interface QueueStats {
  readonly started: boolean;
  readonly stopping: boolean;
  readonly concurrency: number;
  readonly active: number;
  readonly workerId: string;
}

const JOB_OPTION_KEYS = ['width', 'height', 'fps', 'crf', 'preset'] as const;

export class JobQueue {
  readonly workerId: string;
  readonly concurrency: number;
  private readonly store: JobStore;
  private readonly runner: JobRunner;
  private readonly pollIntervalMs: number;
  private readonly retryDelayMs: number;
  private readonly defaultMaxAttempts: number;
  private readonly staleJobMs: number;
  private readonly clock: () => number;
  private readonly idGenerator: () => string;
  private readonly logger: (message: string) => void;
  private readonly emitter = new EventEmitter();
  private readonly active = new Map<string, AbortController>();
  private readonly waiters = new Set<() => void>();
  private loops: Promise<void>[] = [];
  private started = false;
  private running = false;
  private stopping = false;

  constructor(options: JobQueueOptions) {
    const concurrency = options.concurrency ?? 1;
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
      throw new RangeError('JobQueue concurrency must be an integer between 1 and 64');
    }
    if (options.pollIntervalMs !== undefined && !(options.pollIntervalMs > 0)) {
      throw new RangeError('pollIntervalMs must be greater than 0');
    }
    if (options.retryDelayMs !== undefined && !(options.retryDelayMs >= 0)) {
      throw new RangeError('retryDelayMs must be 0 or greater');
    }
    if (options.maxAttempts !== undefined && (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1)) {
      throw new RangeError('maxAttempts must be an integer of at least 1');
    }
    this.store = options.store;
    this.runner = options.runner;
    this.concurrency = concurrency;
    this.workerId = options.workerId ?? `worker-${process.pid}-${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    this.retryDelayMs = options.retryDelayMs ?? 500;
    this.defaultMaxAttempts = options.maxAttempts ?? 3;
    this.staleJobMs = options.staleJobMs ?? 60_000;
    this.clock = options.now ?? Date.now;
    this.idGenerator = options.idGenerator ?? randomUUID;
    this.logger = options.logger ?? (() => undefined);
  }

  /** Subscribe to job state changes. Every created, started, progress, retry and final state emits `job`. */
  on(event: 'job', listener: (job: JobRecord) => void): this;
  on(event: 'queue:error', listener: (error: Error, context: string) => void): this;
  on(event: 'job' | 'queue:error', listener: (...args: any[]) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  once(event: 'job', listener: (job: JobRecord) => void): this;
  once(event: 'queue:error', listener: (error: Error, context: string) => void): this;
  once(event: 'job' | 'queue:error', listener: (...args: any[]) => void): this {
    this.emitter.once(event, listener);
    return this;
  }

  off(event: 'job', listener: (job: JobRecord) => void): this;
  off(event: 'queue:error', listener: (error: Error, context: string) => void): this;
  off(event: 'job' | 'queue:error', listener: (...args: any[]) => void): this {
    this.emitter.off(event, listener);
    return this;
  }

  private emitJob(job: JobRecord): void {
    this.emitter.emit('job', job);
  }

  private queueError(error: unknown, context: string): void {
    const err = error instanceof Error ? error : new Error(String(error));
    if (this.emitter.listenerCount('queue:error') > 0) this.emitter.emit('queue:error', err, context);
    else this.logger(`[reelforge queue] ${context}: ${err.message}`);
  }

  stats(): QueueStats {
    return {
      started: this.started,
      stopping: this.stopping,
      concurrency: this.concurrency,
      active: this.active.size,
      workerId: this.workerId,
    };
  }

  /** Start the worker loops. Requeues stale running jobs first when `staleJobMs` is set. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.running = true;
    this.stopping = false;
    if (this.staleJobMs > 0) {
      try {
        const now = this.clock();
        const count = await this.store.requeueStale(now - this.staleJobMs, now, 'Worker heartbeat lost; job requeued');
        if (count > 0) this.logger(`[reelforge queue] requeued ${count} stale job(s)`);
      } catch (error) {
        this.queueError(error, 'requeue-stale');
      }
    }
    this.loops = Array.from({ length: this.concurrency }, () => this.loop());
  }

  /** Stop claiming jobs, abort running jobs (they are requeued) and wait for the loops to exit. */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.stopping = true;
    this.running = false;
    for (const controller of this.active.values()) controller.abort();
    this.wakeLoops();
    const loops = this.loops;
    this.loops = [];
    await Promise.allSettled(loops);
    this.started = false;
    this.stopping = false;
  }

  /** Validate and persist a new queued job. */
  async submit(input: NewJobInput): Promise<JobRecord> {
    if (typeof input !== 'object' || input === null) throw new TypeError('Job input must be an object');
    const sources = [input.template !== undefined, input.scenePath !== undefined, input.spec !== undefined].filter(Boolean).length;
    if (sources !== 1) throw new TypeError('Provide exactly one of `template`, `scenePath` or `spec`');
    if (input.template !== undefined && (typeof input.template !== 'string' || input.template.length === 0 || input.template.length > 64)) {
      throw new TypeError('template must be a non-empty string of at most 64 characters');
    }
    if (input.scenePath !== undefined && (typeof input.scenePath !== 'string' || input.scenePath.trim().length === 0 || input.scenePath.length > 512)) {
      throw new TypeError('scenePath must be a non-empty string of at most 512 characters');
    }
    if (input.spec !== undefined && (typeof input.spec !== 'object' || input.spec === null)) {
      throw new TypeError('spec must be a video definition object');
    }
    const maxAttempts = input.maxAttempts ?? this.defaultMaxAttempts;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 10) {
      throw new TypeError('maxAttempts must be an integer between 1 and 10');
    }
    const options = sanitizeJobOptions(input.options);
    let title = typeof input.title === 'string' ? input.title.trim() : '';
    if (title.length > 200) throw new TypeError('title must be at most 200 characters');
    if (title.length === 0) {
      if (input.template) title = input.template;
      else if (input.scenePath) title = path.basename(input.scenePath);
      else title = input.spec?.meta?.name || 'render';
    }

    const now = this.clock();
    const job: JobRecord = {
      id: this.idGenerator(),
      title,
      template: input.template ?? null,
      scenePath: input.scenePath ?? null,
      spec: input.spec ?? null,
      options,
      status: 'queued',
      progress: EMPTY_PROGRESS,
      outputPath: null,
      outputBytes: null,
      error: null,
      attempts: 0,
      maxAttempts,
      workerId: null,
      cancelRequested: false,
      nextRunAt: now,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
    };
    await this.store.create(job);
    this.emitJob(job);
    this.wakeLoops();
    return job;
  }

  get(id: string): Promise<JobRecord | null> {
    return this.store.get(id);
  }

  list(limit = 50): Promise<JobRecord[]> {
    return this.store.list(limit);
  }

  /** Cancel a queued job or request cancellation of a running one. */
  async cancel(id: string): Promise<CancelResult> {
    const result = await this.store.requestCancel(id, this.clock());
    if (result.job && (result.outcome === 'canceled' || result.outcome === 'requested')) {
      this.emitJob(result.job);
    }
    if (result.outcome === 'requested') {
      const controller = this.active.get(id);
      if (controller) controller.abort();
    }
    return result;
  }

  private wakeLoops(): void {
    const pending = [...this.waiters];
    this.waiters.clear();
    for (const wake of pending) wake();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (!this.running) {
        resolve();
        return;
      }
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      this.waiters.add(done);
    });
  }

  private async loop(): Promise<void> {
    while (this.running) {
      let job: JobRecord | null = null;
      try {
        job = await this.store.claimNext(this.workerId, this.clock());
      } catch (error) {
        this.queueError(error, 'claim');
        await this.sleep(this.pollIntervalMs);
        continue;
      }
      if (!job) {
        await this.sleep(this.pollIntervalMs);
        continue;
      }
      try {
        await this.runJob(job);
      } catch (error) {
        this.queueError(error, 'run');
      }
    }
  }

  private async runJob(job: JobRecord): Promise<void> {
    const controller = new AbortController();
    this.active.set(job.id, controller);
    this.emitJob(job);

    let pending: JobProgress | null = null;
    let flushing: Promise<void> | null = null;
    const flushProgress = (): void => {
      if (flushing) return;
      flushing = (async () => {
        while (pending !== null) {
          const progress = pending;
          pending = null;
          try {
            const updated = await this.store.progress(job.id, this.workerId, progress, this.clock());
            if (updated && this.active.has(job.id)) this.emitJob(updated);
          } catch (error) {
            this.queueError(error, 'progress');
          }
        }
        flushing = null;
      })();
    };
    const drainProgress = async (): Promise<void> => {
      while (flushing !== null) await flushing;
    };

    const ctx: JobRunnerContext = {
      workerId: this.workerId,
      signal: controller.signal,
      onProgress: (progress: JobProgress) => {
        if (!this.active.has(job.id)) return;
        pending = progress;
        flushProgress();
      },
      shouldCancel: async () => {
        if (controller.signal.aborted) return true;
        try {
          return await this.store.isCancelRequested(job.id);
        } catch (error) {
          this.queueError(error, 'cancel-check');
          return false;
        }
      },
    };

    try {
      const result = await this.runner(job, ctx);
      await drainProgress();
      const now = this.clock();
      // A cancel request can arrive after the runner resolved but before the job is finalized.
      // Honour it: mark the job canceled and remove the freshly written file.
      let cancelRequested = controller.signal.aborted;
      if (!cancelRequested) {
        try {
          cancelRequested = await this.store.isCancelRequested(job.id);
        } catch (error) {
          this.queueError(error, 'cancel-check');
        }
      }
      if (cancelRequested) {
        await rm(result.outputPath, { force: true }).catch(() => undefined);
        const canceled = await this.store.finalize(
          job.id,
          this.workerId,
          { status: 'canceled', error: null, cancelRequested: true, finishedAt: now },
          now,
        );
        if (canceled) this.emitJob(canceled);
        else this.queueError(new Error(`Job ${job.id} was no longer owned by ${this.workerId} when it was canceled`), 'finalize');
        return;
      }
      const final = await this.store.finalize(
        job.id,
        this.workerId,
        {
          status: 'succeeded',
          outputPath: result.outputPath,
          outputBytes: result.outputBytes,
          error: null,
          finishedAt: now,
        },
        now,
      );
      if (final) {
        this.emitJob(final);
      } else {
        this.queueError(new Error(`Job ${job.id} was no longer owned by ${this.workerId} when it finished`), 'finalize');
      }
    } catch (error) {
      await drainProgress();
      const now = this.clock();
      const message = errorMessage(error).slice(0, 2000) || 'Unknown error';
      let cancelFlag = false;
      try {
        cancelFlag = await this.store.isCancelRequested(job.id);
      } catch (storeError) {
        this.queueError(storeError, 'cancel-check');
      }

      let final: JobRecord | null;
      if (cancelFlag) {
        final = await this.store.finalize(
          job.id,
          this.workerId,
          { status: 'canceled', error: null, cancelRequested: true, finishedAt: now },
          now,
        );
      } else if (this.stopping) {
        final = await this.store.finalize(
          job.id,
          this.workerId,
          {
            status: 'queued',
            workerId: null,
            startedAt: null,
            finishedAt: null,
            nextRunAt: now,
            progress: EMPTY_PROGRESS,
            error: 'Worker stopped; job requeued',
            cancelRequested: false,
          },
          now,
        );
      } else if (job.attempts < job.maxAttempts) {
        const delay = Math.min(this.retryDelayMs * 2 ** (job.attempts - 1), 300_000);
        final = await this.store.finalize(
          job.id,
          this.workerId,
          {
            status: 'queued',
            workerId: null,
            startedAt: null,
            finishedAt: null,
            nextRunAt: now + delay,
            progress: EMPTY_PROGRESS,
            error: message,
            cancelRequested: false,
          },
          now,
        );
      } else {
        final = await this.store.finalize(job.id, this.workerId, { status: 'failed', error: message, finishedAt: now }, now);
      }

      if (final) {
        this.emitJob(final);
        if (final.status === 'queued' && !this.stopping) this.wakeLoops();
      } else {
        this.queueError(new Error(`Job ${job.id} was no longer owned by ${this.workerId} when it failed`), 'finalize');
      }
    } finally {
      this.active.delete(job.id);
    }
  }
}

/** Keep only known option keys with primitive values; reject anything else. */
export function sanitizeJobOptions(input: unknown): JobRenderOptions {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new TypeError('options must be an object');
  const source = input as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!(JOB_OPTION_KEYS as readonly string[]).includes(key)) throw new TypeError(`Unknown job option "${key}"`);
  }
  const out: { width?: number; height?: number; fps?: number; crf?: number; preset?: string } = {};
  for (const key of ['width', 'height', 'fps', 'crf'] as const) {
    const value = source[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new TypeError(`options.${key} must be a finite number`);
    out[key] = value;
  }
  if (source.preset !== undefined && source.preset !== null) {
    if (typeof source.preset !== 'string' || !/^[a-z0-9]{1,16}$/.test(source.preset)) {
      throw new TypeError('options.preset must be a lowercase x264 preset name');
    }
    out.preset = source.preset;
  }
  return out;
}
