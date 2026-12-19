import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { compileVideo, defaultTransitionDuration, isVideoDefinition, normalizeVideo } from '../../src/compile.js';
import { ValidationError } from '../../src/errors.js';
import type { Video } from '../../src/types.js';
import { makeTempDir, tinyVideo } from '../helpers.js';

// Smallest valid PNG (1x1, transparent).
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);

function withImage(src: string, base?: Partial<Video>): Video {
  const video = tinyVideo();
  return {
    ...video,
    ...base,
    scenes: [
      {
        ...video.scenes[0]!,
        layers: [{ type: 'image', src, x: 160, y: 90, width: 100, height: 100 }],
      },
    ],
  };
}

describe('compileVideo', () => {
  it('defaults transition durations by type', () => {
    assert.equal(defaultTransitionDuration('none'), 0);
    assert.equal(defaultTransitionDuration('fade'), 0.5);
    assert.equal(defaultTransitionDuration('slide'), 0.5);
  });

  it('fills defaults in normalizeVideo', () => {
    const video: Video = {
      meta: { width: 640, height: 360, fps: 30 },
      transition: { type: 'fade' },
      scenes: [
        { duration: 1, layers: [] },
        { duration: 1, transition: { type: 'wipe', duration: 0.25, ease: 'linear', direction: 'up' }, layers: [] },
        { duration: 1, transition: { type: 'none' }, layers: [] },
      ],
    };
    const compiled = normalizeVideo(video);
    assert.equal(compiled.meta.name, 'untitled');
    assert.equal(compiled.background, '#000000');
    assert.deepEqual(
      compiled.scenes.map((s) => s.id),
      ['scene-1', 'scene-2', 'scene-3'],
    );
    assert.equal(compiled.scenes[0]!.transition, null);
    assert.deepEqual(compiled.scenes[1]!.transition, { type: 'wipe', duration: 0.25, ease: 'linear', direction: 'up' });
    assert.equal(compiled.scenes[2]!.transition, null);
    assert.equal(compiled.scenes[1]!.background, null);
    // 1 + 1 + 1 seconds minus the 0.25s wipe = 2.75s → 82.5 frames → 83 frames.
    assert.equal(compiled.timeline.totalFrames, 83);
  });

  it('uses the video-level transition defaults (ease and direction)', () => {
    const video: Video = {
      meta: { width: 640, height: 360, fps: 30 },
      transition: { type: 'slide' },
      scenes: [
        { duration: 1, layers: [] },
        { duration: 1, layers: [] },
      ],
    };
    const compiled = normalizeVideo(video);
    assert.deepEqual(compiled.scenes[1]!.transition, {
      type: 'slide',
      duration: 0.5,
      ease: 'easeInOutCubic',
      direction: 'left',
    });
    assert.equal(compiled.timeline.totalFrames, 45);
  });

  it('lets a scene-level transition override the video default, including none', () => {
    const video: Video = {
      meta: { width: 640, height: 360, fps: 30 },
      transition: { type: 'fade', duration: 0.4 },
      scenes: [
        { duration: 1, layers: [] },
        { duration: 1, transition: { type: 'none' }, layers: [] },
        { duration: 1, layers: [] },
      ],
    };
    const compiled = normalizeVideo(video);
    assert.equal(compiled.scenes[1]!.transition, null);
    assert.equal(compiled.scenes[2]!.transition?.type, 'fade');
    assert.equal(compiled.timeline.totalFrames, 78);
  });

  it('builds the timeline for the templates', async () => {
    const { launchTemplate, socialTemplate } = await import('../../src/templates/index.js');
    const launch = await compileVideo(launchTemplate);
    assert.equal(launch.timeline.totalFrames, 318);
    assert.equal(launch.meta.width, 1920);
    assert.equal(launch.meta.height, 1080);
    const social = await compileVideo(socialTemplate);
    assert.equal(social.timeline.totalFrames, 204);
    assert.equal(social.meta.width, 1080);
    assert.equal(social.meta.height, 1920);
  });

  it('throws ValidationError with issues for invalid videos', async () => {
    await assert.rejects(
      () => compileVideo({ meta: { width: 10, height: 10, fps: 30 }, scenes: [] }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.ok(error.issues.length >= 3);
        return true;
      },
    );
    await assert.rejects(() => compileVideo(null), ValidationError);
  });

  it('inlines local images as data URLs relative to baseDir', async () => {
    const temp = await makeTempDir();
    try {
      await writeFile(path.join(temp.dir, 'pixel.png'), PNG_1X1);
      const compiled = await compileVideo(withImage('pixel.png'), { baseDir: temp.dir });
      const layer = compiled.scenes[0]!.layers[0]!;
      assert.equal(layer.type, 'image');
      if (layer.type === 'image') assert.equal(layer.src, `data:image/png;base64,${PNG_1X1.toString('base64')}`);
    } finally {
      await temp.cleanup();
    }
  });

  it('inlines the same image once when it is used by several layers', async () => {
    const temp = await makeTempDir();
    try {
      await writeFile(path.join(temp.dir, 'pixel.png'), PNG_1X1);
      const video = withImage('pixel.png');
      const scene = video.scenes[0]!;
      const twoImages: Video = {
        ...video,
        scenes: [
          {
            ...scene,
            layers: [
              ...scene.layers,
              { type: 'image', src: 'pixel.png', x: 50, y: 50, width: 20, height: 20 },
            ],
          },
        ],
      };
      const compiled = await compileVideo(twoImages, { baseDir: temp.dir });
      const a = compiled.scenes[0]!.layers[0]!;
      const b = compiled.scenes[0]!.layers[1]!;
      assert.ok(a.type === 'image' && b.type === 'image');
      assert.equal(a.src, b.src);
    } finally {
      await temp.cleanup();
    }
  });

  it('reports a clear issue for missing or unsupported images', async () => {
    const temp = await makeTempDir();
    try {
      await assert.rejects(
        () => compileVideo(withImage('missing.png'), { baseDir: temp.dir }),
        (error: unknown) => {
          assert.ok(error instanceof ValidationError);
          assert.equal(error.issues[0]!.path, 'scenes[0].layers[0].src');
          assert.match(error.issues[0]!.message, /cannot load image "missing.png"/);
          return true;
        },
      );
      await writeFile(path.join(temp.dir, 'notes.txt'), 'hello');
      await assert.rejects(() => compileVideo(withImage('notes.txt'), { baseDir: temp.dir }), /unsupported image type/);
      await writeFile(path.join(temp.dir, 'big.png'), Buffer.concat([PNG_1X1, Buffer.alloc(2048)]));
      await assert.rejects(() => compileVideo(withImage('big.png'), { baseDir: temp.dir, maxImageBytes: 1024 }), /limit is 1024 bytes/);
    } finally {
      await temp.cleanup();
    }
  });

  it('keeps data URLs and decides about remote images from allowRemoteImages', async () => {
    const dataUrl = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
    const compiled = await compileVideo(withImage(dataUrl));
    const layer = compiled.scenes[0]!.layers[0]!;
    assert.ok(layer.type === 'image' && layer.src === dataUrl);
    const remote = await compileVideo(withImage('https://example.com/picture.png'));
    const remoteLayer = remote.scenes[0]!.layers[0]!;
    assert.ok(remoteLayer.type === 'image' && remoteLayer.src === 'https://example.com/picture.png');
    await assert.rejects(() => compileVideo(withImage('https://example.com/picture.png'), { allowRemoteImages: false }), /remote image URLs are disabled/);
  });

  it('isVideoDefinition separates raw definitions from compiled videos', async () => {
    const raw = tinyVideo();
    assert.equal(isVideoDefinition(raw), true);
    const compiled = await compileVideo(raw);
    assert.equal(isVideoDefinition(compiled), false);
    assert.equal(isVideoDefinition(null), false);
  });
});
