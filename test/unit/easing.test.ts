import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  EASING_NAMES,
  applyEasing,
  cubicBezier,
  easings,
  isEasingName,
  resolveEasing,
  type EasingName,
} from '../../src/easing.js';

const STANDARD: EasingName[] = [
  'linear',
  'easeInQuad',
  'easeOutQuad',
  'easeInOutQuad',
  'easeInCubic',
  'easeOutCubic',
  'easeInOutCubic',
  'easeInQuart',
  'easeOutQuart',
  'easeInOutQuart',
  'easeInQuint',
  'easeOutQuint',
  'easeInOutQuint',
  'easeInSine',
  'easeOutSine',
  'easeInOutSine',
  'easeInExpo',
  'easeOutExpo',
  'easeInOutExpo',
  'easeInCirc',
  'easeOutCirc',
  'easeInOutCirc',
];

const SYMMETRIC: EasingName[] = [
  'linear',
  'easeInOutQuad',
  'easeInOutCubic',
  'easeInOutQuart',
  'easeInOutQuint',
  'easeInOutSine',
  'easeInOutExpo',
  'easeInOutCirc',
  'easeInOutBack',
  'easeInOutBounce',
];

describe('easing', () => {
  it('registers every documented easing name', () => {
    assert.equal(EASING_NAMES.length, 31);
    for (const name of EASING_NAMES) assert.equal(typeof easings[name], 'function');
    assert.equal(isEasingName('easeOutCubic'), true);
    assert.equal(isEasingName('notAnEasing'), false);
    assert.equal(isEasingName(42), false);
  });

  it('starts at 0 and ends at 1 for every named easing', () => {
    for (const name of EASING_NAMES) {
      const fn = easings[name];
      assert.ok(Math.abs(fn(0)) < 1e-9, `${name}(0) = ${fn(0)}`);
      assert.ok(Math.abs(fn(1) - 1) < 1e-9, `${name}(1) = ${fn(1)}`);
    }
  });

  it('returns finite values across [0, 1] for every named easing', () => {
    for (const name of EASING_NAMES) {
      for (let i = 0; i <= 50; i += 1) {
        const v = easings[name](i / 50);
        assert.ok(Number.isFinite(v), `${name}(${i / 50}) is not finite`);
        assert.ok(v >= -1.5 && v <= 2.5, `${name}(${i / 50}) = ${v} is far outside the expected range`);
      }
    }
  });

  it('linear easing is the identity', () => {
    for (const t of [0, 0.1, 0.25, 0.5, 0.77, 1]) assert.equal(easings.linear(t), t);
  });

  it('standard (non-bounce) easings never move backwards', () => {
    for (const name of STANDARD) {
      let previous = -Infinity;
      for (let i = 0; i <= 200; i += 1) {
        const v = easings[name](i / 200);
        assert.ok(v >= previous - 1e-12, `${name} decreased at t=${i / 200}: ${v} < ${previous}`);
        previous = v;
      }
    }
  });

  it('ease-in curves start slow and ease-out curves start fast', () => {
    assert.ok(easings.easeInCubic(0.25) < 0.25);
    assert.ok(easings.easeOutCubic(0.25) > 0.25);
    assert.ok(easings.easeInExpo(0.5) < 0.05);
    assert.ok(easings.easeOutExpo(0.5) > 0.95);
  });

  it('in-out easings are symmetric around the midpoint', () => {
    for (const name of SYMMETRIC) {
      for (const t of [0.1, 0.25, 0.37, 0.5]) {
        const sum = easings[name](t) + easings[name](1 - t);
        assert.ok(Math.abs(sum - 1) < 1e-9, `${name} is not symmetric at ${t}: ${sum}`);
      }
    }
  });

  it('overshooting easings go past their end value', () => {
    assert.ok(easings.easeOutBack(0.6) > 1);
    assert.ok(easings.easeInBack(0.4) < 0);
    assert.ok(easings.easeOutElastic(0.2) > 1);
    assert.ok(easings.easeOutBounce(0.9) > easings.easeOutBounce(0.95), 'bounce easings dip on purpose');
    assert.ok(Math.max(...Array.from({ length: 101 }, (_, i) => easings.easeOutBounce(i / 100))) > 0.99);
  });

  it('cubicBezier(0, 0, 1, 1) behaves like linear', () => {
    const fn = cubicBezier(0, 0, 1, 1);
    for (const t of [0, 0.1, 0.33, 0.5, 0.9, 1]) assert.ok(Math.abs(fn(t) - t) < 1e-6, `t=${t} gave ${fn(t)}`);
  });

  it('cubicBezier matches the CSS ease curve', () => {
    const ease = cubicBezier(0.25, 0.1, 0.25, 1);
    assert.ok(Math.abs(ease(0.5) - 0.8024) < 0.002, `ease(0.5) = ${ease(0.5)}`);
    assert.ok(Math.abs(ease(0.25) - 0.4085) < 0.002, `ease(0.25) = ${ease(0.25)}`);
    assert.ok(Math.abs(ease(0.75) - 0.9605) < 0.002, `ease(0.75) = ${ease(0.75)}`);
  });

  it('cubicBezier is monotonic and clamped outside [0, 1]', () => {
    const fn = cubicBezier(0.42, 0, 0.58, 1);
    assert.equal(fn(-1), 0);
    assert.equal(fn(2), 1);
    let previous = -Infinity;
    for (let i = 0; i <= 100; i += 1) {
      const v = fn(i / 100);
      assert.ok(v >= previous - 1e-9);
      previous = v;
    }
  });

  it('cubicBezier rejects invalid control points', () => {
    assert.throws(() => cubicBezier(-0.1, 0, 0.5, 1), RangeError);
    assert.throws(() => cubicBezier(0.5, 0, 1.2, 1), RangeError);
    assert.throws(() => cubicBezier(Number.NaN, 0, 0.5, 1), RangeError);
    assert.throws(() => cubicBezier(0.5, Infinity, 0.5, 1), RangeError);
  });

  it('cubicBezier allows y values outside [0, 1] for overshoot', () => {
    const fn = cubicBezier(0.34, 1.56, 0.64, 1);
    assert.ok(fn(0.6) > 1);
    assert.ok(Math.abs(fn(0) - 0) < 1e-9);
    assert.ok(Math.abs(fn(1) - 1) < 1e-9);
  });

  it('resolveEasing returns registered functions, caches curves and rejects junk', () => {
    assert.equal(resolveEasing(undefined), easings.linear);
    assert.equal(resolveEasing('easeOutCubic'), easings.easeOutCubic);
    const a = resolveEasing([0.2, 0.8, 0.4, 1]);
    const b = resolveEasing([0.2, 0.8, 0.4, 1]);
    assert.equal(a, b);
    assert.throws(() => resolveEasing('bogus' as EasingName), RangeError);
    assert.throws(() => resolveEasing([0.1, 0.2, 0.3] as unknown as [number, number, number, number]), RangeError);
    assert.throws(() => resolveEasing('toString' as EasingName), RangeError);
  });

  it('applyEasing clamps input to [0, 1]', () => {
    assert.equal(applyEasing('easeInQuad', -0.5), 0);
    assert.equal(applyEasing('easeInQuad', 1.5), 1);
    assert.equal(applyEasing('easeInQuad', 0), 0);
    assert.equal(applyEasing('easeInQuad', 1), 1);
    assert.equal(applyEasing('easeInQuad', Number.NaN), 0);
    assert.equal(applyEasing('easeInQuad', 0.5), 0.25);
    assert.equal(applyEasing(undefined, 0.3), 0.3);
    assert.ok(Math.abs(applyEasing([0, 0, 1, 1], 0.4) - 0.4) < 1e-6);
  });
});
