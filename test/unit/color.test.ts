import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ColorError,
  formatColor,
  isGradient,
  isValidColor,
  mixColor,
  normalizeColor,
  paintToCss,
  parseColor,
  withAlpha,
} from '../../src/color.js';

describe('color', () => {
  it('parses 3, 6 and 8 digit hex colours', () => {
    assert.deepEqual(parseColor('#fff'), { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual(parseColor('#0a1B2c'), { r: 10, g: 27, b: 44, a: 1 });
    assert.deepEqual(parseColor('#11223380'), { r: 17, g: 34, b: 51, a: 128 / 255 });
    assert.deepEqual(parseColor('#f008'), { r: 255, g: 0, b: 0, a: 136 / 255 });
  });

  it('parses rgb() and rgba() with commas, spaces or slash syntax', () => {
    assert.deepEqual(parseColor('rgb(10, 20, 30)'), { r: 10, g: 20, b: 30, a: 1 });
    assert.deepEqual(parseColor('rgba(10,20,30,0.5)'), { r: 10, g: 20, b: 30, a: 0.5 });
    assert.deepEqual(parseColor('rgb(10 20 30 / 25%)'), { r: 10, g: 20, b: 30, a: 0.25 });
    assert.deepEqual(parseColor('rgb(100%, 0%, 50%)'), { r: 255, g: 0, b: 128, a: 1 });
  });

  it('parses hsl() and hsla()', () => {
    assert.deepEqual(parseColor('hsl(0, 100%, 50%)'), { r: 255, g: 0, b: 0, a: 1 });
    assert.deepEqual(parseColor('hsl(120 100% 50%)'), { r: 0, g: 255, b: 0, a: 1 });
    assert.deepEqual(parseColor('hsl(240, 100%, 50%)'), { r: 0, g: 0, b: 255, a: 1 });
    assert.deepEqual(parseColor('hsla(0, 0%, 100%, 0.5)'), { r: 255, g: 255, b: 255, a: 0.5 });
    assert.equal(parseColor('hsl(0.5turn 100% 50%)').r, 0);
    assert.equal(parseColor('hsl(0.5turn 100% 50%)').b, 255);
  });

  it('parses named colours case-insensitively', () => {
    assert.deepEqual(parseColor('White'), { r: 255, g: 255, b: 255, a: 1 });
    assert.deepEqual(parseColor('transparent'), { r: 0, g: 0, b: 0, a: 0 });
    assert.deepEqual(parseColor('midnightblue'), { r: 25, g: 25, b: 112, a: 1 });
  });

  it('rejects malformed colours with ColorError', () => {
    for (const bad of ['', '#12', '#ggg', '#12345', 'rgb(1,2)', 'rgb(a,b,c)', 'rgba(0,0,0,2)', 'hsl(0, abc%, 50%)', 'nope', 'rgb(1,2,3,4,5)']) {
      assert.throws(() => parseColor(bad), ColorError, `expected "${bad}" to fail`);
    }
    assert.throws(() => parseColor(42 as unknown as string), ColorError);
  });

  it('isValidColor and isValidColor guard non-strings', () => {
    assert.equal(isValidColor('#abc'), true);
    assert.equal(isValidColor('rgb(1 2 3)'), true);
    assert.equal(isValidColor('#abcde'), false);
    assert.equal(isValidColor(null), false);
    assert.equal(isValidColor({}), false);
  });

  it('formats opaque colours as rgb() and translucent colours as rgba()', () => {
    assert.equal(formatColor({ r: 10, g: 20, b: 30, a: 1 }), 'rgb(10, 20, 30)');
    assert.equal(formatColor({ r: 10.4, g: 20.6, b: 300, a: 0.5 }), 'rgba(10, 21, 255, 0.5)');
    assert.equal(formatColor({ r: -5, g: 20, b: 30, a: 2 }), 'rgb(0, 20, 30)');
  });

  it('normalizeColor converts any accepted colour to rgb()/rgba()', () => {
    assert.equal(normalizeColor('#ff0000'), 'rgb(255, 0, 0)');
    assert.equal(normalizeColor('white'), 'rgb(255, 255, 255)');
    assert.equal(normalizeColor('#00000080'), 'rgba(0, 0, 0, 0.502)');
  });

  it('mixColor interpolates channels and clamps the weight', () => {
    assert.equal(mixColor('#000000', '#ffffff', 0), 'rgb(0, 0, 0)');
    assert.equal(mixColor('#000000', '#ffffff', 1), 'rgb(255, 255, 255)');
    assert.equal(mixColor('#000000', '#ffffff', 0.5), 'rgb(128, 128, 128)');
    assert.equal(mixColor('#000000', '#ffffff', -3), 'rgb(0, 0, 0)');
    assert.equal(mixColor('#ff0000', '#0000ff', 0.25), 'rgb(191, 0, 64)');
    assert.equal(mixColor('transparent', '#ffffff', 0.5), 'rgba(128, 128, 128, 0.5)');
  });

  it('withAlpha replaces the alpha channel', () => {
    assert.equal(withAlpha('#5b8cff', 0.5), 'rgba(91, 140, 255, 0.5)');
    assert.equal(withAlpha('rgba(1, 2, 3, 0.9)', 0), 'rgba(1, 2, 3, 0)');
    assert.equal(withAlpha('#000', 5), 'rgb(0, 0, 0)');
  });

  it('paintToCss handles solid colours and gradients', () => {
    assert.equal(paintToCss('#5b8cff'), 'rgb(91, 140, 255)');
    assert.equal(
      paintToCss({
        type: 'linear',
        stops: [
          { color: '#000', at: 0 },
          { color: '#fff', at: 1 },
        ],
      }),
      'linear-gradient(180deg, rgb(0, 0, 0) 0%, rgb(255, 255, 255) 100%)',
    );
    assert.equal(
      paintToCss({
        type: 'linear',
        angle: 90,
        stops: [
          { color: '#000', at: 0.25 },
          { color: '#fff', at: 0.75 },
        ],
      }),
      'linear-gradient(90deg, rgb(0, 0, 0) 25%, rgb(255, 255, 255) 75%)',
    );
    assert.equal(
      paintToCss({
        type: 'radial',
        stops: [
          { color: '#111', at: 0 },
          { color: '#222', at: 1 },
        ],
      }),
      'radial-gradient(circle farthest-corner at 50% 50%, rgb(17, 17, 17) 0%, rgb(34, 34, 34) 100%)',
    );
    assert.equal(
      paintToCss({
        type: 'radial',
        shape: 'ellipse',
        at: '50% 42%',
        size: '75% 75%',
        stops: [
          { color: '#111', at: 0 },
          { color: '#222', at: 1 },
        ],
      }),
      'radial-gradient(ellipse 75% 75% at 50% 42%, rgb(17, 17, 17) 0%, rgb(34, 34, 34) 100%)',
    );
  });

  it('paintToCss rejects CSS injection attempts in gradient positions', () => {
    assert.throws(
      () =>
        paintToCss({
          type: 'radial',
          at: '50% 50%); background: url(evil',
          stops: [
            { color: '#000', at: 0 },
            { color: '#fff', at: 1 },
          ],
        }),
      ColorError,
    );
  });

  it('isGradient detects gradient objects', () => {
    assert.equal(isGradient({ type: 'linear', stops: [] }), true);
    assert.equal(isGradient('#fff'), false);
    assert.equal(isGradient(null), false);
    assert.equal(isGradient({}), false);
  });
});
