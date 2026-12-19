/**
 * Render the demo media referenced by README.md:
 *
 *   docs/demo/launch.mp4        launch template, 1920x1080, 30 fps (generated, git-ignored)
 *   docs/demo/social.mp4        social template, 1080x1920, 30 fps (generated, git-ignored)
 *   docs/assets/launch.gif      animated preview of the launch video (generated, git-ignored)
 *   docs/assets/social.gif      animated preview of the social clip (generated, git-ignored)
 *   docs/assets/launch-*.jpg    committed stills used by README.md
 *   docs/assets/social-*.jpg    committed stills used by README.md
 *   docs/assets/studio.jpg      the studio page with finished jobs (committed, used by README.md)
 *
 * Run with `npm run demo` after `npm run build` (the studio page is copied into dist).
 */

import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { BrowserPool } from '../src/browser/pool.js';
import { createJobStore } from '../src/jobs/create-store.js';
import { JobQueue } from '../src/jobs/queue.js';
import { createRenderRunner } from '../src/jobs/runner.js';
import { isTerminalStatus } from '../src/jobs/types.js';
import { defaultFfmpegPath } from '../src/render/encoder.js';
import { probeVideo } from '../src/render/probe.js';
import { renderVideo } from '../src/render/renderer.js';
import { createApp } from '../src/server/app.js';
import { launchTemplate } from '../src/templates/launch.js';
import { socialTemplate } from '../src/templates/social.js';
import type { Video } from '../src/types.js';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const DEMO_DIR = path.join(ROOT, 'docs', 'demo');
const ASSET_DIR = path.join(ROOT, 'docs', 'assets');

function fmtBytes(n: number): string {
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

async function ffmpeg(args: string[]): Promise<void> {
  await execFileAsync(defaultFfmpegPath(), ['-hide_banner', '-loglevel', 'error', '-y', ...args], { timeout: 120_000, maxBuffer: 8 * 1024 * 1024 });
}

/** A compact 640x360 clip used only to populate the studio screenshot. */
function studioClip(title: string, subtitle: string, accent: string): Video {
  const duration = 2.4;
  return {
    meta: { name: 'studio-demo', width: 640, height: 360, fps: 30 },
    background: '#070b16',
    scenes: [
      {
        id: 'card',
        duration,
        background: { type: 'linear', angle: 140, stops: [{ color: '#12204a', at: 0 }, { color: '#070b16', at: 1 }] },
        layers: [
          {
            type: 'shape',
            shape: 'line',
            x: [{ at: 0, value: 110, ease: 'easeOutCubic' }, { at: 0.7, value: 320 }],
            y: 96,
            width: 420,
            height: 6,
            fill: accent,
          },
          { type: 'text', text: title, x: 320, y: 168, fontSize: 52, fontWeight: 800, color: '#ffffff', letterSpacing: -1, enter: { type: 'slideUp', duration: 0.45, ease: 'easeOutCubic', distance: 26 } },
          { type: 'text', text: subtitle, x: 320, y: 232, fontSize: 22, fontWeight: 500, color: '#a9b8d8', enter: { type: 'fade', duration: 0.5, delay: 0.2 } },
        ],
      },
    ],
  };
}

async function renderTemplate(name: string, video: Video, workers: number): Promise<void> {
  const output = path.join(DEMO_DIR, `${name}.mp4`);
  const result = await renderVideo(video, { output, workers });
  const probe = await probeVideo(output);
  console.log(
    `  ${name}.mp4  ${probe.width}x${probe.height} · ${probe.fps} fps · ${probe.frames} frames · ${probe.durationSeconds.toFixed(2)} s · ${probe.codec}/${probe.pixelFormat} · ${fmtBytes(result.bytes)}`,
  );
}

async function makeGif(mp4: string, gif: string, fps: number, width: number): Promise<void> {
  const filter = `fps=${fps},scale=${width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=128:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`;
  await ffmpeg(['-i', mp4, '-vf', filter, '-loop', '0', gif]);
  console.log(`  ${path.basename(gif)}  ${fmtBytes((await stat(gif)).size)}`);
}

async function makeStill(mp4: string, jpg: string, atSeconds: number, width: number): Promise<void> {
  await ffmpeg(['-ss', String(atSeconds), '-i', mp4, '-frames:v', '1', '-vf', `scale=${width}:-1:flags=lanczos`, '-q:v', '4', jpg]);
  console.log(`  ${path.basename(jpg)}  ${fmtBytes((await stat(jpg)).size)}`);
}

async function studioScreenshot(): Promise<void> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'reelforge-studio-'));
  const dbPath = path.join(tmp, 'studio.db');
  const store = await createJobStore({ sqlitePath: dbPath });
  const queue = new JobQueue({
    store,
    runner: createRenderRunner({ outputDir: DEMO_DIR, crf: 24, preset: 'veryfast' }),
    concurrency: 1,
    pollIntervalMs: 30,
    maxAttempts: 1,
  });
  let app: ReturnType<typeof createApp> | null = null;
  const ids: string[] = [];
  try {
    await queue.start();
    app = createApp({ store, queue, outputDir: DEMO_DIR, longPollMs: 3000 });
    const { url } = await app.listen(0, '127.0.0.1');
    const base = `${url}/`;

    const post = async (body: unknown): Promise<string> => {
      const response = await fetch(`${base}api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const json = (await response.json()) as { job: { id: string } };
      if (response.status !== 201) throw new Error(`Could not create studio job: ${JSON.stringify(json)}`);
      return json.job.id;
    };
    ids.push(
      await post({ title: 'Hello from code', spec: studioClip('Hello from code', 'One typed scene, one MP4', '#5b8cff'), options: { crf: 24, preset: 'veryfast' } }),
      await post({ title: 'Feature cards', spec: studioClip('Feature cards', 'Rendered in the background', '#ff7a59'), options: { crf: 24, preset: 'veryfast' } }),
    );
    const deadline = Date.now() + 120_000;
    for (;;) {
      const jobs = await store.list(50);
      const finished = ids.every((id) => {
        const job = jobs.find((j) => j.id === id);
        return job !== undefined && isTerminalStatus(job.status) && job.status === 'succeeded';
      });
      if (finished) break;
      if (Date.now() > deadline) throw new Error('Studio demo jobs did not finish in time');
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    const pool = new BrowserPool({ size: 1 });
    try {
      const lease = await pool.acquire();
      try {
        const page = await lease.newPage({ width: 1280, height: 900 });
        await page.goto(base, { waitUntil: 'networkidle' });
        await page.waitForSelector('.job video.job-video:not([hidden])', { timeout: 20_000 });
        await page.waitForFunction(() => document.querySelectorAll('.job').length >= 2);
        // Try to show a real frame inside the video previews; harmless if the codec is unavailable.
        await page.evaluate(async () => {
          const videos = Array.from(document.querySelectorAll('video.job-video')) as HTMLVideoElement[];
          for (const video of videos) {
            video.muted = true;
            try {
              await video.play();
              await new Promise((resolve) => setTimeout(resolve, 900));
              video.pause();
              video.currentTime = 1.2;
            } catch {
              // Keep the default preview look.
            }
          }
        });
        await page.waitForTimeout(600);
        const studioShot = path.join(ASSET_DIR, 'studio.jpg');
        await page.screenshot({ path: studioShot, type: 'jpeg', quality: 82 });
        console.log(`  studio.jpg  ${fmtBytes((await stat(studioShot)).size)}`);
      } finally {
        await lease.release();
      }
    } finally {
      await pool.close();
    }
  } finally {
    if (app) await app.close().catch(() => undefined);
    await queue.stop().catch(() => undefined);
    await store.close().catch(() => undefined);
    // The clips only existed to fill the studio screenshot; the screenshot keeps the result.
    for (const id of ids) await rm(path.join(DEMO_DIR, `${id}.mp4`), { force: true }).catch(() => undefined);
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function main(): Promise<void> {
  await mkdir(DEMO_DIR, { recursive: true });
  await mkdir(ASSET_DIR, { recursive: true });

  console.log('Rendering demo videos');
  await renderTemplate('launch', launchTemplate, 2);
  await renderTemplate('social', socialTemplate, 2);

  console.log('Making previews and stills');
  await makeGif(path.join(DEMO_DIR, 'launch.mp4'), path.join(ASSET_DIR, 'launch.gif'), 12, 640);
  await makeGif(path.join(DEMO_DIR, 'social.mp4'), path.join(ASSET_DIR, 'social.gif'), 12, 360);
  await makeStill(path.join(DEMO_DIR, 'launch.mp4'), path.join(ASSET_DIR, 'launch-1-title.jpg'), 1.7, 960);
  await makeStill(path.join(DEMO_DIR, 'launch.mp4'), path.join(ASSET_DIR, 'launch-2-features.jpg'), 4.9, 960);
  await makeStill(path.join(DEMO_DIR, 'launch.mp4'), path.join(ASSET_DIR, 'launch-3-outro.jpg'), 8.8, 960);
  await makeStill(path.join(DEMO_DIR, 'social.mp4'), path.join(ASSET_DIR, 'social-1-hook.jpg'), 1.1, 480);
  await makeStill(path.join(DEMO_DIR, 'social.mp4'), path.join(ASSET_DIR, 'social-2-points.jpg'), 3.4, 480);
  await makeStill(path.join(DEMO_DIR, 'social.mp4'), path.join(ASSET_DIR, 'social-3-cta.jpg'), 6.0, 480);

  console.log('Capturing the studio page');
  await studioScreenshot();
  console.log('Done.');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
