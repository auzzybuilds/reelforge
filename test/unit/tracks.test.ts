import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ValidationIssue } from '../../src/errors.js';
import { evaluateNumber, isKeyframeList, isSortedKeyframes, isValidEasing, validateNumberTrack } from '../../src/tracks.js';

function issuesFor(value: unknown, options?: { min?: number; max?: number }): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  validateNumberTrack(value, 'prop', issues, options);
  return issues;
}

describe('tracks', () => {
  it('evaluates constant values', () => {
    assert.equal(evaluateNumber(42, 0), 42);
    assert.equal(evaluateNumber(-3.5, 999), -3.5);
  });

  it('interpolates linearly between keyframes', () => {
    const track = [
      { at: 0, value: 0 },
      { at: 2, value: 100 },
    ];
    assert.equal(evaluateNumber(track, 0), 0);
    assert.equal(evaluateNumber(track, 0.5), 25);
    assert.equal(evaluateNumber(track, 1), 50);
    assert.equal(evaluateNumber(track, 2), 100);
  });

  it('clamps before the first and after the last keyframe', () => {
    const track = [
      { at: 1, value: 10 },
      { at: 2, value: 20 },
    ];
    assert.equal(evaluateNumber(track, 0), 10);
    assert.equal(evaluateNumber(track, -5), 10);
    assert.equal(evaluateNumber(track, 1), 10);
    assert.equal(evaluateNumber(track, 5), 20);
  });

  it('applies the easing of the starting keyframe to each segment', () => {
    const track = [
      { at: 0, value: 0, ease: 'easeInQuad' as const },
      { at: 1, value: 100 },
    ];
    assert.equal(evaluateNumber(track, 0.5), 25);
    const cubic = [
      { at: 0, value: 0, ease: 'easeOutCubic' as const },
      { at: 1, value: 8 },
    ];
    assert.equal(evaluateNumber(cubic, 0.5), 7);
  });

  it('supports three or more keyframes with different easings', () => {
    const track = [
      { at: 0, value: 0 },
      { at: 1, value: 10, ease: 'linear' as const },
      { at: 2, value: 0 },
      { at: 4, value: 40 },
    ];
    assert.equal(evaluateNumber(track, 0.5), 5);
    assert.equal(evaluateNumber(track, 1.5), 5);
    assert.equal(evaluateNumber(track, 3), 20);
  });

  it('returns the keyframe value exactly at a keyframe time', () => {
    const track = [
      { at: 0, value: 5 },
      { at: 0.5, value: 11, ease: 'easeInOutBack' as const },
      { at: 1.25, value: -3 },
    ];
    assert.equal(evaluateNumber(track, 0), 5);
    assert.equal(evaluateNumber(track, 0.5), 11);
    assert.equal(evaluateNumber(track, 1.25), -3);
  });

  it('handles a single-keyframe list as a constant', () => {
    assert.equal(evaluateNumber([{ at: 3, value: 7 }], 0), 7);
    assert.equal(evaluateNumber([{ at: 3, value: 7 }], 10), 7);
  });

  it('rejects an empty keyframe list at evaluation time', () => {
    assert.throws(() => evaluateNumber([], 0), RangeError);
  });

  it('isKeyframeList and isSortedKeyframes report structure', () => {
    assert.equal(isKeyframeList(3), false);
    assert.equal(isKeyframeList([{ at: 0, value: 1 }]), true);
    assert.equal(isSortedKeyframes([{ at: 0, value: 1 }, { at: 1, value: 2 }]), true);
    assert.equal(isSortedKeyframes([{ at: 1, value: 1 }, { at: 1, value: 2 }]), false);
    assert.equal(isSortedKeyframes([{ at: 2, value: 1 }, { at: 1, value: 2 }]), false);
  });

  it('validateNumberTrack accepts constants and valid keyframe lists', () => {
    assert.deepEqual(issuesFor(5), []);
    assert.deepEqual(issuesFor(0.5, { min: 0, max: 1 }), []);
    assert.deepEqual(
      issuesFor([
        { at: 0, value: 0, ease: 'easeOutCubic' },
        { at: 1.5, value: 10, ease: [0.2, 0.8, 0.4, 1] },
      ]),
      [],
    );
  });

  it('validateNumberTrack reports range, type and structure problems', () => {
    assert.equal(issuesFor('5')[0]?.message, 'must be a finite number');
    assert.equal(issuesFor(Number.NaN)[0]?.message, 'must be a finite number');
    assert.equal(issuesFor(-1, { min: 0 })[0]?.message, 'must be at least 0');
    assert.equal(issuesFor(2, { max: 1 })[0]?.message, 'must be at most 1');
    assert.equal(issuesFor([])[0]?.message, 'keyframe list must not be empty');
    assert.equal(issuesFor([null])[0]?.message, 'keyframe must be an object with `at` and `value`');
    assert.equal(issuesFor([{ at: -1, value: 0 }]).length, 1);
    assert.equal(issuesFor([{ at: '0', value: 0 }]).length, 1);
    assert.equal(issuesFor([{ at: 0, value: 'x' }])[0]?.path, 'prop[0].value');
  });

  it('validateNumberTrack requires strictly increasing keyframe times', () => {
    const duplicate = issuesFor([
      { at: 1, value: 0 },
      { at: 1, value: 5 },
    ]);
    assert.equal(duplicate.length, 1);
    assert.equal(duplicate[0]?.message, 'keyframe times must be strictly increasing');
    const backwards = issuesFor([
      { at: 2, value: 0 },
      { at: 1, value: 5 },
    ]);
    assert.equal(backwards[0]?.path, 'prop[1].at');
  });

  it('validateNumberTrack rejects bad easings and unknown keyframe fields', () => {
    assert.equal(issuesFor([{ at: 0, value: 0, ease: 'nope' }])[0]?.path, 'prop[0].ease');
    assert.equal(issuesFor([{ at: 0, value: 0, ease: [2, 0, 0.5, 1] }])[0]?.path, 'prop[0].ease');
    assert.equal(issuesFor([{ at: 0, value: 0, easing: 'linear' }])[0]?.message, 'unknown keyframe field');
    assert.equal(issuesFor([{ at: 0, value: 0, ease: [0.1, 0.2, 0.3] }])[0]?.path, 'prop[0].ease');
  });

  it('isValidEasing accepts names and cubic-bezier tuples only', () => {
    assert.equal(isValidEasing('linear'), true);
    assert.equal(isValidEasing([0, 0, 1, 1]), true);
    assert.equal(isValidEasing([0.5, -2, 0.5, 3]), true);
    assert.equal(isValidEasing([-0.1, 0, 0.5, 1]), false);
    assert.equal(isValidEasing([0.5, 0, 1.1, 1]), false);
    assert.equal(isValidEasing([0.5, 0, 0.5, Number.NaN]), false);
    assert.equal(isValidEasing([0.5, 0, 0.5]), false);
    assert.equal(isValidEasing(['0.5', 0, 0.5, 1]), false);
    assert.equal(isValidEasing(''), false);
    assert.equal(isValidEasing(7), false);
  });
});
