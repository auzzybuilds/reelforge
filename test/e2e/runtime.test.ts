/// <reference lib="dom" />
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Page } from 'playwright-core';
import { BrowserPool, type BrowserLease } from '../../src/browser/pool.js';
import { RUNTIME_SOURCE, STAGE_CSS } from '../../src/browser/runtime.js';
import { compileVideo, type CompiledVideo } from '../../src/compile.js';
import { EASING_NAMES, applyEasing } from '../../src/easing.js';
import { resolveFrame } from '../../src/timeline.js';
import { evaluateNumber } from '../../src/tracks.js';
import type { Animatable, Video } from '../../src/types.js';
import { tinyVideo } from '../helpers.js';

const PAGE_HTML = `<!doctype html><html><head><meta charset="utf-8"><style>${STAGE_CSS}</style></head><body></body></html>`;

async function openRuntimePage(lease: BrowserLease, width: number, height: number): Promise<Page> {
  const page = await lease.newPage({ width, height });
  await page.setContent(PAGE_HTML, { waitUntil: 'load' });
  await page.addScriptTag({ content: RUNTIME_SOURCE });
  return page;
}

async function initRuntime(page: Page, video: CompiledVideo, output: { width: number; height: number } | null = null): Promise<any> {
  return page.evaluate(
    ({ v, o }) => (globalThis as any).__reelforge.init(v, o),
    { v: video, o: output },
  );
}

async function paint(page: Page, frame: number): Promise<any> {
  return page.evaluate((f) => (globalThis as any).__reelforge.paint(f), frame);
}

function sceneHtml(page: Page): Promise<string> {
  return page.evaluate(() => (document.getElementById('rf-stage') as HTMLElement).outerHTML);
}

function layerInfo(page: Page): Promise<any[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('#rf-stage .rf-layer')).map((el) => {
      const s = (el as HTMLElement).style;
      return {
        left: s.left,
        top: s.top,
        opacity: s.opacity,
        transform: s.transform,
        zIndex: s.zIndex,
        text: el.textContent,
        childCount: el.children.length,
      };
    }),
  );
}

function sceneStyles(page: Page): Promise<any[]> {
  return page.evaluate(() =>
    Array.from(document.querySelectorAll('#rf-stage > .rf-scene')).map((el) => {
      const s = (el as HTMLElement).style;
      return { opacity: s.opacity, transform: s.transform, clipPath: s.clipPath, background: s.background, dataScene: (el as HTMLElement).dataset.scene };
    }),
  );
}

describe('browser runtime', () => {
  let pool: BrowserPool;
  let lease: BrowserLease;
  let tiny: CompiledVideo;

  before(async () => {
    pool = new BrowserPool({ size: 1 });
    lease = await pool.acquire();
    tiny = await compileVideo(tinyVideo());
  });

  after(async () => {
    await lease.release();
    await pool.close();
  });

  it('reports the same timeline metadata as the TypeScript code', async () => {
    const page = await openRuntimePage(lease, 320, 180);
    const info = await initRuntime(page, tiny);
    assert.deepEqual(info, { totalFrames: 36, fps: 30, width: 320, height: 180 });
    assert.equal(await page.evaluate(() => (globalThis as any).__reelforge.version), 1);
  });

  it('matches every named easing and a bezier curve with the TypeScript implementation', async () => {
    const page = await openRuntimePage(lease, 320, 180);
    await initRuntime(page, tiny);
    const samples = [0, 0.1, 0.25, 0.4, 0.5, 0.63, 0.75, 0.9, 1];
    for (const name of EASING_NAMES) {
      for (const t of samples) {
        const runtime = (await page.evaluate(([n, x]) => (globalThis as any).__reelforge.evaluate(n, x), [name, t])) as number;
        const expected = applyEasing(name, t);
        assert.ok(Math.abs(runtime - expected) < 1e-9, `${name}(${t}): runtime ${runtime} vs ts ${expected}`);
      }
    }
    for (const t of [0.05, 0.3, 0.5, 0.77, 0.95]) {
      const runtime = (await page.evaluate((x) => (globalThis as any).__reelforge.evaluate([0.25, 0.1, 0.25, 1], x), t)) as number;
      const expected = applyEasing([0.25, 0.1, 0.25, 1], t);
      assert.ok(Math.abs(runtime - expected) < 1e-7, `bezier(${t}): runtime ${runtime} vs ts ${expected}`);
    }
    const names = (await page.evaluate(() => (globalThis as any).__reelforge.easingNames)) as string[];
    assert.deepEqual([...names].sort(), [...EASING_NAMES].sort());
  });

  it('resolves every frame exactly like resolveFrame in TypeScript', async () => {
    const page = await openRuntimePage(lease, 320, 180);
    await initRuntime(page, tiny);
    for (let frame = 0; frame < tiny.timeline.totalFrames; frame += 1) {
      const runtime = (await page.evaluate((f) => (globalThis as any).__reelforge.plan(f), frame)) as any;
      const expected = resolveFrame(tiny.timeline, frame);
      assert.equal(runtime.frame, expected.frame);
      assert.equal(runtime.sceneIndex, expected.sceneIndex, `scene at frame ${frame}`);
      assert.ok(Math.abs(runtime.localTime - expected.localTime) < 1e-9, `localTime at frame ${frame}`);
      if (expected.transition === null) {
        assert.equal(runtime.transition, null, `transition at frame ${frame}`);
        assert.equal(runtime.fromLocalTime, null);
      } else {
        assert.ok(runtime.transition, `expected a transition at frame ${frame}`);
        assert.equal(runtime.transition.type, expected.transition.type);
        assert.equal(runtime.transition.direction, expected.transition.direction);
        assert.equal(runtime.transition.fromIndex, expected.transition.fromIndex);
        assert.equal(runtime.transition.toIndex, expected.transition.toIndex);
        assert.ok(Math.abs(runtime.transition.progress - expected.transition.progress) < 1e-9);
        assert.ok(Math.abs(runtime.transition.eased - expected.transition.eased) < 1e-9);
        assert.ok(Math.abs(runtime.fromLocalTime - (expected.fromLocalTime ?? 0)) < 1e-9);
      }
    }
  });

  it('paints a single scene outside transitions and blends two scenes inside one', async () => {
    const page = await openRuntimePage(lease, 320, 180);
    await initRuntime(page, tiny);

    const single = await paint(page, 9);
    assert.equal(single.sceneIndex, 0);
    assert.equal(single.transition, null);
    assert.equal((await sceneStyles(page)).length, 1);
    assert.equal(single.layers, 2);

    // Frames 18..23 are the 0.2s fade (t = 0.6 .. 0.8); frame 21 is the midpoint.
    const mid = await paint(page, 21);
    assert.equal(mid.sceneIndex, 1);
    assert.equal(mid.transition.type, 'fade');
    assert.ok(Math.abs(mid.transition.progress - 0.5) < 1e-9);
    const scenes = await sceneStyles(page);
    assert.equal(scenes.length, 2);
    assert.equal(scenes[0]!.dataScene, '0');
    assert.equal(scenes[1]!.dataScene, '1');
    assert.equal(scenes[1]!.opacity, '0.5');
    // The outgoing scene shows layer state at its own local time.
    const info = await layerInfo(page);
    assert.ok(info.some((l) => l.text === 'ONE'));
    assert.ok(info.some((l) => l.text === 'TWO'));

    const after = await paint(page, 24); // t = 0.8, transition finished
    assert.equal(after.transition, null);
    assert.equal((await sceneStyles(page)).length, 1);
    assert.equal((await layerInfo(page)).some((l) => l.text === 'ONE'), false);
  });

  it('applies keyframe tracks, enter presets and layer transforms', async () => {
    const page = await openRuntimePage(lease, 320, 180);
    await initRuntime(page, tiny);
    const rectTrack: Animatable<number> = [
      { at: 0, value: 60, ease: 'easeOutCubic' },
      { at: 0.8, value: 260 },
    ];
    const expectedLeft = evaluateNumber(rectTrack, 0.3);
    await paint(page, 9); // t = 0.3
    const info9 = await layerInfo(page);
    const rect9 = info9.find((l) => l.text === '');
    assert.ok(rect9);
    assert.ok(Math.abs(Number.parseFloat(rect9.left) - expectedLeft) < 0.001, `${rect9.left} vs ${expectedLeft}px`);
    assert.equal(rect9.top, '90px');
    assert.equal(rect9.opacity, '1');
    assert.match(rect9.transform, /translate\(-50%, -50%\) rotate\(0deg\) scale\(1\)/);
    assert.equal(rect9.zIndex, '1000000');

    // At t = 0 the entering title has opacity 0, so only the rectangle is painted.
    await paint(page, 0);
    assert.equal((await layerInfo(page)).length, 1);

    // At t = 0.1 (frame 3) the zoomIn enter is at progress 0.4 of 0.25s.
    await paint(page, 3);
    const e = applyEasing('easeOutCubic', 0.4);
    const title = (await layerInfo(page)).find((l) => l.text === 'ONE');
    assert.ok(title, 'title should be visible at frame 3');
    assert.ok(Math.abs(Number(title.opacity) - e) < 0.001, `opacity ${title.opacity} vs ${e}`);
    const scale = 1 - 0.2 * (1 - e);
    assert.match(title.transform, new RegExp(`scale\\(${scale.toFixed(4).replace(/0+$/, '').replace(/\\.$/, '')}`), title.transform);

    // After the enter finishes the title is fully opaque.
    await paint(page, 12);
    const settled = (await layerInfo(page)).find((l) => l.text === 'ONE');
    assert.equal(settled.opacity, '1');
    const rotationOf = (transform: string): number => {
      const match = /rotate\((-?[\d.eE+-]+)deg\)/.exec(transform);
      assert.ok(match, `no rotate() in ${transform}`);
      return Number(match[1]);
    };
    // The second scene's title rotates through its keyframes (-6° → +6° over 0.6s).
    // Scene two starts at t = 0.6, so frame 27 (t = 0.9) is its midpoint: 0°.
    await paint(page, 27);
    const two = (await layerInfo(page)).find((l) => l.text === 'TWO');
    assert.ok(Math.abs(rotationOf(two.transform)) < 1e-9, two.transform);
    // Frame 30 (local t = 0.4 of 0.6) is 75% through the rotation: +3°.
    await paint(page, 30);
    const later = (await layerInfo(page)).find((l) => l.text === 'TWO');
    assert.ok(Math.abs(rotationOf(later.transform) - 3) < 1e-9, later.transform);
  });

  it('renders every shape kind, gradient text, shadows, rotation and images', async () => {
    const png =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const video: Video = {
      meta: { name: 'shapes', width: 800, height: 600, fps: 30 },
      scenes: [
        {
          id: 'all',
          duration: 1,
          background: { type: 'radial', stops: [{ color: '#111111', at: 0 }, { color: '#000000', at: 1 }] },
          layers: [
            { id: 'rect', type: 'shape', shape: 'rect', x: 100, y: 100, width: 80, height: 60, radius: 12, fill: '#ff0000', stroke: '#ffffff', strokeWidth: 3 },
            { id: 'circle', type: 'shape', shape: 'circle', x: 250, y: 100, width: 80, fill: '#00ff00' },
            { id: 'ring', type: 'shape', shape: 'ring', x: 400, y: 100, width: 80, ringWidth: 6, fill: '#0000ff' },
            { id: 'triangle', type: 'shape', shape: 'triangle', x: 550, y: 100, width: 80, fill: '#ffff00' },
            { id: 'line', type: 'shape', shape: 'line', x: 700, y: 100, width: 100, height: 8, fill: '#ff00ff', rotate: 30 },
            {
              id: 'gradient',
              type: 'text',
              text: 'Gradient',
              x: 300,
              y: 300,
              fontSize: 64,
              fontWeight: 800,
              letterSpacing: 2,
              paint: { type: 'linear', angle: 90, stops: [{ color: '#ffffff', at: 0 }, { color: '#5b8cff', at: 1 }] },
              shadow: { color: 'rgba(0, 0, 0, 0.5)', blur: 12, x: 2, y: 4 },
              stroke: { color: '#000000', width: 1 },
            },
            { id: 'image', type: 'image', src: png, x: 650, y: 420, width: 120, height: 90, fit: 'contain', radius: 8 },
            { id: 'blended', type: 'shape', shape: 'rect', x: 100, y: 420, width: 60, height: 60, fill: '#ffffff', blend: 'screen', blur: 4, opacity: 0.5 },
            {
              id: 'mover',
              type: 'shape',
              shape: 'circle',
              x: [{ at: 0, value: 100 }, { at: 1, value: 700, ease: 'easeInOutQuad' }],
              y: 540,
              width: 40,
              height: 40,
              fill: '#ffffff',
              exit: { type: 'fade', duration: 0.2 },
            },
          ],
        },
      ],
    };
    const compiled = await compileVideo(video);
    const page = await openRuntimePage(lease, 800, 600);
    await initRuntime(page, compiled);
    const result = await paint(page, 15); // t = 0.5
    assert.equal(result.layers, 9, 'no layer has fully exited yet');

    const dom = await page.evaluate(() => {
      const root = document.getElementById('rf-stage') as HTMLElement;
      const layers = Array.from(root.querySelectorAll('.rf-scene > *')) as HTMLElement[];
      const img = root.querySelector('img') as HTMLImageElement | null;
      const scene = root.querySelector(':scope > .rf-scene') as HTMLElement;
      return {
        count: layers.length,
        layers: layers.map(function (el) {
          const s = el.style;
          return {
            width: s.width,
            height: s.height,
            background: s.background,
            border: s.border,
            borderRadius: s.borderRadius,
            clipPath: s.clipPath,
            mixBlendMode: s.mixBlendMode,
            filter: s.filter,
            opacity: s.opacity,
            transform: s.transform,
            left: s.left,
            webkitTextFillColor: s.webkitTextFillColor,
            backgroundImage: s.backgroundImage,
            backgroundClip: s.backgroundClip,
            webkitTextStroke: s.webkitTextStroke,
            textShadow: s.textShadow,
            fontSize: s.fontSize,
            fontWeight: s.fontWeight,
            letterSpacing: s.letterSpacing,
            fontFamily: s.fontFamily,
          };
        }),
        sceneBackground: scene.style.background,
        img: img
          ? {
              src: img.src,
              fit: img.style.objectFit,
              complete: img.complete,
              naturalWidth: img.naturalWidth,
              wrapWidth: (img.parentElement as HTMLElement).style.width,
              wrapHeight: (img.parentElement as HTMLElement).style.height,
              wrapRadius: (img.parentElement as HTMLElement).style.borderRadius,
            }
          : null,
        stageBackground: root.style.background,
      };
    });

    assert.equal(dom.count, 9);
    // rect
    assert.equal(dom.layers[0]!.width, '80px');
    assert.equal(dom.layers[0]!.height, '60px');
    assert.equal(dom.layers[0]!.borderRadius, '12px');
    assert.match(dom.layers[0]!.border, /^3px solid (rgb\(255, 255, 255\)|#ffffff)$/);
    assert.equal(dom.layers[0]!.background, 'rgb(255, 0, 0)');
    // circle
    assert.equal(dom.layers[1]!.borderRadius, '50%');
    assert.equal(dom.layers[1]!.width, '80px');
    assert.equal(dom.layers[1]!.height, '80px');
    assert.equal(dom.layers[1]!.background, 'rgb(0, 255, 0)');
    // ring
    assert.match(dom.layers[2]!.border, /^6px solid (rgb\(0, 0, 255\)|#0000ff)$/);
    assert.equal(dom.layers[2]!.borderRadius, '50%');
    // triangle
    assert.equal(dom.layers[3]!.clipPath, 'polygon(50% 0%, 100% 100%, 0% 100%)');
    assert.equal(dom.layers[3]!.height, '40px');
    assert.equal(dom.layers[3]!.background, 'rgb(255, 255, 0)');
    // line
    assert.equal(dom.layers[4]!.width, '100px');
    assert.equal(dom.layers[4]!.height, '8px');
    assert.equal(dom.layers[4]!.borderRadius, '4px');
    assert.match(dom.layers[4]!.transform, /rotate\(30deg\)/);
    // gradient text
    assert.match(dom.layers[5]!.backgroundImage, /linear-gradient\(90deg, rgb\(255, 255, 255\) 0%, rgb\(91, 140, 255\) 100%\)/);
    assert.equal(dom.layers[5]!.backgroundClip, 'text');
    assert.equal(dom.layers[5]!.webkitTextFillColor, 'transparent');
    assert.equal(dom.layers[5]!.fontSize, '64px');
    assert.equal(dom.layers[5]!.fontWeight, '800');
    assert.equal(dom.layers[5]!.letterSpacing, '2px');
    assert.match(dom.layers[5]!.fontFamily, /Inter/);
    assert.match(dom.layers[5]!.textShadow, /2px 4px 12px/);
    assert.match(dom.layers[5]!.webkitTextStroke, /1px.*(000000|0, 0, 0)/);
    // image wrapper and loaded <img>
    assert.ok(dom.img, 'image layer should contain an <img>');
    assert.equal(dom.img!.src, png);
    assert.equal(dom.img!.fit, 'contain');
    assert.equal(dom.img!.complete, true);
    assert.equal(dom.img!.naturalWidth, 1);
    assert.equal(dom.img!.wrapWidth, '120px');
    assert.equal(dom.img!.wrapHeight, '90px');
    assert.equal(dom.img!.wrapRadius, '8px');
    assert.equal(dom.layers[6]!.mixBlendMode, '');
    // blend + blur + opacity
    assert.equal(dom.layers[7]!.mixBlendMode, 'screen');
    assert.equal(dom.layers[7]!.filter, 'blur(4px)');
    assert.equal(dom.layers[7]!.opacity, '0.5');
    // keyframed mover at t=0.5 has moved to 100 + 600 * easeInOutQuad(0.5) = 400
    assert.ok(Math.abs(Number.parseFloat(dom.layers[8]!.left) - 400) < 0.001);
    // scene and stage backgrounds
    assert.match(dom.sceneBackground, /radial-gradient/);
    assert.equal(dom.stageBackground, 'rgb(0, 0, 0)');

    // Near the end of the scene the mover's exit fade is almost complete.
    await paint(page, 29);
    const exiting = (await layerInfo(page)).find((l) => Math.abs(Number(l.opacity) - 1) > 0.001 && l.left !== '');
    assert.ok(exiting, 'the mover should be fading out near the end');
    assert.ok(Number(exiting.opacity) < 0.6);
  });

  it('applies slide, wipe and zoom transitions', async () => {
    const make = (type: 'slide' | 'wipe' | 'zoom', direction: 'left' | 'right' | 'up' | 'down'): Video => ({
      meta: { name: type, width: 400, height: 200, fps: 30 },
      scenes: [
        { id: 'a', duration: 1, background: '#ff0000', layers: [] },
        { id: 'b', duration: 1, transition: { type, duration: 0.4, direction, ease: 'linear' }, background: '#0000ff', layers: [] },
      ],
    });
    const page = await openRuntimePage(lease, 400, 200);

    // Slide left: transition runs t = 0.6 .. 1.0; frame 24 is t = 0.8 (halfway).
    await initRuntime(page, await compileVideo(make('slide', 'left')));
    await paint(page, 24);
    let scenes = await sceneStyles(page);
    assert.equal(scenes.length, 2);
    assert.equal(scenes[0]!.transform, 'translate(-200px, 0px)');
    assert.equal(scenes[1]!.transform, 'translate(200px, 0px)');

    await initRuntime(page, await compileVideo(make('slide', 'up')));
    await paint(page, 24);
    scenes = await sceneStyles(page);
    assert.equal(scenes[0]!.transform, 'translate(0px, -100px)');
    assert.equal(scenes[1]!.transform, 'translate(0px, 100px)');

    // Wipe left reveals the new scene from the right edge: at half, the left 200px are clipped.
    await initRuntime(page, await compileVideo(make('wipe', 'left')));
    await paint(page, 24);
    scenes = await sceneStyles(page);
    assert.equal(scenes[1]!.clipPath, 'inset(0px 0px 0px 200px)');

    await initRuntime(page, await compileVideo(make('wipe', 'down')));
    await paint(page, 24);
    scenes = await sceneStyles(page);
    assert.equal(scenes[1]!.clipPath, 'inset(0px 0px 100px)');

    await initRuntime(page, await compileVideo(make('zoom', 'left')));
    await paint(page, 24);
    scenes = await sceneStyles(page);
    assert.equal(scenes[1]!.opacity, '0.5');
    assert.equal(scenes[1]!.transform, 'scale(1.04)');
    assert.equal(scenes[0]!.opacity, '0.5');
    assert.equal(scenes[0]!.transform, 'scale(1.025)');
  });

  it('scales the stage to an output size override and screenshots at that size', async () => {
    const page = await openRuntimePage(lease, 640, 360);
    await initRuntime(page, tiny, { width: 640, height: 360 });
    await paint(page, 9);
    const stage = await page.evaluate(() => {
      const el = document.getElementById('rf-stage') as HTMLElement;
      return { transform: el.style.transform, transformOrigin: el.style.transformOrigin, width: el.style.width, height: el.style.height };
    });
    assert.deepEqual(stage, { transform: 'scale(2, 2)', transformOrigin: '0px 0px', width: '320px', height: '180px' });
    const shot = await page.screenshot({ type: 'png' });
    assert.equal(shot.readUInt32BE(16), 640);
    assert.equal(shot.readUInt32BE(20), 360);
  });

  it('produces identical HTML and pixels for repeated paints of the same frame', async () => {
    const page = await openRuntimePage(lease, 320, 180);
    await initRuntime(page, tiny);
    await paint(page, 9);
    const htmlA = await sceneHtml(page);
    const shotA = await page.screenshot({ type: 'png' });
    await paint(page, 21); // a different frame in between
    await paint(page, 9);
    const htmlB = await sceneHtml(page);
    const shotB = await page.screenshot({ type: 'png' });
    assert.equal(htmlA, htmlB);
    assert.ok(shotA.equals(shotB), 'the same frame must produce the same PNG bytes');

    // A fresh page (fresh browser context) yields the same pixels too.
    const second = await lease.newPage({ width: 320, height: 180 });
    await second.close().catch(() => undefined);
    const page2 = await openRuntimePage(lease, 320, 180);
    await initRuntime(page2, tiny);
    await paint(page2, 9);
    const shotC = await page2.screenshot({ type: 'png' });
    assert.ok(shotA.equals(shotC), 'a fresh page must produce identical pixels for the same frame');
    await page2.close();
  });

  it('fails clearly before init and when an image cannot be loaded', async () => {
    const page = await openRuntimePage(lease, 320, 180);
    await assert.rejects(
      () => page.evaluate(() => (globalThis as any).__reelforge.paint(0)),
      /not initialised/,
    );
    const badImage: Video = {
      meta: { name: 'bad-image', width: 320, height: 180, fps: 30 },
      scenes: [{ duration: 0.2, layers: [{ type: 'image', src: 'http://127.0.0.1:1/missing.png', x: 160, y: 90, width: 50, height: 50 }] }],
    };
    const compiled = await compileVideo(badImage);
    await assert.rejects(() => initRuntime(page, compiled), /Failed to load image/);
  });
});
