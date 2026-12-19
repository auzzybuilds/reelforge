import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { BrowserPool } from '../../src/browser/pool.js';
import { compileVideo } from '../../src/compile.js';
import { readPngSize } from '../../src/render/encoder.js';
import { probeVideo } from '../../src/render/probe.js';
import { renderVideo } from '../../src/render/renderer.js';
import { getTemplate, listTemplates, templateNames } from '../../src/templates/index.js';
import { makeTempDir } from '../helpers.js';

describe('built-in templates', () => {
  it('registers a 1080p launch video and a 9:16 social clip', () => {
    assert.deepEqual(templateNames(), ['launch', 'social']);
    const launch = getTemplate('launch')!;
    assert.equal(launch.meta.width, 1920);
    assert.equal(launch.meta.height, 1080);
    assert.equal(launch.meta.fps, 30);
    assert.equal(launch.scenes.length, 3);
    const social = getTemplate('social')!;
    assert.equal(social.meta.width, 1080);
    assert.equal(social.meta.height, 1920);
    assert.equal(social.meta.fps, 30);
    assert.ok(social.scenes.length >= 2);
    assert.equal(getTemplate('nope'), undefined);

    const summaries = listTemplates();
    assert.deepEqual(
      summaries.map((t) => [t.name, t.width, t.height, t.fps, t.scenes, t.frames]),
      [
        ['launch', 1920, 1080, 30, 3, 318],
        ['social', 1080, 1920, 30, social.scenes.length, 204],
      ],
    );
    for (const summary of summaries) {
      assert.ok(summary.title.length > 0);
      assert.ok(summary.description.length > 0);
      assert.ok(Math.abs(summary.durationSeconds - summary.frames / 30) < 1e-9);
    }
  });

  it('compiles both templates and renders distinct full-resolution frames', async () => {
    const tmp = await makeTempDir('rf-templates-');
    const dir = tmp.dir;
    const pool = new BrowserPool({ size: 2 });
    try {
      for (const name of templateNames()) {
        const video = getTemplate(name)!;
        const compiled = await compileVideo(video);
        // Pick one frame in the middle of each scene's visible segment.
        const frames = compiled.timeline.segments.map((segment) => Math.floor((segment.start + segment.duration / 2) * compiled.meta.fps));
        const shots: Buffer[] = [];
        for (const frame of frames) {
          const output = path.join(dir, `${name}-${frame}.mp4`);
          const result = await renderVideo(video, {
            output,
            crf: 30,
            preset: 'ultrafast',
            workers: 2,
            pool,
            from: frame,
            to: frame,
            onFrame: (_f, png) => shots.push(png),
          });
          assert.equal(result.frames, 1);
          assert.equal(result.width, video.meta.width);
          assert.equal(result.height, video.meta.height);
          const probe = await probeVideo(output);
          assert.equal(probe.width, video.meta.width, `${name} width`);
          assert.equal(probe.height, video.meta.height, `${name} height`);
          assert.equal(probe.frames, 1, `${name} frame count`);
          assert.equal(probe.codec, 'h264');
          assert.equal(probe.pixelFormat, 'yuv420p');
        }
        assert.equal(shots.length, frames.length);
        for (const png of shots) {
          const size = readPngSize(png);
          assert.ok(size);
          assert.equal(size.width, video.meta.width);
          assert.equal(size.height, video.meta.height);
          // A full-resolution frame should not look like an empty canvas.
          assert.ok(png.length > 15_000, `${name} frame is suspiciously small (${png.length} bytes)`);
        }
        for (let i = 1; i < shots.length; i += 1) {
          assert.equal(shots[i]!.equals(shots[0]!), false, `${name} frames ${i} and 0 should differ`);
        }
        if (name === 'launch') {
          assert.equal(frames.length, 3);
          assert.equal(shots[0]!.equals(shots[1]!), false);
          assert.equal(shots[1]!.equals(shots[2]!), false);
          assert.equal(shots[0]!.equals(shots[2]!), false);
        }
      }
      // Every single-frame render uses one worker, so exactly one browser is launched and then reused.
      assert.equal(pool.stats().launches, 1, 'the shared pool must reuse its browser across all template frames');
      assert.equal(pool.stats().active, 0);
    } finally {
      await pool.close();
      await tmp.cleanup();
    }
  });
});
