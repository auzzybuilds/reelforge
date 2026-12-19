/**
 * Render pipeline: compile the video, drive one or more headless Chromium pages frame by frame
 * through the runtime, pipe PNG frames into ffmpeg and return a finished MP4.
 */

import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { LaunchOptions, Page } from 'playwright-core';
import { BrowserPool, type BrowserLease } from '../browser/pool.js';
import { RUNTIME_SOURCE, STAGE_CSS } from '../browser/runtime.js';
import { compileVideo, type CompiledVideo } from '../compile.js';
import { RenderError, errorMessage } from '../errors.js';
import { FPS_MAX, FPS_MIN, buildTimeline } from '../timeline.js';
import type { Video } from '../types.js';
import { LIMITS } from '../validate.js';
import { FrameEncoder } from './encoder.js';

export interface RenderProgress {
  /** Frame index on the source timeline that is currently being written. */
  readonly frame: number;
  readonly renderedFrames: number;
  readonly totalFrames: number;
  readonly percent: number;
  readonly elapsedMs: number;
  /** Render speed so far, in frames per second. */
  readonly fps: number;
  /** Seconds left at the current speed, or null before the first frame. */
  readonly etaSeconds: number | null;
}

export interface RenderOptions {
  /** Output MP4 path. */
  readonly output: string;
  /** Output width in pixels. Must keep the source aspect ratio. Defaults to the video width. */
  readonly width?: number;
  /** Output height in pixels. Must keep the source aspect ratio. Defaults to the video height. */
  readonly height?: number;
  /** Output frames per second. Defaults to the video fps. */
  readonly fps?: number;
  /** First timeline frame to render (inclusive). Defaults to 0. */
  readonly from?: number;
  /** Last timeline frame to render (inclusive). Defaults to the last frame. */
  readonly to?: number;
  /** H.264 quality, 0-51. Lower is better. Defaults to 18. */
  readonly crf?: number;
  /** x264 speed preset. Defaults to `veryfast`. */
  readonly preset?: string;
  /** Path to ffmpeg. Defaults to `REELFORGE_FFMPEG` or `ffmpeg`. */
  readonly ffmpegPath?: string;
  /** Use an existing pool. The render acquires at most `workers` leases and releases them when done. */
  readonly pool?: BrowserPool;
  /** Number of pages that capture frames in parallel. Defaults to 1. */
  readonly workers?: number;
  /** Extra Playwright launch options for the internally created pool. */
  readonly launch?: LaunchOptions;
  /** Abort the render. The partial file is removed and the promise rejects with code ERR_ABORTED. */
  readonly signal?: AbortSignal;
  /** Directory for relative image paths. Defaults to `process.cwd()`. */
  readonly baseDir?: string;
  /** Allow http(s) image URLs. Defaults to true. */
  readonly allowRemoteImages?: boolean;
  /** Called after each frame is written to ffmpeg, and once at the start. */
  readonly onProgress?: (progress: RenderProgress) => void;
  /** Called with every captured PNG frame, in order. */
  readonly onFrame?: (frame: number, png: Buffer) => void;
}

export interface RenderResult {
  /** Absolute output path. */
  readonly output: string;
  /** Number of frames rendered. */
  readonly frames: number;
  /** Total frames on the (retimed) timeline. */
  readonly timelineFrames: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly durationSeconds: number;
  readonly elapsedMs: number;
  /** Frames per second for this render, including browser start-up. */
  readonly renderFps: number;
  readonly bytes: number;
}

export interface RenderOverrides {
  readonly width?: number;
  readonly height?: number;
  readonly fps?: number;
}

function isCompiledVideo(value: unknown): value is CompiledVideo {
  return (
    typeof value === 'object' &&
    value !== null &&
    'timeline' in value &&
    'meta' in value &&
    Array.isArray((value as CompiledVideo).scenes)
  );
}

/** Apply output size and fps overrides to a compiled video. Throws RenderError for invalid values. */
export function applyRenderOverrides(compiled: CompiledVideo, overrides: RenderOverrides): CompiledVideo {
  const width = overrides.width ?? compiled.meta.width;
  const height = overrides.height ?? compiled.meta.height;
  const fps = overrides.fps ?? compiled.meta.fps;

  for (const [key, value] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (!Number.isInteger(value) || value < LIMITS.minDimension || value > LIMITS.maxDimension || value % 2 !== 0) {
      throw new RenderError('ERR_OPTIONS', `Output ${key} must be an even integer between ${LIMITS.minDimension} and ${LIMITS.maxDimension}`);
    }
  }
  if (!Number.isFinite(fps) || fps < FPS_MIN || fps > FPS_MAX) {
    throw new RenderError('ERR_OPTIONS', `Output fps must be between ${FPS_MIN} and ${FPS_MAX}`);
  }
  const sourceAspect = compiled.meta.width / compiled.meta.height;
  const outputAspect = width / height;
  if (Math.abs(outputAspect - sourceAspect) > 0.01) {
    throw new RenderError(
      'ERR_OPTIONS',
      `Output size ${width}x${height} does not keep the source aspect ratio ${compiled.meta.width}x${compiled.meta.height}. Change the scene size in meta instead.`,
    );
  }
  if (width === compiled.meta.width && height === compiled.meta.height && fps === compiled.meta.fps) {
    return compiled;
  }

  const timeline =
    fps === compiled.timeline.fps
      ? compiled.timeline
      : buildTimeline(
          compiled.scenes.map((s) => ({ id: s.id, duration: s.duration, transition: s.transition })),
          fps,
        );

  return {
    ...compiled,
    meta: { ...compiled.meta, width, height, fps },
    timeline,
  };
}

const STAGE_HTML = `<!doctype html>
<html><head><meta charset="utf-8"><style>${STAGE_CSS}</style></head><body></body></html>`;

async function preparePage(lease: BrowserLease, compiled: CompiledVideo, outW: number, outH: number): Promise<Page> {
  const page = await lease.newPage({ width: outW, height: outH });
  await page.setContent(STAGE_HTML, { waitUntil: 'load' });
  await page.addScriptTag({ content: RUNTIME_SOURCE });
  const info = await page.evaluate(
    ({ video, width, height }) => {
      const rf = (globalThis as unknown as { __reelforge?: { init: (v: unknown, o: unknown) => Promise<unknown> } }).__reelforge;
      if (!rf) throw new Error('Reelforge runtime did not load');
      return rf.init(video, { width, height });
    },
    { video: compiled, width: outW, height: outH },
  );
  const meta = info as { totalFrames?: number; fps?: number };
  if (!meta || meta.totalFrames !== compiled.timeline.totalFrames || meta.fps !== compiled.timeline.fps) {
    throw new RenderError('ERR_RUNTIME', 'Browser runtime reported an unexpected timeline');
  }
  return page;
}

function errorText(error: unknown): string {
  return errorMessage(error);
}

/**
 * Render a video definition (or a compiled video) to an MP4 file.
 * Rejects with RenderError codes ERR_OPTIONS, ERR_ABORTED or ERR_RENDER.
 */
export async function renderVideo(input: Video | CompiledVideo | unknown, options: RenderOptions): Promise<RenderResult> {
  if (typeof options.output !== 'string' || options.output.trim().length === 0) {
    throw new RenderError('ERR_OPTIONS', 'An output path is required');
  }
  const compiledInput = isCompiledVideo(input) ? input : await compileVideo(input, {
    baseDir: options.baseDir,
    allowRemoteImages: options.allowRemoteImages,
  });
  const compiled = applyRenderOverrides(compiledInput, { width: options.width, height: options.height, fps: options.fps });
  const { width: outW, height: outH, fps } = compiled.meta;
  const timelineFrames = compiled.timeline.totalFrames;

  const from = options.from ?? 0;
  const to = options.to ?? timelineFrames - 1;
  if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to >= timelineFrames || to < from) {
    throw new RenderError('ERR_OPTIONS', `Frame range ${options.from}..${options.to} is outside 0..${timelineFrames - 1}`);
  }
  const totalFrames = to - from + 1;
  const requestedWorkers = options.workers ?? 1;
  if (!Number.isInteger(requestedWorkers) || requestedWorkers < 1 || requestedWorkers > 16) {
    throw new RenderError('ERR_OPTIONS', 'workers must be an integer between 1 and 16');
  }
  if (options.crf !== undefined && (!Number.isInteger(options.crf) || options.crf < 0 || options.crf > 51)) {
    throw new RenderError('ERR_OPTIONS', 'crf must be an integer between 0 and 51');
  }
  if (options.preset !== undefined && (typeof options.preset !== 'string' || !/^[a-z0-9]{1,16}$/.test(options.preset))) {
    throw new RenderError('ERR_OPTIONS', 'preset must be a lowercase x264 preset name such as veryfast or medium');
  }
  if (options.signal?.aborted) throw new RenderError('ERR_ABORTED', 'Render cancelled before it started');

  const output = path.resolve(options.output);
  await mkdir(path.dirname(output), { recursive: true });

  const ownedPool = options.pool ? null : new BrowserPool({ size: requestedWorkers, launch: options.launch });
  const pool = options.pool ?? ownedPool!;
  const workers = Math.min(requestedWorkers, pool.size, totalFrames);
  const leases: BrowserLease[] = [];
  const startedAt = Date.now();

  let encoder: FrameEncoder | null = null;
  try {
    for (let i = 0; i < workers; i += 1) leases.push(await pool.acquire());

    const pages: Page[] = [];
    try {
      for (const lease of leases) pages.push(await preparePage(lease, compiled, outW, outH));
    } catch (error) {
      throw new RenderError('ERR_RENDER', `Could not prepare the browser page: ${errorText(error)}`, { cause: error });
    }

    try {
      encoder = new FrameEncoder({
        output,
        width: outW,
        height: outH,
        fps,
        crf: options.crf,
        preset: options.preset,
        ffmpegPath: options.ffmpegPath,
      });
    } catch (error) {
      throw new RenderError('ERR_RENDER', `Could not start ffmpeg: ${errorText(error)}`, { cause: error });
    }

    let nextDispatch = 0;
    let nextWrite = 0;
    let flushing = false;
    let failure: Error | null = null;
    let cancelled = false;
    const buffered = new Map<number, Buffer>();
    const highWater = Math.max(4, workers * 3);
    const wakeups = new Set<() => void>();

    const wake = (): void => {
      const pending = [...wakeups];
      wakeups.clear();
      for (const fn of pending) fn();
    };
    const onAbort = (): void => {
      cancelled = true;
      wake();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    const waitForChange = (ms: number): Promise<void> =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          wakeups.delete(onWake);
          resolve();
        }, ms);
        const onWake = (): void => {
          clearTimeout(timer);
          resolve();
        };
        wakeups.add(onWake);
      });

    const emitProgress = (): void => {
      if (!options.onProgress) return;
      const elapsedMs = Date.now() - startedAt;
      const speed = elapsedMs > 0 ? nextWrite / (elapsedMs / 1000) : 0;
      const remaining = totalFrames - nextWrite;
      options.onProgress({
        frame: from + Math.max(0, nextWrite - 1),
        renderedFrames: nextWrite,
        totalFrames,
        percent: (nextWrite / totalFrames) * 100,
        elapsedMs,
        fps: Math.round(speed * 100) / 100,
        etaSeconds: speed > 0 && remaining > 0 ? Math.round((remaining / speed) * 10) / 10 : remaining === 0 ? 0 : null,
      });
    };

    const flush = async (): Promise<void> => {
      if (flushing) return;
      flushing = true;
      try {
        while (!failure && !cancelled && buffered.has(nextWrite)) {
          const png = buffered.get(nextWrite)!;
          buffered.delete(nextWrite);
          await encoder!.write(png);
          nextWrite += 1;
          emitProgress();
          wake();
        }
      } catch (error) {
        if (!failure) failure = error instanceof Error ? error : new Error(String(error));
        wake();
      } finally {
        flushing = false;
      }
    };

    const runWorker = async (page: Page): Promise<void> => {
      for (;;) {
        if (failure || cancelled) return;
        while (!failure && !cancelled && buffered.size >= highWater) await waitForChange(25);
        if (failure || cancelled) return;
        if (nextDispatch >= totalFrames) return;
        const index = nextDispatch;
        nextDispatch += 1;
        const frame = from + index;
        try {
          await page.evaluate((f) => {
            const rf = (globalThis as unknown as { __reelforge?: { paint: (frame: number) => unknown } }).__reelforge;
            if (!rf) throw new Error('Reelforge runtime did not load');
            rf.paint(f);
          }, frame);
          const png = await page.screenshot({ type: 'png' });
          if (failure || cancelled) return;
          if (options.onFrame) options.onFrame(frame, png);
          buffered.set(index, png);
          await flush();
        } catch (error) {
          if (!failure) failure = error instanceof Error ? error : new Error(String(error));
          wake();
          return;
        }
      }
    };

    emitProgress();
    await Promise.all(pages.map((page) => runWorker(page)));
    options.signal?.removeEventListener('abort', onAbort);

    if (cancelled) {
      await encoder.abort();
      throw new RenderError('ERR_ABORTED', 'Render cancelled');
    }
    if (failure) {
      const message = errorText(failure);
      await encoder.abort();
      throw new RenderError('ERR_RENDER', `Render failed: ${message}`, { cause: failure });
    }
    if (nextWrite !== totalFrames) {
      await encoder.abort();
      throw new RenderError('ERR_RENDER', `Render stopped after ${nextWrite} of ${totalFrames} frames`);
    }
    try {
      await encoder.finish();
    } catch (error) {
      throw new RenderError('ERR_RENDER', `ffmpeg could not finish the video: ${errorText(error)}`, { cause: error });
    }
    const info = await stat(output);
    const elapsedMs = Date.now() - startedAt;
    return {
      output,
      frames: totalFrames,
      timelineFrames,
      width: outW,
      height: outH,
      fps,
      durationSeconds: totalFrames / fps,
      elapsedMs,
      renderFps: Math.round((totalFrames / (elapsedMs / 1000)) * 100) / 100,
      bytes: info.size,
    };
  } catch (error) {
    if (encoder && encoder.stateName !== 'done' && encoder.stateName !== 'aborted') {
      await encoder.abort();
    }
    throw error;
  } finally {
    await Promise.allSettled(leases.map((lease) => lease.release()));
    if (ownedPool) await ownedPool.close();
  }
}

