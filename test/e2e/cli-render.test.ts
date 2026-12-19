import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { probeVideo } from '../../src/render/probe.js';
import { CLI_ENTRY, makeTempDir, waitFor } from '../helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runNode(args: string[], options: { timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out: ${args.join(' ')}\nstdout: ${stdout}\nstderr: ${stderr}`));
    }, options.timeoutMs ?? 90_000);
    child.on('error', reject);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('CLI process', () => {
  let dir: string;
  let cleanupDir: () => Promise<void> = async () => undefined;
  before(async () => {
    const tmp = await makeTempDir('rf-cli-');
    dir = tmp.dir;
    cleanupDir = tmp.cleanup;
  });

  after(async () => {
    await cleanupDir();
  });

  it('renders a scene file with --json and writes a real MP4', async () => {
    const output = path.join(dir, 'fixture.mp4');
    const result = await runNode(['render', 'test/fixtures/scene-ok.ts', '-o', output, '--crf', '30', '--preset', 'ultrafast', '--json']);
    assert.equal(result.code, 0, result.stderr);
    const json = JSON.parse(result.stdout) as any;
    assert.equal(json.output, output);
    assert.equal(json.width, 320);
    assert.equal(json.height, 180);
    assert.equal(json.fps, 30);
    assert.equal(json.frames, 6);
    assert.equal(json.timelineFrames, 6);
    assert.ok(json.bytes > 500);
    assert.ok(json.elapsedMs > 0);
    const probe = await probeVideo(output);
    assert.equal(probe.frames, 6);
    assert.equal(probe.width, 320);
    assert.equal(probe.height, 180);
    assert.equal(probe.codec, 'h264');
  });

  it('renders a template through the CLI with a frame range', async () => {
    const output = path.join(dir, 'social-3.mp4');
    const result = await runNode([
      'render',
      '--template',
      'social',
      '-o',
      output,
      '--from',
      '10',
      '--to',
      '12',
      '--crf',
      '30',
      '--preset',
      'ultrafast',
      '--json',
      '--quiet',
    ]);
    assert.equal(result.code, 0, result.stderr);
    const json = JSON.parse(result.stdout) as any;
    assert.equal(json.frames, 3);
    assert.equal(json.width, 1080);
    assert.equal(json.height, 1920);
    assert.equal(json.timelineFrames, 204);
    const probe = await probeVideo(output);
    assert.equal(probe.frames, 3);
    assert.equal(probe.width, 1080);
    assert.equal(probe.height, 1920);
  });

  it('reports validation errors and usage errors with the right exit codes', async () => {
    const broken = await runNode(['render', 'test/fixtures/scene-broken.ts', '-o', path.join(dir, 'broken.mp4')]);
    assert.equal(broken.code, 1);
    assert.match(broken.stderr, /Invalid video definition/);
    assert.equal(existsSync(path.join(dir, 'broken.mp4')), false);

    const usage = await runNode(['render', 'test/fixtures/scene-ok.ts', '-o', 'x.mp4', '--fps', 'nope']);
    assert.equal(usage.code, 2);
    assert.match(usage.stderr, /--fps must be an integer/);

    const unknown = await runNode(['nonsense']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /Unknown command "nonsense"/);

    const help = await runNode(['--help']);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);
  });

  it('prints templates as JSON', async () => {
    const result = await runNode(['templates', '--json']);
    assert.equal(result.code, 0);
    const templates = JSON.parse(result.stdout) as any[];
    assert.deepEqual(templates.map((t) => t.name), ['launch', 'social']);
    assert.equal(templates.find((t) => t.name === 'social').frames, 204);
  });

  it('doctor --json checks Node and ffmpeg, and the browser when not skipped', async () => {
    const quick = await runNode(['doctor', '--json', '--skip-browser']);
    assert.equal(quick.code, 0, quick.stderr);
    const quickReport = JSON.parse(quick.stdout) as any;
    assert.equal(quickReport.ok, true);
    const byName = new Map(quickReport.checks.map((c: any) => [c.name, c]));
    assert.equal((byName.get('node') as any).ok, true);
    assert.equal((byName.get('ffmpeg') as any).ok, true);
    assert.equal((byName.get('ffprobe') as any).ok, true);
    assert.equal((byName.get('chromium') as any).detail, 'skipped');

    const full = await runNode(['doctor', '--json']);
    assert.equal(full.code, 0, `${full.stdout}\n${full.stderr}`);
    const report = JSON.parse(full.stdout) as any;
    assert.equal(report.ok, true);
    const chromium = report.checks.find((c: any) => c.name === 'chromium');
    assert.equal(chromium.ok, true, JSON.stringify(chromium));
  });

  it('preview serves a frame-by-frame player for a template', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', CLI_ENTRY, 'preview', '--template', 'launch', '--port', '0'], {
      cwd: ROOT,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    try {
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
      await waitFor(() => /http:\/\/127\.0\.0\.1:\d+/.test(stdout), { timeoutMs: 20_000, label: `preview server start (${stderr})` });
      const url = /http:\/\/127\.0\.0\.1:\d+/.exec(stdout)![0];
      const page = await fetch(url, { headers: { host: new URL(url).host } });
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /Reelforge preview/);
      assert.match(html, /"totalFrames":318/);
      assert.match(html, /window\.__RF_VIDEO__ = /);
      assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
      const missing = await fetch(`${url}/nope`, { headers: { host: new URL(url).host } });
      assert.equal(missing.status, 404);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else {
          child.once('exit', () => resolve());
          setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 3000);
        }
      });
    }
  });
});
