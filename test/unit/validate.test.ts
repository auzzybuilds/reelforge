import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { benchmarkVideo } from '../../src/bench.js';
import { ValidationError } from '../../src/errors.js';
import { launchTemplate, socialTemplate } from '../../src/templates/index.js';
import type { Video } from '../../src/types.js';
import { assertValidVideo, isValidVideo, validateVideo } from '../../src/validate.js';
import { tinyVideo } from '../helpers.js';

function clone(): Record<string, any> {
  return JSON.parse(JSON.stringify(tinyVideo())) as Record<string, any>;
}

function paths(video: unknown): string[] {
  return validateVideo(video).map((i) => i.path);
}

describe('validateVideo', () => {
  it('accepts the test scene and the built-in templates', () => {
    assert.deepEqual(validateVideo(tinyVideo()), []);
    assert.deepEqual(validateVideo(launchTemplate), []);
    assert.deepEqual(validateVideo(socialTemplate), []);
    assert.deepEqual(validateVideo(benchmarkVideo({ frames: 30 })), []);
  });

  it('never throws on junk input and reports the root problem', () => {
    for (const junk of [null, undefined, 5, 'video', [], true]) {
      const issues = validateVideo(junk);
      assert.equal(issues.length, 1);
      assert.equal(issues[0]!.path, '');
    }
  });

  it('requires meta with even, reasonable dimensions and a sane fps', () => {
    const video = clone();
    video.meta = { width: 321, height: 1080, fps: 0 };
    const issues = validateVideo(video);
    assert.deepEqual(
      issues.map((i) => i.path),
      ['meta.width', 'meta.fps'],
    );
    assert.match(issues[0]!.message, /even/);
    for (const [width, height, fps] of [
      [15, 180, 30],
      [320, 8000, 30],
      [320.5, 180, 30],
      [320, 180, 121],
      ['320', 180, 30],
    ] as const) {
      const v = clone();
      v.meta = { width, height, fps };
      assert.ok(validateVideo(v).length > 0, `expected ${width}x${height}@${fps} to fail`);
    }
  });

  it('reports unknown fields at every level', () => {
    const video = clone();
    video.extra = true;
    video.meta.loop = true;
    video.scenes[0].speed = 2;
    video.scenes[0].layers[0].colour = '#fff';
    const found = paths(video);
    assert.deepEqual(found.sort(), ['extra', 'meta.loop', 'scenes[0].layers[0].colour', 'scenes[0].speed']);
    assert.ok(validateVideo(video).every((i) => i.message === 'unknown field'));
  });

  it('requires at least one scene and one layers array', () => {
    const empty = clone();
    empty.scenes = [];
    assert.deepEqual(paths(empty), ['scenes']);
    const missingLayers = clone();
    delete missingLayers.scenes[1].layers;
    assert.deepEqual(paths(missingLayers), ['scenes[1].layers']);
    const badScene = clone();
    badScene.scenes[1] = 'nope';
    assert.deepEqual(paths(badScene), ['scenes[1]']);
  });

  it('rejects non-positive scene durations and non-object scenes', () => {
    const video = clone();
    video.scenes[0].duration = 0;
    assert.deepEqual(paths(video), ['scenes[0].duration']);
    const nan = clone();
    nan.scenes[0].duration = Number.NaN;
    assert.deepEqual(paths(nan), ['scenes[0].duration']);
  });

  it('validates transitions', () => {
    const bad = clone();
    bad.transition = { type: 'explode', duration: -1, ease: 'nope', direction: 'sideways', extra: 1 };
    const issues = validateVideo(bad);
    assert.deepEqual(issues.map((i) => i.path).sort(), [
      'transition.direction',
      'transition.duration',
      'transition.ease',
      'transition.extra',
      'transition.type',
    ]);
    const badScene = clone();
    badScene.scenes[1].transition = 'fade';
    assert.deepEqual(paths(badScene), ['scenes[1].transition']);
    const ok = clone();
    ok.scenes[1].transition = { type: 'slide', duration: 0.2, direction: 'up', ease: [0.2, 0.7, 0.3, 1] };
    assert.deepEqual(validateVideo(ok), []);
  });

  it('validates colours and gradients in backgrounds and fills', () => {
    const badColour = clone();
    badColour.background = 'not-a-colour';
    assert.deepEqual(paths(badColour), ['background']);

    const badGradient = clone();
    badGradient.scenes[0].background = { type: 'linear', angle: 45, stops: [{ color: '#000', at: 0 }] };
    assert.match(validateVideo(badGradient)[0]!.message, /at least 2/);

    const unordered = clone();
    unordered.scenes[0].background = {
      type: 'linear',
      stops: [
        { color: '#000', at: 0.8 },
        { color: '#fff', at: 0.2 },
      ],
    };
    assert.deepEqual(paths(unordered), ['scenes[0].background.stops[1].at']);

    const badType = clone();
    badType.scenes[0].background = { type: 'conic', stops: [] };
    assert.deepEqual(paths(badType), ['scenes[0].background.type']);

    const badRadial = clone();
    badRadial.scenes[0].background = {
      type: 'radial',
      at: '50% 50%); color: red',
      stops: [
        { color: '#000', at: 0 },
        { color: '#fff', at: 1 },
      ],
    };
    assert.deepEqual(paths(badRadial), ['scenes[0].background.at']);

    const badStopColour = clone();
    badStopColour.scenes[0].layers[0].fill = {
      type: 'linear',
      stops: [
        { color: 'zzz', at: 0 },
        { color: '#fff', at: 1 },
      ],
    };
    assert.deepEqual(paths(badStopColour), ['scenes[0].layers[0].fill.stops[0].color']);
  });

  it('validates layer geometry, visibility and transforms', () => {
    const video = clone();
    const layer = video.scenes[0].layers[0];
    layer.from = 0.6;
    layer.to = 0.4;
    layer.opacity = 1.5;
    layer.scale = -1;
    layer.x = 'left';
    layer.blur = -2;
    layer.blend = 'dissolve';
    const issues = validateVideo(video);
    assert.deepEqual(issues.map((i) => i.path).sort(), [
      'scenes[0].layers[0].blend',
      'scenes[0].layers[0].blur',
      'scenes[0].layers[0].opacity',
      'scenes[0].layers[0].scale',
      'scenes[0].layers[0].to',
      'scenes[0].layers[0].x',
    ]);
  });

  it('rejects layers that would never be visible', () => {
    const video = clone();
    video.scenes[0].layers[0].from = 0.8; // scene duration is 0.8
    assert.deepEqual(paths(video), ['scenes[0].layers[0].from']);
    const ok = clone();
    ok.scenes[0].layers[0].from = 0.2;
    ok.scenes[0].layers[0].to = 0.8;
    assert.deepEqual(validateVideo(ok), []);
  });

  it('validates enter and exit presets', () => {
    const video = clone();
    video.scenes[0].layers[0].enter = { type: 'spin', duration: 0, delay: -1, distance: -5, ease: 'bad', foo: 1 };
    video.scenes[0].layers[0].exit = 'fade';
    const issues = validateVideo(video);
    assert.deepEqual(issues.map((i) => i.path).sort(), [
      'scenes[0].layers[0].enter.delay',
      'scenes[0].layers[0].enter.distance',
      'scenes[0].layers[0].enter.duration',
      'scenes[0].layers[0].enter.ease',
      'scenes[0].layers[0].enter.foo',
      'scenes[0].layers[0].enter.type',
      'scenes[0].layers[0].exit',
    ]);
  });

  it('validates text layer properties', () => {
    const video = clone();
    video.scenes[0].layers[1] = {
      type: 'text',
      text: '   ',
      x: 160,
      y: 90,
      fontSize: 0,
      fontWeight: 50,
      lineHeight: 0,
      align: 'justify',
      width: -10,
      color: 'nope',
      textTransform: 'capitalize',
      stroke: { color: '#fff', width: 0 },
      shadow: { color: 'bad', blur: -1, x: 0, y: 0 },
      fontFamily: 'Arial; background: red',
      textShadow: '1px 1px',
    };
    const issues = validateVideo(video);
    assert.deepEqual(issues.map((i) => i.path).sort(), [
      'scenes[0].layers[1].align',
      'scenes[0].layers[1].color',
      'scenes[0].layers[1].fontFamily',
      'scenes[0].layers[1].fontSize',
      'scenes[0].layers[1].fontWeight',
      'scenes[0].layers[1].lineHeight',
      'scenes[0].layers[1].shadow.blur',
      'scenes[0].layers[1].shadow.color',
      'scenes[0].layers[1].stroke.width',
      'scenes[0].layers[1].text',
      'scenes[0].layers[1].textShadow',
      'scenes[0].layers[1].textTransform',
      'scenes[0].layers[1].width',
    ]);
    const tooLong = clone();
    tooLong.scenes[0].layers[1].text = 'x'.repeat(4001);
    assert.deepEqual(paths(tooLong), ['scenes[0].layers[1].text']);
  });

  it('validates shape layer properties', () => {
    const video = clone();
    video.scenes[0].layers[0] = {
      type: 'shape',
      shape: 'hexagon',
      x: 160,
      y: 90,
      width: 0,
      height: -4,
      radius: -1,
      fill: 'bad',
      stroke: 12,
      strokeWidth: -1,
      ringWidth: 0,
    };
    const issues = validateVideo(video);
    assert.deepEqual(issues.map((i) => i.path).sort(), [
      'scenes[0].layers[0].fill',
      'scenes[0].layers[0].height',
      'scenes[0].layers[0].radius',
      'scenes[0].layers[0].ringWidth',
      'scenes[0].layers[0].shape',
      'scenes[0].layers[0].stroke',
      'scenes[0].layers[0].strokeWidth',
      'scenes[0].layers[0].width',
    ]);
  });

  it('rejects rings whose thickness covers the whole diameter', () => {
    const video = clone();
    video.scenes[0].layers[0] = { type: 'shape', shape: 'ring', x: 100, y: 100, width: 100, height: 100, ringWidth: 50, fill: '#fff' };
    assert.deepEqual(paths(video), ['scenes[0].layers[0].ringWidth']);
    video.scenes[0].layers[0].ringWidth = 10;
    assert.deepEqual(validateVideo(video), []);
  });

  it('validates image layers and rejects over-long paths', () => {
    const video = clone();
    video.scenes[0].layers[0] = { type: 'image', src: '', x: 160, y: 90, width: 100, height: 100, fit: 'stretch', radius: -2 };
    const issues = validateVideo(video);
    assert.deepEqual(issues.map((i) => i.path).sort(), [
      'scenes[0].layers[0].fit',
      'scenes[0].layers[0].radius',
      'scenes[0].layers[0].src',
    ]);
    const long = clone();
    long.scenes[0].layers[0] = { type: 'image', src: 'a'.repeat(5000), x: 160, y: 90, width: 100, height: 100 };
    assert.deepEqual(paths(long), ['scenes[0].layers[0].src']);
    const ok = clone();
    ok.scenes[0].layers[0] = { type: 'image', src: 'data:image/png;base64,AAAA', x: 160, y: 90, width: 100, height: 100, fit: 'contain', radius: 8 };
    assert.deepEqual(validateVideo(ok), []);
  });

  it('collects every issue in one pass', () => {
    const video = clone();
    video.meta.fps = -1;
    video.scenes[0].duration = -2;
    video.scenes[1].layers[0].opacity = 3;
    video.scenes[1].layers[1].type = 'video';
    assert.equal(validateVideo(video).length, 4);
  });

  it('assertValidVideo throws a ValidationError carrying all issues', () => {
    assert.throws(
      () => assertValidVideo({ meta: { width: 1, height: 1, fps: 0 }, scenes: [] }),
      (error: unknown) => {
        assert.ok(error instanceof ValidationError);
        assert.equal(error.code, 'ERR_VALIDATION');
        assert.equal(error.issues.length, 4);
        assert.match(error.message, /Invalid video definition/);
        return true;
      },
    );
    assert.doesNotThrow(() => assertValidVideo(tinyVideo()));
  });

  it('isValidVideo is a boolean guard', () => {
    assert.equal(isValidVideo(tinyVideo()), true);
    const bad: Video = { ...tinyVideo(), meta: { width: 1, height: 1, fps: 30 } };
    assert.equal(isValidVideo(bad), false);
    assert.equal(isValidVideo(null), false);
  });

  it('caps very large scene lists', () => {
    const video = clone();
    video.scenes = Array.from({ length: 201 }, (_, i) => ({ id: `s${i}`, duration: 0.1, layers: [] }));
    const issues = validateVideo(video);
    assert.ok(issues.some((i) => i.path === 'scenes' && /at most 200/.test(i.message)));
  });

  it('rejects transitions that do not fit their scenes', () => {
    const twoScenes = (first: number, second: number, transition: unknown) => ({
      meta: { width: 320, height: 180, fps: 30 },
      scenes: [
        { duration: first, layers: [] },
        { duration: second, transition, layers: [] },
      ],
    });
    // Longer than the incoming scene.
    assert.ok(paths(twoScenes(2, 0.3, { type: 'fade', duration: 0.5 })).includes('scenes[1].transition'));
    // Longer than the outgoing scene.
    assert.ok(paths(twoScenes(0.3, 2, { type: 'fade', duration: 0.5 })).includes('scenes[1].transition'));
    // Default 0.5s duration is checked too.
    assert.ok(paths(twoScenes(2, 0.3, { type: 'slide' })).includes('scenes[1].transition'));
    // A video-level default transition is checked against every scene.
    const videoDefault = {
      meta: { width: 320, height: 180, fps: 30 },
      transition: { type: 'fade', duration: 0.6 },
      scenes: [
        { duration: 1, layers: [] },
        { duration: 0.4, layers: [] },
      ],
    };
    assert.ok(paths(videoDefault).includes('scenes[1].transition'));
    // A scene-level cut overrides the video default.
    const cut = JSON.parse(JSON.stringify(videoDefault));
    cut.scenes[1].transition = { type: 'none' };
    assert.deepEqual(validateVideo(cut), []);
    // A transition that exactly fills both scenes is allowed.
    assert.deepEqual(validateVideo(twoScenes(0.5, 0.5, { type: 'fade', duration: 0.5 })), []);
  });

  it('rejects transitions that overlap each other around a scene', () => {
    const video = {
      meta: { width: 320, height: 180, fps: 30 },
      scenes: [
        { duration: 1, layers: [] },
        { duration: 1, layers: [] },
        { duration: 1, transition: { type: 'fade', duration: 0.8 }, layers: [] },
        { duration: 1, transition: { type: 'fade', duration: 0.8 }, layers: [] },
      ],
    };
    assert.ok(paths(video).includes('scenes[2].transition'));
    const roomy = JSON.parse(JSON.stringify(video));
    roomy.scenes[2].duration = 2;
    roomy.scenes[3].transition.duration = 0.4;
    roomy.scenes[3].duration = 2;
    assert.deepEqual(validateVideo(roomy), []);
  });
});
