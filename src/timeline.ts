/**
 * Timeline math. Pure functions shared by the renderer, the job runner and the tests.
 *
 * A timeline is built from scene durations and the transition into each scene. A transition of
 * length `d` into scene B overlaps the last `d` seconds of scene A with the first `d` seconds of
 * scene B, so the total length is `sum(durations) - sum(transition durations)`.
 */

import { applyEasing, type Easing } from './easing.js';
import type { Direction, TransitionType } from './types.js';

export const FPS_MIN = 1;
export const FPS_MAX = 120;
const EPS = 1e-9;

export interface CompiledTransition {
  readonly type: TransitionType;
  readonly duration: number;
  readonly ease: Easing;
  readonly direction: Direction;
}

export interface TimelineSceneInput {
  readonly id: string;
  readonly duration: number;
  /** Transition into this scene. Ignored for the first scene. */
  readonly transition: CompiledTransition | null;
}

export interface TimelineSegment {
  readonly index: number;
  readonly id: string;
  /** Global start time in seconds. */
  readonly start: number;
  /** Global end time in seconds. */
  readonly end: number;
  readonly duration: number;
  /** Transition into this scene, or null when this scene enters without a transition. */
  readonly transitionIn: CompiledTransition | null;
  /** Global time when the incoming transition is complete. Equals `start` when there is no transition. */
  readonly transitionEnd: number;
}

export interface Timeline {
  readonly fps: number;
  readonly totalFrames: number;
  /** Exact duration of the rendered output: `totalFrames / fps`. */
  readonly duration: number;
  readonly segments: readonly TimelineSegment[];
}

export interface TransitionState {
  readonly fromIndex: number;
  readonly toIndex: number;
  /** Linear progress from 0 to 1. */
  readonly progress: number;
  /** Progress after the transition easing is applied. */
  readonly eased: number;
  readonly type: TransitionType;
  readonly direction: Direction;
}

export interface FrameState {
  readonly frame: number;
  /** Global time in seconds: `frame / fps`. */
  readonly time: number;
  /** Index of the scene that is drawn on top (the incoming scene during a transition). */
  readonly sceneIndex: number;
  /** Scene-local time of the top scene, in seconds. */
  readonly localTime: number;
  /** Scene-local time of the previous scene while a transition runs, otherwise null. */
  readonly fromLocalTime: number | null;
  readonly transition: TransitionState | null;
}

/** Convert a frame index to its presentation time in seconds. */
export function frameToTime(frame: number, fps: number): number {
  return frame / fps;
}

/** Convert a time in seconds to the nearest frame index. */
export function timeToFrame(time: number, fps: number): number {
  return Math.round(time * fps);
}

/** Total frames for a duration at a given fps. Always at least one frame. */
export function framesForDuration(duration: number, fps: number): number {
  return Math.max(1, Math.round(duration * fps));
}

/**
 * Build a timeline from scenes. Throws RangeError when the input is inconsistent
 * (bad fps, non-positive duration, or transitions that overlap each other inside a scene).
 */
export function buildTimeline(scenes: readonly TimelineSceneInput[], fps: number): Timeline {
  if (!Number.isFinite(fps) || fps < FPS_MIN || fps > FPS_MAX) {
    throw new RangeError(`fps must be between ${FPS_MIN} and ${FPS_MAX}`);
  }
  if (scenes.length === 0) throw new RangeError('A timeline needs at least one scene');

  const durations = scenes.map((s, i) => {
    if (!Number.isFinite(s.duration) || s.duration <= 0) {
      throw new RangeError(`Scene ${i} duration must be a positive number of seconds`);
    }
    return s.duration;
  });

  const transitionLengths = scenes.map((s, i) => {
    if (i === 0 || !s.transition || s.transition.type === 'none') return 0;
    const d = s.transition.duration;
    if (!Number.isFinite(d) || d < 0) throw new RangeError(`Scene ${i} transition duration must be >= 0`);
    return d;
  });

  for (let i = 1; i < scenes.length; i += 1) {
    const d = transitionLengths[i]!;
    if (d <= EPS) continue;
    if (d > durations[i]! + EPS) {
      throw new RangeError(`Transition into scene ${i} (${d}s) is longer than that scene (${durations[i]}s)`);
    }
    if (d > durations[i - 1]! + EPS) {
      throw new RangeError(`Transition into scene ${i} (${d}s) is longer than the previous scene (${durations[i - 1]}s)`);
    }
    const next = i + 1 < scenes.length ? transitionLengths[i + 1]! : 0;
    if (d + next > durations[i]! + EPS) {
      throw new RangeError(
        `Transitions around scene ${i} overlap: ${d}s in + ${next}s out is longer than the scene (${durations[i]}s)`,
      );
    }
  }
  const segments: TimelineSegment[] = [];
  let cursor = 0;
  for (let i = 0; i < scenes.length; i += 1) {
    const tDur = transitionLengths[i]!;
    const start = i === 0 ? 0 : cursor - tDur;
    const end = start + durations[i]!;
    const transitionIn = tDur > EPS && scenes[i]!.transition ? scenes[i]!.transition : null;
    segments.push({
      index: i,
      id: scenes[i]!.id,
      start,
      end,
      duration: durations[i]!,
      transitionIn,
      transitionEnd: start + (transitionIn ? tDur : 0),
    });
    cursor = end;
  }

  const rawTotal = cursor;
  const totalFrames = framesForDuration(rawTotal, fps);
  return {
    fps,
    totalFrames,
    duration: totalFrames / fps,
    segments,
  };
}

/** Return the scene that owns global time `time` (the topmost scene when transitions overlap). */
function findSegment(timeline: Timeline, time: number): TimelineSegment {
  const segs = timeline.segments;
  for (let i = segs.length - 1; i >= 0; i -= 1) {
    if (time >= segs[i]!.start - EPS) return segs[i]!;
  }
  return segs[0]!;
}

/**
 * Resolve a global frame index into scene-local times and transition state.
 * Throws RangeError when `frame` is not an integer in `[0, totalFrames - 1]`.
 */
export function resolveFrame(timeline: Timeline, frame: number): FrameState {
  if (!Number.isInteger(frame) || frame < 0 || frame >= timeline.totalFrames) {
    throw new RangeError(`Frame ${frame} is out of range 0..${timeline.totalFrames - 1}`);
  }
  const time = frameToTime(frame, timeline.fps);
  const seg = findSegment(timeline, time);
  let transition: TransitionState | null = null;
  let fromLocalTime: number | null = null;

  const incoming = seg.transitionIn;
  if (incoming && seg.index > 0 && time < seg.transitionEnd - EPS) {
    const progress = Math.min(1, Math.max(0, (time - seg.start) / incoming.duration));
    transition = {
      fromIndex: seg.index - 1,
      toIndex: seg.index,
      progress,
      eased: applyEasing(incoming.ease, progress),
      type: incoming.type,
      direction: incoming.direction,
    };
    fromLocalTime = time - timeline.segments[seg.index - 1]!.start;
  }

  return {
    frame,
    time,
    sceneIndex: seg.index,
    localTime: time - seg.start,
    fromLocalTime,
    transition,
  };
}

/** Global start time of a scene, in seconds. */
export function sceneStartTime(timeline: Timeline, sceneIndex: number): number {
  const seg = timeline.segments[sceneIndex];
  if (!seg) throw new RangeError(`No scene at index ${sceneIndex}`);
  return seg.start;
}

/** Clamp a frame index to the valid range. */
export function clampFrame(timeline: Timeline, frame: number): number {
  if (!Number.isFinite(frame)) return 0;
  return Math.min(timeline.totalFrames - 1, Math.max(0, Math.round(frame)));
}
