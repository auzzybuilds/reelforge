/** Shared helpers for the test suite. */

import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { Video } from '../src/types.js';

export interface TempDir {
  readonly dir: string;
  cleanup(): Promise<void>;
}

export async function makeTempDir(prefix = 'reelforge-test-'): Promise<TempDir> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: async () => {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const intervalMs = options.intervalMs ?? 20;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for ${options.label ?? 'condition'}`);
    await delay(intervalMs);
  }
}

/** A tiny but complete video: 320x180 at 30 fps, two scenes with a fade transition. 36 frames (1.2s). */
export function tinyVideo(overrides: Partial<Video['meta']> = {}): Video {
  return {
    meta: { name: 'tiny', width: 320, height: 180, fps: 30, ...overrides },
    background: '#101828',
    transition: { type: 'fade', duration: 0.2, ease: 'easeInOutCubic' },
    scenes: [
      {
        id: 'one',
        duration: 0.8,
        background: {
          type: 'linear',
          angle: 160,
          stops: [
            { color: '#1d2b64', at: 0 },
            { color: '#0b1020', at: 1 },
          ],
        },
        layers: [
          {
            type: 'shape',
            shape: 'rect',
            x: [
              { at: 0, value: 60, ease: 'easeOutCubic' },
              { at: 0.8, value: 260 },
            ],
            y: 90,
            width: 80,
            height: 80,
            radius: 16,
            fill: '#5b8cff',
          },
          {
            type: 'text',
            text: 'ONE',
            x: 160,
            y: 90,
            fontSize: 40,
            fontWeight: 800,
            color: '#ffffff',
            enter: { type: 'zoomIn', duration: 0.25, ease: 'easeOutCubic' },
          },
        ],
      },
      {
        id: 'two',
        duration: 0.6,
        transition: { type: 'fade', duration: 0.2, ease: 'easeInOutCubic' },
        background: '#7a1f4a',
        layers: [
          {
            type: 'shape',
            shape: 'circle',
            x: 160,
            y: 90,
            width: 90,
            height: 90,
            fill: '#ffd166',
            enter: { type: 'slideUp', duration: 0.2, ease: 'easeOutCubic', distance: 20 },
          },
          {
            type: 'text',
            text: 'TWO',
            x: 160,
            y: 90,
            fontSize: 40,
            fontWeight: 800,
            color: '#101828',
            rotate: [
              { at: 0, value: -6, ease: 'easeInOutSine' },
              { at: 0.6, value: 6 },
            ],
          },
        ],
      },
    ],
  };
}

/** A very short single-scene video: 320x180 at 30 fps, one animated shape and one text layer. */
export function shortVideo(frames = 6, meta: Partial<Video['meta']> = {}): Video {
  const fps = 30;
  const duration = frames / fps;
  return {
    meta: { name: 'short', width: 320, height: 180, fps, ...meta },
    background: '#0b1020',
    scenes: [
      {
        id: 'only',
        duration,
        background: '#12204a',
        layers: [
          {
            type: 'shape',
            shape: 'rect',
            x: [
              { at: 0, value: 60, ease: 'easeOutCubic' },
              { at: duration, value: 260 },
            ],
            y: 90,
            width: 70,
            height: 70,
            radius: 14,
            fill: '#5b8cff',
          },
          { type: 'text', text: 'RF', x: 160, y: 90, fontSize: 44, fontWeight: 800, color: '#ffffff' },
        ],
      },
    ],
  };
}

/** Reserve a free TCP port on 127.0.0.1. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = address && typeof address === 'object' ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

export function hasFfmpeg(): boolean {
  try {
    const result = spawnSync(process.env.REELFORGE_FFMPEG ?? 'ffmpeg', ['-hide_banner', '-version'], { timeout: 10_000 });
    return result.status === 0;
  } catch {
    return false;
  }
}

export const FFMPEG_AVAILABLE = hasFfmpeg();

/** Standard CLI entry used by tests. */
export const CLI_ENTRY = path.resolve(import.meta.dirname, '..', 'src', 'cli', 'index.ts');
export const DIST_CLI_ENTRY = path.resolve(import.meta.dirname, '..', 'dist', 'cli', 'index.js');
