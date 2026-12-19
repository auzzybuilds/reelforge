/** Benchmarks: frames per second at 1080p and job throughput for short clips. */

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createJobStore } from './jobs/create-store.js';
import { JobQueue } from './jobs/queue.js';
import { createRenderRunner } from './jobs/runner.js';
import { isTerminalStatus, type JobRecord } from './jobs/types.js';
import { renderVideo } from './render/renderer.js';
import type { Video } from './types.js';

export interface BenchmarkResult {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: number;
  readonly workers: number;
  readonly crf: number;
  readonly elapsedMs: number;
  /** Frames per second from the start of the call to the finished MP4 (includes browser start-up). */
  readonly renderFps: number;
  readonly bytes: number;
  readonly output: string;
}

export interface ThroughputResult {
  readonly clips: number;
  readonly framesPerClip: number;
  readonly width: number;
  readonly height: number;
  readonly concurrency: number;
  readonly totalMs: number;
  readonly clipsPerMinute: number;
  readonly failed: number;
}

export interface BenchmarkOptions {
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
  readonly frames?: number;
}

/** A busy 1080p scene used for benchmarks: gradient background, gradient text, shapes and keyframes. */
export function benchmarkVideo(options: BenchmarkOptions = {}): Video {
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const fps = options.fps ?? 30;
  const frames = options.frames ?? 90;
  const duration = frames / fps;
  const cx = width / 2;
  const cy = height / 2;
  const scale = width / 1920;

  const bars = Array.from({ length: 6 }, (_, i) => {
    const startX = 260 + i * 270;
    const up = i % 2 === 0;
    return {
      id: `bar-${i}`,
      type: 'shape' as const,
      shape: 'rect' as const,
      x: [
        { at: 0, value: (startX + (up ? 0 : 120)) * scale, ease: 'easeInOutSine' as const },
        { at: duration, value: (startX + (up ? 120 : 0)) * scale },
      ],
      y: [
        { at: 0, value: (cy + (up ? -120 : 120)) * scale, ease: 'easeInOutCubic' as const },
        { at: duration, value: (cy + (up ? 120 : -120)) * scale },
      ],
      width: 150 * scale,
      height: 260 * scale,
      radius: 28 * scale,
      fill: {
        type: 'linear' as const,
        angle: 160,
        stops: [
          { color: i % 2 === 0 ? '#5b8cff' : '#ff5f8f', at: 0 },
          { color: i % 2 === 0 ? '#8b5cf6' : '#ffb86b', at: 1 },
        ],
      },
      opacity: 0.32,
      rotate: [
        { at: 0, value: up ? -12 : 12, ease: 'easeInOutSine' as const },
        { at: duration, value: up ? 12 : -12 },
      ],
      z: 1,
    };
  });

  return {
    meta: { name: 'benchmark', width, height, fps },
    background: '#05070f',
    scenes: [
      {
        id: 'bench',
        duration,
        background: {
          type: 'linear',
          angle: 140,
          stops: [
            { color: '#0b1230', at: 0 },
            { color: '#1e3277', at: 0.55 },
            { color: '#0a0f24', at: 1 },
          ],
        },
        layers: [
          {
            id: 'halo',
            type: 'shape',
            shape: 'ring',
            x: cx,
            y: cy * 0.9,
            width: 780 * scale,
            height: 780 * scale,
            ringWidth: 4 * scale,
            fill: 'rgba(160, 190, 255, 0.45)',
            scale: [
              { at: 0, value: 0.9, ease: 'easeInOutSine' },
              { at: duration, value: 1.08 },
            ],
            z: 0,
          },
          ...bars,
          {
            id: 'title',
            type: 'text',
            text: 'REELFORGE',
            x: cx,
            y: cy - 20 * scale,
            fontSize: 190 * scale,
            fontWeight: 800,
            letterSpacing: 16 * scale,
            paint: {
              type: 'linear',
              angle: 180,
              stops: [
                { color: '#ffffff', at: 0 },
                { color: '#9dbdff', at: 1 },
              ],
            },
            shadow: { color: 'rgba(0, 0, 0, 0.55)', blur: 40 * scale, y: 12 * scale },
            enter: { type: 'zoomIn', duration: Math.min(0.6, duration / 3), ease: 'easeOutCubic' },
            z: 3,
          },
          {
            id: 'subtitle',
            type: 'text',
            text: 'Benchmark scene · 1080p · text, shapes and keyframes',
            x: cx,
            y: cy + 150 * scale,
            fontSize: 44 * scale,
            fontWeight: 500,
            letterSpacing: 3 * scale,
            color: '#c3d2f5',
            enter: { type: 'slideUp', duration: Math.min(0.6, duration / 3), ease: 'easeOutCubic', distance: 40 * scale },
            z: 3,
          },
        ],
      },
    ],
  };
}

/** Render `frames` frames of a busy 1080p scene and report the effective frames per second. */
export async function benchmarkRender(
  options: BenchmarkOptions & { workers?: number; crf?: number; ffmpegPath?: string; output?: string } = {},
): Promise<BenchmarkResult> {
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const fps = options.fps ?? 30;
  const frames = options.frames ?? 90;
  const workers = options.workers ?? 1;
  const crf = options.crf ?? 20;
  const ownDir = options.output ? null : await mkdtemp(path.join(os.tmpdir(), 'reelforge-bench-'));
  const output = options.output ?? path.join(ownDir!, `bench-w${workers}.mp4`);
  try {
    const video = benchmarkVideo({ width, height, fps, frames });
    const result = await renderVideo(video, { output, workers, crf, ffmpegPath: options.ffmpegPath });
    return {
      width,
      height,
      fps,
      frames,
      workers,
      crf,
      elapsedMs: result.elapsedMs,
      renderFps: result.renderFps,
      bytes: result.bytes,
      output,
    };
  } finally {
    if (ownDir) await rm(ownDir, { recursive: true, force: true });
  }
}

export interface ThroughputOptions extends BenchmarkOptions {
  readonly clips?: number;
  readonly framesPerClip?: number;
  readonly concurrency?: number;
  readonly workersPerJob?: number;
  readonly ffmpegPath?: string;
}

/** Run `clips` short render jobs through a real queue + SQLite store and report clips per minute. */
export async function benchmarkThroughput(options: ThroughputOptions = {}): Promise<ThroughputResult> {
  const clips = options.clips ?? 4;
  const framesPerClip = options.framesPerClip ?? 45;
  const width = options.width ?? 1920;
  const height = options.height ?? 1080;
  const fps = options.fps ?? 30;
  const concurrency = options.concurrency ?? 2;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'reelforge-bench-jobs-'));
  const store = await createJobStore({ defaultSqlitePath: path.join(tempDir, 'jobs.db') });
  let queue: JobQueue | null = null;
  try {
    const runner = createRenderRunner({
      outputDir: path.join(tempDir, 'out'),
      workersPerJob: options.workersPerJob ?? 1,
      ffmpegPath: options.ffmpegPath,
      crf: 26,
      preset: 'ultrafast',
    });
    queue = new JobQueue({ store, runner, concurrency, pollIntervalMs: 20, maxAttempts: 1, staleJobMs: 0 });
    const done = new Map<string, JobRecord>();
    let resolveAll: (() => void) | null = null;
    queue.on('job', (job) => {
      if (!isTerminalStatus(job.status)) return;
      done.set(job.id, job);
      if (done.size === clips && resolveAll) resolveAll();
    });
    await queue.start();

    const startedAt = Date.now();
    const all = new Promise<void>((resolve) => {
      resolveAll = resolve;
    });
    for (let i = 0; i < clips; i += 1) {
      await queue.submit({
        title: `bench-clip-${i + 1}`,
        spec: benchmarkVideo({ width, height, fps, frames: framesPerClip }),
        options: { crf: 26, preset: 'ultrafast' },
      });
    }
    if (done.size < clips) await all;
    const totalMs = Date.now() - startedAt;
    const failed = [...done.values()].filter((j) => j.status !== 'succeeded').length;
    return {
      clips,
      framesPerClip,
      width,
      height,
      concurrency,
      totalMs,
      clipsPerMinute: Math.round((clips / (totalMs / 60_000)) * 100) / 100,
      failed,
    };
  } finally {
    if (queue) await queue.stop();
    await store.close();
    await rm(tempDir, { recursive: true, force: true });
  }
}
