import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { BrowserPool } from '../../src/browser/pool.js';
import { compileVideo } from '../../src/compile.js';
import { RenderError, ValidationError } from '../../src/errors.js';
import { probeVideo } from '../../src/render/probe.js';
import { applyRenderOverrides, renderVideo, type RenderProgress } from '../../src/render/renderer.js';
import type { Video } from '../../src/types.js';
import { makeTempDir, tinyVideo } from '../helpers.js';

const FAST = { crf: 30, preset: 'ultrafast' } as const;

function verticalVideo(frames: number): Video {
  const duration = frames / 30;
  return {
    meta: { name: 'vertical', width: 270, height: 480, fps: 30 },
    background: '#101418',
    scenes: [
      {
        id: 'clip',
        duration,
        layers: [
          { type: 'shape', shape: 'circle', x: 135, y: 180, width: 140, fill: '#ff7a59' },
          { type: 'text', text: '9:16', x: 135, y: 360, fontSize: 56, fontWeight: 800, color: '#ffffff' },
        ],
      },
    ],
  };
}

describe('renderVideo end to end', () => {
  let dir: string;
  const temps: Array<() => Promise<void>> = [];
  const temp = async (prefix: string): Promise<string> => {
    const t = await makeTempDir(prefix);
    temps.push(t.cleanup);
    return t.dir;
  };
  before(async () => {
    dir = await temp('rf-render-');
  });

  it('renders a 30-frame MP4 and ffprobe confirms size, duration and codec', async () => {
    const output = path.join(dir, 'thirty.mp4');
    const progress: RenderProgress[] = [];
    const frameNumbers: number[] = [];
    const result = await renderVideo(tinyVideo(), {
      output,
      ...FAST,
      from: 0,
      to: 29,
      width: 640,
      height: 360,
      onProgress: (p) => progress.push(p),
      onFrame: (frame) => frameNumbers.push(frame),
    });

    assert.equal(result.output, path.resolve(output));
    assert.equal(result.frames, 30);
    assert.equal(result.timelineFrames, 36);
    assert.equal(result.width, 640);
    assert.equal(result.height, 360);
    assert.equal(result.fps, 30);
    assert.equal(result.durationSeconds, 1);
    assert.ok(result.elapsedMs > 0);
    assert.ok(result.renderFps > 0);
    assert.equal(result.bytes, (await stat(output)).size);
    assert.ok(result.bytes > 1_000, `expected a real MP4, got ${result.bytes} bytes`);

    const probe = await probeVideo(output);
    assert.equal(probe.codec, 'h264');
    assert.equal(probe.pixelFormat, 'yuv420p');
    assert.equal(probe.width, 640);
    assert.equal(probe.height, 360);
    assert.equal(probe.frames, 30);
    assert.ok(Math.abs(probe.fps - 30) < 0.01, `fps ${probe.fps}`);
    assert.ok(Math.abs(probe.durationSeconds - 1) < 0.05, `duration ${probe.durationSeconds}`);
    assert.equal(probe.container, 'mov');
    assert.equal(probe.sizeBytes, result.bytes);
    assert.ok(probe.bitRate > 0);

    // Progress starts at zero, ends at 100 and never goes backwards.
    assert.equal(progress[0]!.renderedFrames, 0);
    assert.equal(progress[0]!.percent, 0);
    assert.equal(progress.at(-1)!.renderedFrames, 30);
    assert.equal(progress.at(-1)!.percent, 100);
    assert.equal(progress.at(-1)!.etaSeconds, 0);
    for (let i = 1; i < progress.length; i += 1) {
      assert.ok(progress[i]!.renderedFrames > progress[i - 1]!.renderedFrames, 'progress must increase');
      assert.ok(progress[i]!.percent >= progress[i - 1]!.percent);
      assert.equal(progress[i]!.totalFrames, 30);
    }
    for (let i = 1; i < progress.length; i += 1) {
      assert.equal(progress[i]!.frame, Math.min(29, progress[i]!.renderedFrames - 1));
    }
    // Every frame was delivered once, in order.
    assert.deepEqual(frameNumbers, Array.from({ length: 30 }, (_, i) => i));
  });

  it('renders a 9:16 vertical clip', async () => {
    const output = path.join(dir, 'vertical.mp4');
    const result = await renderVideo(verticalVideo(15), { output, ...FAST });
    assert.equal(result.width, 270);
    assert.equal(result.height, 480);
    assert.equal(result.frames, 15);
    const probe = await probeVideo(output);
    assert.equal(probe.width, 270);
    assert.equal(probe.height, 480);
    assert.equal(probe.frames, 15);
    assert.ok(Math.abs(probe.durationSeconds - 0.5) < 0.05);
  });

  it('retimes the timeline when the output fps changes', async () => {
    const output = path.join(dir, 'fps15.mp4');
    const result = await renderVideo(tinyVideo(), { output, ...FAST, fps: 15 });
    assert.equal(result.fps, 15);
    assert.equal(result.timelineFrames, 18);
    assert.equal(result.frames, 18);
    const probe = await probeVideo(output);
    assert.equal(probe.frames, 18);
    assert.ok(Math.abs(probe.fps - 15) < 0.01);
    assert.ok(Math.abs(probe.durationSeconds - 1.2) < 0.05, `duration ${probe.durationSeconds}`);
  });

  it('renders a frame range with from and to', async () => {
    const output = path.join(dir, 'range.mp4');
    const result = await renderVideo(tinyVideo(), { output, ...FAST, from: 5, to: 14 });
    assert.equal(result.frames, 10);
    assert.ok(Math.abs(result.durationSeconds - 10 / 30) < 1e-9);
    const probe = await probeVideo(output);
    assert.equal(probe.frames, 10);
    assert.ok(Math.abs(probe.durationSeconds - 10 / 30) < 0.05);
  });

  it('produces the same frames with one worker and with several workers', async () => {
    const single = new Map<number, Buffer>();
    const multi = new Map<number, Buffer>();
    await renderVideo(tinyVideo(), {
      output: path.join(dir, 'w1.mp4'),
      ...FAST,
      from: 0,
      to: 13,
      workers: 1,
      onFrame: (frame, png) => single.set(frame, png),
    });
    const pool = new BrowserPool({ size: 2 });
    try {
      const result = await renderVideo(tinyVideo(), {
        output: path.join(dir, 'w2.mp4'),
        ...FAST,
        from: 0,
        to: 13,
        workers: 2,
        pool,
        onFrame: (frame, png) => multi.set(frame, png),
      });
      assert.equal(result.frames, 14);
      assert.equal(pool.stats().launches, 2);
      assert.equal(pool.stats().active, 0, 'all leases are released');
    } finally {
      await pool.close();
    }
    assert.equal(multi.size, 14);
    for (let frame = 0; frame < 14; frame += 1) {
      assert.ok(single.get(frame)!.equals(multi.get(frame)!), `frame ${frame} differs between 1 and 2 workers`);
    }
    // Different frames look different.
    assert.equal(single.get(3)!.equals(single.get(10)!), false);
  });

  it('renders two videos at the same time on a shared pool', async () => {
    const pool = new BrowserPool({ size: 2 });
    try {
      const [a, b] = await Promise.all([
        renderVideo(tinyVideo(), { output: path.join(dir, 'a.mp4'), ...FAST, from: 0, to: 7, pool }),
        renderVideo(verticalVideo(8), { output: path.join(dir, 'b.mp4'), ...FAST, pool }),
      ]);
      assert.equal(a.frames, 8);
      assert.equal(b.frames, 8);
      assert.equal((await probeVideo(a.output)).frames, 8);
      assert.equal((await probeVideo(b.output)).frames, 8);
      assert.equal(pool.stats().launches, 2, 'the pool must not launch extra browsers for concurrent renders');
      assert.equal(pool.stats().active, 0);
      assert.equal(pool.stats().waiting, 0);
      assert.equal(pool.stats().disconnects, 0);
    } finally {
      await pool.close();
    }
  });

  it('cancels a render, rejects with ERR_ABORTED and leaves no files behind', async () => {
    const cancelDir = await temp('rf-cancel-');
    const output = path.join(cancelDir, 'canceled.mp4');
    const controller = new AbortController();
    let seen = 0;
    await assert.rejects(
      () =>
        renderVideo(tinyVideo(), {
          output,
          ...FAST,
          workers: 2,
          signal: controller.signal,
          onProgress: (p) => {
            if (p.renderedFrames > seen) {
              seen = p.renderedFrames;
              if (seen >= 2) controller.abort();
            }
          },
        }),
      (error: unknown) => {
        assert.ok(error instanceof RenderError);
        assert.equal((error as RenderError).code, 'ERR_ABORTED');
        return true;
      },
    );
    assert.ok(seen >= 2);
    assert.deepEqual(await readdir(cancelDir), [], 'no output and no .part file should remain');
  });

  it('honours a signal that is already aborted', async () => {
    const abortDir = await temp('rf-abort-');
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      () => renderVideo(tinyVideo(), { output: path.join(abortDir, 'x.mp4'), ...FAST, signal: controller.signal }),
      (error: unknown) => (error as RenderError).code === 'ERR_ABORTED',
    );
    assert.deepEqual(await readdir(abortDir), []);
  });

  it('validates options before starting a browser or touching the output', async () => {
    const badDir = await temp('rf-badopts-');
    const output = path.join(badDir, 'out.mp4');
    for (const [name, options, pattern] of [
      ['to out of range', { to: 100 }, /outside 0\.\.35/],
      ['from after to', { from: 10, to: 5 }, /outside/],
      ['fractional frame', { from: 1.5, to: 5 }, /outside/],
      ['odd width', { width: 641, height: 361 }, /even integer/],
      ['aspect mismatch', { width: 640, height: 480 }, /aspect ratio/],
      ['zero workers', { workers: 0 }, /workers/],
      ['too many workers', { workers: 17 }, /workers/],
      ['crf out of range', { crf: 52 }, /crf/],
      ['fractional crf', { crf: 20.5 }, /crf/],
      ['invalid preset', { preset: 'Very Fast!' }, /preset/],
    ] as const) {
      await assert.rejects(
        () => renderVideo(tinyVideo(), { output, ...FAST, ...options }),
        (error: unknown) => {
          assert.ok(error instanceof RenderError, name);
          assert.equal((error as RenderError).code, 'ERR_OPTIONS', name);
          assert.match((error as Error).message, pattern, name);
          return true;
        },
      );
    }
    await assert.rejects(() => renderVideo(tinyVideo(), { output: '  ', ...FAST }), /output path is required/);
    assert.deepEqual(await readdir(badDir), []);
  });

  it('reports invalid video definitions as ValidationError without rendering', async () => {
    const badDir = await temp('rf-bad-');
    const output = path.join(badDir, 'out.mp4');
    const invalid = { meta: { name: 'bad', width: 320, height: 180, fps: 30 }, scenes: [] } as unknown as Video;
    await assert.rejects(
      () => renderVideo(invalid, { output, ...FAST }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal((error as ValidationError).code, 'ERR_VALIDATION');
        assert.ok((error as ValidationError).issues.length > 0);
        return true;
      },
    );
    assert.deepEqual(await readdir(badDir), []);
  });

  it('cleans up when ffmpeg cannot be started', async () => {
    const failDir = await temp('rf-noffmpeg-');
    const output = path.join(failDir, 'out.mp4');
    await assert.rejects(
      () => renderVideo(tinyVideo(), { output, ...FAST, from: 0, to: 4, ffmpegPath: path.join(failDir, 'missing-ffmpeg') }),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        return true;
      },
    );
    assert.equal(existsSync(output), false);
    assert.equal(existsSync(`${output}.part`), false);
  });

  it('creates missing output directories and replaces an existing file atomically', async () => {
    const nested = path.join(dir, 'deep', 'er', 'out.mp4');
    await renderVideo(tinyVideo(), { output: nested, ...FAST, from: 0, to: 2 });
    const first = await stat(nested);
    const second = await renderVideo(tinyVideo(), { output: nested, ...FAST, from: 0, to: 5 });
    const replaced = await stat(nested);
    assert.equal(second.frames, 6);
    assert.ok(replaced.mtimeMs >= first.mtimeMs);
    assert.equal((await probeVideo(nested)).frames, 6);
    assert.equal(existsSync(`${nested}.part`), false);
  });

  it('applyRenderOverrides keeps the source untouched when nothing changes', async () => {
    const compiled = await compileVideo(tinyVideo());
    assert.equal(applyRenderOverrides(compiled, {}), compiled);
    const scaled = applyRenderOverrides(compiled, { width: 640, height: 360 });
    assert.equal(scaled.meta.width, 640);
    assert.equal(scaled.meta.height, 360);
    assert.equal(scaled.timeline, compiled.timeline);
    assert.equal(compiled.meta.width, 320, 'the input must not be mutated');
    const retimed = applyRenderOverrides(compiled, { fps: 24 });
    assert.equal(retimed.timeline.fps, 24);
    assert.equal(compiled.timeline.fps, 30);
  });

  after(async () => {
    for (const cleanup of temps) await cleanup();
  });
});
