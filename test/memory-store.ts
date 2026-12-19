/** In-memory JobStore with the same semantics as the SQLite store. Used by queue and API unit tests. */

import { StoreError } from '../src/errors.js';
import type { JobFinalizePatch, JobStore } from '../src/jobs/store.js';
import { isTerminalStatus, type CancelResult, type JobProgress, type JobRecord } from '../src/jobs/types.js';

export class MemoryJobStore implements JobStore {
  readonly jobs = new Map<string, JobRecord>();
  claimCalls = 0;
  closed = false;

  async init(): Promise<void> {
    // Nothing to set up.
  }

  async create(job: JobRecord): Promise<void> {
    if (this.jobs.has(job.id)) throw new StoreError(`Job ${job.id} already exists`);
    this.jobs.set(job.id, { ...job });
  }

  async get(id: string): Promise<JobRecord | null> {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }

  async list(limit: number): Promise<JobRecord[]> {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, Math.max(0, limit))
      .map((job) => ({ ...job }));
  }

  async claimNext(workerId: string, now: number): Promise<JobRecord | null> {
    this.claimCalls += 1;
    const eligible = [...this.jobs.values()]
      .filter((job) => job.status === 'queued' && job.nextRunAt <= now)
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const job = eligible[0];
    if (!job) return null;
    const updated: JobRecord = {
      ...job,
      status: 'running',
      workerId,
      attempts: job.attempts + 1,
      startedAt: now,
      updatedAt: now,
      cancelRequested: false,
    };
    this.jobs.set(job.id, updated);
    return { ...updated };
  }

  private patch(job: JobRecord, patch: JobFinalizePatch, now: number): JobRecord {
    return {
      ...job,
      status: patch.status,
      progress: patch.progress ?? job.progress,
      outputPath: patch.outputPath !== undefined ? patch.outputPath : job.outputPath,
      outputBytes: patch.outputBytes !== undefined ? patch.outputBytes : job.outputBytes,
      error: patch.error !== undefined ? patch.error : job.error,
      workerId: patch.workerId !== undefined ? patch.workerId : job.workerId,
      cancelRequested: patch.cancelRequested !== undefined ? patch.cancelRequested : job.cancelRequested,
      nextRunAt: patch.nextRunAt !== undefined ? patch.nextRunAt : job.nextRunAt,
      startedAt: patch.startedAt !== undefined ? patch.startedAt : job.startedAt,
      finishedAt: patch.finishedAt !== undefined ? patch.finishedAt : job.finishedAt,
      updatedAt: now,
    };
  }

  async progress(id: string, workerId: string, progress: JobProgress, now: number): Promise<JobRecord | null> {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running' || job.workerId !== workerId) return null;
    const updated = { ...job, progress, updatedAt: now };
    this.jobs.set(id, updated);
    return { ...updated };
  }

  async finalize(id: string, workerId: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null> {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running' || job.workerId !== workerId) return null;
    const updated = this.patch(job, patch, now);
    this.jobs.set(id, updated);
    return { ...updated };
  }

  async update(id: string, patch: JobFinalizePatch, now: number): Promise<JobRecord | null> {
    const job = this.jobs.get(id);
    if (!job) return null;
    const updated = this.patch(job, patch, now);
    this.jobs.set(id, updated);
    return { ...updated };
  }

  async isCancelRequested(id: string): Promise<boolean> {
    return this.jobs.get(id)?.cancelRequested === true;
  }

  async requestCancel(id: string, now: number): Promise<CancelResult> {
    const job = this.jobs.get(id);
    if (!job) return { outcome: 'not_found', job: null };
    if (isTerminalStatus(job.status)) return { outcome: 'finished', job: { ...job } };
    if (job.status === 'queued') {
      const updated: JobRecord = { ...job, status: 'canceled', cancelRequested: true, updatedAt: now, finishedAt: now };
      this.jobs.set(id, updated);
      return { outcome: 'canceled', job: { ...updated } };
    }
    const updated: JobRecord = { ...job, cancelRequested: true, updatedAt: now };
    this.jobs.set(id, updated);
    return { outcome: 'requested', job: { ...updated } };
  }

  async requeueStale(staleBefore: number, now: number, reason: string): Promise<number> {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'running' && job.updatedAt < staleBefore) {
        this.jobs.set(job.id, {
          ...job,
          status: 'queued',
          workerId: null,
          startedAt: null,
          nextRunAt: now,
          updatedAt: now,
          error: reason,
        });
        count += 1;
      }
    }
    return count;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}
