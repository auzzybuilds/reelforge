/** Keyframe tracks: validation and evaluation of animatable values. */

import { applyEasing, isEasingName, type Easing } from './easing.js';
import type { ValidationIssue } from './errors.js';
import type { Animatable, Keyframe } from './types.js';

export function isKeyframeList<T>(value: Animatable<T>): value is readonly Keyframe<T>[] {
  return Array.isArray(value);
}

/** Check that a value is a usable easing: a known name or a `[x1, y1, x2, y2]` curve with x1, x2 in [0, 1]. */
export function isValidEasing(value: unknown): value is Easing {
  if (typeof value === 'string') return isEasingName(value);
  if (!Array.isArray(value) || value.length !== 4) return false;
  if (!value.every((n) => typeof n === 'number' && Number.isFinite(n))) return false;
  return value[0] >= 0 && value[0] <= 1 && value[2] >= 0 && value[2] <= 1;
}

/** Validate a numeric animatable value. Pushes issues and returns true when valid. */
export function validateNumberTrack(
  value: unknown,
  path: string,
  issues: ValidationIssue[],
  options: { min?: number; max?: number } = {},
): boolean {
  const checkValue = (v: unknown, p: string): boolean => {
    if (typeof v !== 'number' || !Number.isFinite(v)) {
      issues.push({ path: p, message: 'must be a finite number' });
      return false;
    }
    if (options.min !== undefined && v < options.min) {
      issues.push({ path: p, message: `must be at least ${options.min}` });
      return false;
    }
    if (options.max !== undefined && v > options.max) {
      issues.push({ path: p, message: `must be at most ${options.max}` });
      return false;
    }
    return true;
  };

  if (!Array.isArray(value)) return checkValue(value, path);

  if (value.length === 0) {
    issues.push({ path, message: 'keyframe list must not be empty' });
    return false;
  }
  let ok = true;
  let lastAt = -Infinity;
  value.forEach((kf: unknown, i) => {
    const p = `${path}[${i}]`;
    if (typeof kf !== 'object' || kf === null) {
      issues.push({ path: p, message: 'keyframe must be an object with `at` and `value`' });
      ok = false;
      return;
    }
    const k = kf as Record<string, unknown>;
    for (const key of Object.keys(k)) {
      if (key !== 'at' && key !== 'value' && key !== 'ease') {
        issues.push({ path: `${p}.${key}`, message: 'unknown keyframe field' });
        ok = false;
      }
    }
    if (typeof k.at !== 'number' || !Number.isFinite(k.at) || k.at < 0) {
      issues.push({ path: `${p}.at`, message: 'must be a number of seconds, 0 or greater' });
      ok = false;
    } else {
      if (k.at <= lastAt) {
        issues.push({ path: `${p}.at`, message: 'keyframe times must be strictly increasing' });
        ok = false;
      }
      lastAt = k.at;
    }
    if (k.ease !== undefined && !isValidEasing(k.ease)) {
      issues.push({ path: `${p}.ease`, message: 'must be a known easing name or [x1, y1, x2, y2]' });
      ok = false;
    }
    if (!checkValue(k.value, `${p}.value`)) ok = false;
  });
  return ok;
}

/**
 * Evaluate a numeric animatable value at scene-local time `time` (seconds).
 * Before the first keyframe the first value is used; after the last keyframe the last value is used.
 */
export function evaluateNumber(value: Animatable<number>, time: number): number {
  if (typeof value === 'number') return value;
  const frames = value;
  if (frames.length === 0) throw new RangeError('Cannot evaluate an empty keyframe list');
  const first = frames[0]!;
  if (time <= first.at) return first.value;
  const last = frames[frames.length - 1]!;
  if (time >= last.at) return last.value;

  // Binary search for the segment that contains `time`.
  let lo = 0;
  let hi = frames.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (frames[mid]!.at <= time) lo = mid;
    else hi = mid;
  }
  const a = frames[lo]!;
  const b = frames[hi]!;
  const span = b.at - a.at;
  const t = span <= 0 ? 1 : (time - a.at) / span;
  return a.value + (b.value - a.value) * applyEasing(a.ease, t);
}

/** Check that a keyframe list is sorted and has no duplicate times. Used by the runtime plan and tests. */
export function isSortedKeyframes<T>(frames: readonly Keyframe<T>[]): boolean {
  for (let i = 1; i < frames.length; i += 1) {
    if (!(frames[i]!.at > frames[i - 1]!.at)) return false;
  }
  return true;
}
