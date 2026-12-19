/** Environment checks behind `reelforge doctor`. */

import { execFile } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { LaunchOptions } from 'playwright-core';
import { BrowserPool } from './browser/pool.js';
import { defaultFfmpegPath, defaultFfprobePath, PNG_SIGNATURE, readPngSize } from './render/encoder.js';
import { errorMessage } from './errors.js';

const execFileAsync = promisify(execFile);

export interface DoctorCheck {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

export interface DoctorReport {
  readonly ok: boolean;
  readonly checks: readonly DoctorCheck[];
  readonly environment: {
    readonly node: string;
    readonly platform: string;
    readonly arch: string;
    readonly cpus: number;
    readonly memoryGb: number;
  };
}

export interface DoctorOptions {
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  /** Directory to test for writability. Defaults to `.reelforge/out`. */
  readonly outputDir?: string;
  readonly launch?: LaunchOptions;
  readonly skipBrowser?: boolean;
}

const MIN_NODE: readonly [number, number, number] = [22, 13, 0];

function parseNodeVersion(version: string): [number, number, number] {
  const [major = 0, minor = 0, patch = 0] = version.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  return [major, minor, patch];
}

function nodeAtLeast(version: [number, number, number], min: readonly [number, number, number]): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (version[i]! !== min[i]!) return version[i]! > min[i]!;
  }
  return true;
}

async function run(bin: string, args: string[]): Promise<string> {
  const result = await execFileAsync(bin, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true });
  return `${result.stdout}${result.stderr}`;
}

/** Run all environment checks. Never throws: failures are reported as checks with `ok: false`. */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const checks: DoctorCheck[] = [];
  const ffmpeg = options.ffmpegPath ?? defaultFfmpegPath();
  const ffprobe = options.ffprobePath ?? defaultFfprobePath();
  const outputDir = path.resolve(options.outputDir ?? '.reelforge/out');

  const nodeVersion = parseNodeVersion(process.versions.node);
  checks.push({
    name: 'node',
    ok: nodeAtLeast(nodeVersion, MIN_NODE),
    detail: `Node ${process.versions.node} (need ${MIN_NODE.join('.')} or newer for the built-in SQLite store)`,
  });

  try {
    const versionText = (await run(ffmpeg, ['-hide_banner', '-version'])).split('\n')[0] ?? '';
    let hasX264 = false;
    try {
      hasX264 = /libx264/.test(await run(ffmpeg, ['-hide_banner', '-encoders']));
    } catch {
      hasX264 = false;
    }
    checks.push({
      name: 'ffmpeg',
      ok: versionText.length > 0 && hasX264,
      detail: hasX264 ? versionText.trim() : `${versionText.trim() || ffmpeg} (missing the libx264 encoder)`,
    });
  } catch (error) {
    checks.push({
      name: 'ffmpeg',
      ok: false,
      detail: `ffmpeg not usable (${ffmpeg}): ${errorMessage(error)}. Install ffmpeg or set REELFORGE_FFMPEG.`,
    });
  }

  try {
    const first = (await run(ffprobe, ['-hide_banner', '-version'])).split('\n')[0] ?? '';
    checks.push({ name: 'ffprobe', ok: first.toLowerCase().includes('ffprobe'), detail: first.trim() || 'no output' });
  } catch (error) {
    checks.push({
      name: 'ffprobe',
      ok: false,
      detail: `ffprobe not usable (${ffprobe}): ${errorMessage(error)}. Install ffmpeg or set REELFORGE_FFPROBE.`,
    });
  }

  if (options.skipBrowser) {
    checks.push({ name: 'chromium', ok: true, detail: 'skipped' });
  } else {
    const pool = new BrowserPool({ size: 1, launch: options.launch, launchTimeoutMs: 30_000 });
    try {
      const lease = await pool.acquire();
      try {
        const page = await lease.newPage({ width: 320, height: 180 });
        await page.setContent('<!doctype html><html><body style="margin:0;background:#123456"></body></html>');
        const shot = await page.screenshot({ type: 'png' });
        const size = readPngSize(shot);
        const ua = await page.evaluate(() => navigator.userAgent);
        const chrome = /Chrome\/([\d.]+)/.exec(ua)?.[1] ?? 'unknown version';
        const ok = shot.subarray(0, 8).equals(PNG_SIGNATURE) && size?.width === 320 && size.height === 180;
        checks.push({
          name: 'chromium',
          ok,
          detail: ok ? `headless Chromium ${chrome} rendered a 320x180 test frame (${shot.length} bytes)` : 'Chromium returned an unexpected screenshot',
        });
      } finally {
        await lease.release();
      }
    } catch (error) {
      checks.push({
        name: 'chromium',
        ok: false,
        detail: `Chromium could not be launched: ${errorMessage(error)}. Run "npx playwright-core install chromium" (and install its system libraries).`,
      });
    } finally {
      await pool.close();
    }
  }

  try {
    await mkdir(outputDir, { recursive: true });
    const probe = path.join(outputDir, `.reelforge-doctor-${process.pid}.tmp`);
    await writeFile(probe, 'ok');
    await rm(probe, { force: true });
    checks.push({ name: 'output-dir', ok: true, detail: `${outputDir} is writable` });
  } catch (error) {
    checks.push({ name: 'output-dir', ok: false, detail: `${outputDir} is not writable: ${errorMessage(error)}` });
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
    environment: {
      node: process.versions.node,
      platform: process.platform,
      arch: process.arch,
      cpus: os.cpus().length,
      memoryGb: Math.round((os.totalmem() / 1024 ** 3) * 10) / 10,
    },
  };
}
