/**
 * Default job runner: turns a job into a rendered MP4 using `renderVideo`.
 *
 * A job renders exactly one of: a built-in template, an inline video definition, or a scene
 * file inside the configured scenes directory (only when scene files are enabled).
 */

import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { BrowserPool } from '../browser/pool.js';
import { RenderError, errorMessage } from '../errors.js';
import { renderVideo } from '../render/renderer.js';
import { getTemplate } from '../templates/index.js';
import type { Video } from '../types.js';
import type { JobRunner, JobRecord } from './types.js';

const SCENE_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs']);

export interface SceneSource {
  readonly video: unknown;
  /** Directory used to resolve relative image paths. */
  readonly baseDir: string;
}

export interface RenderRunnerOptions {
  /** Directory for finished MP4 files. One file per job: `<jobId>.mp4`. */
  readonly outputDir: string;
  /** Shared browser pool. When omitted, each render launches and closes its own browser. */
  readonly pool?: BrowserPool;
  /** Pages per render. Defaults to 1. */
  readonly workersPerJob?: number;
  readonly ffmpegPath?: string;
  readonly crf?: number;
  readonly preset?: string;
  /** Directory that scene file jobs are resolved against. Defaults to `process.cwd()`. */
  readonly scenesDir?: string;
  /** Allow jobs to render scene files. Defaults to false. */
  readonly allowSceneFiles?: boolean;
  /** Override scene file loading (used by tests). */
  readonly loadSceneFile?: (file: string) => Promise<unknown>;
  /** Override template lookup (used by tests). */
  readonly resolveTemplate?: (name: string) => Video | undefined;
  /** How often a running render checks the store for a cancel request, in milliseconds. Defaults to 250. */
  readonly cancelPollMs?: number;
}

/** Resolve and check a scene file path. It must be a .ts/.js/.mjs file inside `scenesDir`. */
export async function resolveSceneFile(scenesDir: string, scenePath: string): Promise<string> {
  if (scenePath.includes('\0')) throw new RenderError('ERR_SCENE', 'Scene path contains a NUL byte');
  let root: string;
  try {
    root = await realpath(scenesDir);
  } catch (error) {
    throw new RenderError('ERR_SCENE', `Scenes directory is not accessible: ${errorMessage(error)}`, { cause: error });
  }
  const candidate = path.resolve(root, scenePath);
  let real: string;
  try {
    real = await realpath(candidate);
  } catch (error) {
    throw new RenderError('ERR_SCENE', `Scene file not found: ${scenePath}`, { cause: error });
  }
  const rel = path.relative(root, real);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new RenderError('ERR_SCENE', `Scene file must be inside the scenes directory: ${scenePath}`);
  }
  const ext = path.extname(real).toLowerCase();
  if (!SCENE_EXTENSIONS.has(ext)) {
    throw new RenderError('ERR_SCENE', `Scene files must end in .ts, .mts, .js or .mjs (got "${ext || 'no extension'}")`);
  }
  return real;
}

async function defaultLoadSceneFile(file: string): Promise<unknown> {
  const url = `${pathToFileURL(file).href}?v=${Date.now()}`;
  const mod = (await import(url)) as { default?: unknown; video?: unknown };
  return mod.default ?? mod.video ?? mod;
}

/** Load the video definition for a job, with the directory used for relative image paths. */
export async function loadJobScene(job: JobRecord, options: RenderRunnerOptions): Promise<SceneSource> {
  if (job.template !== null) {
    const resolver = options.resolveTemplate ?? getTemplate;
    const video = resolver(job.template);
    if (!video) throw new RenderError('ERR_SCENE', `Unknown template "${job.template}"`);
    return { video, baseDir: process.cwd() };
  }
  if (job.spec !== null) {
    return { video: job.spec, baseDir: process.cwd() };
  }
  if (job.scenePath !== null) {
    if (!options.allowSceneFiles) {
      throw new RenderError('ERR_SCENE', 'Scene file jobs are disabled on this worker. Start it with --allow-scene-files to enable them.');
    }
    const file = await resolveSceneFile(options.scenesDir ?? process.cwd(), job.scenePath);
    const loader = options.loadSceneFile ?? defaultLoadSceneFile;
    let video: unknown;
    try {
      video = await loader(file);
    } catch (error) {
      throw new RenderError('ERR_SCENE', `Could not load scene file ${job.scenePath}: ${errorMessage(error)}`, { cause: error });
    }
    return { video, baseDir: path.dirname(file) };
  }
  throw new RenderError('ERR_SCENE', 'Job has no template, scene file or spec');
}

/** File name for a job's output video. Job ids are sanitised so they can never escape `outputDir`. */
export function jobOutputPath(outputDir: string, jobId: string): string {
  const safe = jobId.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  if (safe.length === 0) throw new RenderError('ERR_SCENE', 'Job id is empty after sanitising');
  return path.join(path.resolve(outputDir), `${safe}.mp4`);
}

export function createRenderRunner(options: RenderRunnerOptions): JobRunner {
  return async (job, ctx) => {
    const { video, baseDir } = await loadJobScene(job, options);
    const outputPath = jobOutputPath(options.outputDir, job.id);
    const { width, height, fps, crf, preset } = job.options;
    if ((width === undefined) !== (height === undefined)) {
      throw new RenderError('ERR_OPTIONS', 'Set both width and height in job options, or neither');
    }
    // Cancellation is persisted in the shared store, so a worker process must poll for it:
    // the in-process abort signal never fires when the cancel request comes from another process.
    const cancelPoll = new AbortController();
    let pollTimer: NodeJS.Timeout | null = null;
    let polling = false;
    const stopPolling = (): void => {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    };
    if (ctx.signal.aborted) cancelPoll.abort();
    pollTimer = setInterval(() => {
      if (polling || cancelPoll.signal.aborted) return;
      polling = true;
      ctx
        .shouldCancel()
        .then((cancel) => {
          if (cancel) cancelPoll.abort();
        })
        .catch(() => undefined)
        .finally(() => {
          polling = false;
        });
    }, options.cancelPollMs ?? 250);
    pollTimer.unref?.();
    const signal = AbortSignal.any([ctx.signal, cancelPoll.signal]);

    let result;
    try {
      result = await renderVideo(video, {
        output: outputPath,
        width,
        height,
        fps,
        crf: crf ?? options.crf,
        preset: preset ?? options.preset,
        pool: options.pool,
        workers: options.workersPerJob,
        ffmpegPath: options.ffmpegPath,
        signal,
        baseDir,
        onProgress: (p) => {
          ctx.onProgress({
            frame: p.frame,
            totalFrames: p.totalFrames,
            renderedFrames: p.renderedFrames,
            percent: p.percent,
            fps: p.fps,
            etaSeconds: p.etaSeconds,
            elapsedMs: p.elapsedMs,
          });
        },
      });
    } finally {
      stopPolling();
    }
    return { outputPath: result.output, outputBytes: result.bytes };
  };
}
