import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  FPS_MAX,
  FPS_MIN,
  buildTimeline,
  clampFrame,
  frameToTime,
  framesForDuration,
  resolveFrame,
  sceneStartTime,
  timeToFrame,
  type CompiledTransition,
  type TimelineSceneInput,
} from '../../src/timeline.js';

function trans(type: CompiledTransition['type'], duration: number, direction: CompiledTransition['direction'] = 'left'): CompiledTransition {
  return { type, duration, ease: 'easeInOutCubic', direction };
}

function threeScenes(): TimelineSceneInput[] {
  return [
    { id: 'title', duration: 3.6, transition: null },
    { id: 'features', duration: 4.6, transition: trans('slide', 0.6) },
    { id: 'outro', duration: 3.6, transition: trans('zoom', 0.6) },
  ];
}

describe('timeline', () => {
  it('converts between frames and time', () => {
    assert.equal(frameToTime(0, 30), 0);
    assert.equal(frameToTime(45, 30), 1.5);
    assert.equal(timeToFrame(1.5, 30), 45);
    assert.equal(timeToFrame(0.99, 30), 30);
    assert.equal(framesForDuration(1, 30), 30);
    assert.equal(framesForDuration(10.6, 30), 318);
    assert.equal(framesForDuration(0.01, 30), 1);
    assert.equal(framesForDuration(0, 30), 1);
  });

  it('exposes fps limits', () => {
    assert.equal(FPS_MIN, 1);
    assert.equal(FPS_MAX, 120);
  });

  it('builds a single-scene timeline', () => {
    const timeline = buildTimeline([{ id: 'only', duration: 2, transition: null }], 30);
    assert.equal(timeline.totalFrames, 60);
    assert.equal(timeline.duration, 2);
    assert.equal(timeline.segments.length, 1);
    assert.deepEqual(
      { start: timeline.segments[0]!.start, end: timeline.segments[0]!.end, transitionIn: timeline.segments[0]!.transitionIn },
      { start: 0, end: 2, transitionIn: null },
    );
  });

  it('overlaps transitions with the end of the previous scene', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    assert.equal(timeline.totalFrames, 318);
    assert.equal(timeline.duration, 10.6);
    assert.deepEqual(
      timeline.segments.map((s) => [s.start, s.end, s.transitionEnd]),
      [
        [0, 3.6, 0],
        [3.0, 7.6, 3.6],
        [7.0, 10.6, 7.6],
      ],
    );
    assert.equal(sceneStartTime(timeline, 0), 0);
    assert.equal(sceneStartTime(timeline, 1), 3.0);
    assert.equal(sceneStartTime(timeline, 2), 7.0);
    assert.throws(() => sceneStartTime(timeline, 3), RangeError);
  });

  it('ignores a transition on the first scene', () => {
    const timeline = buildTimeline([{ id: 'a', duration: 1, transition: trans('fade', 0.5) }], 30);
    assert.equal(timeline.segments[0]!.transitionIn, null);
    assert.equal(timeline.totalFrames, 30);
  });

  it('treats a zero-length transition as a cut', () => {
    const timeline = buildTimeline(
      [
        { id: 'a', duration: 1, transition: null },
        { id: 'b', duration: 1, transition: trans('fade', 0) },
      ],
      30,
    );
    assert.equal(timeline.segments[1]!.transitionIn, null);
    assert.equal(timeline.segments[1]!.start, 1);
    assert.equal(timeline.totalFrames, 60);
  });

  it('resolves frames inside the first scene', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    const state = resolveFrame(timeline, 15);
    assert.equal(state.frame, 15);
    assert.equal(state.time, 0.5);
    assert.equal(state.sceneIndex, 0);
    assert.equal(state.localTime, 0.5);
    assert.equal(state.fromLocalTime, null);
    assert.equal(state.transition, null);
  });

  it('resolves the first frame of a transition', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    const state = resolveFrame(timeline, 90); // t = 3.0, start of scene 1
    assert.equal(state.time, 3.0);
    assert.equal(state.sceneIndex, 1);
    assert.ok(Math.abs(state.localTime) < 1e-9);
    assert.ok(state.fromLocalTime !== null && Math.abs(state.fromLocalTime - 3.0) < 1e-9);
    assert.equal(state.transition?.type, 'slide');
    assert.equal(state.transition?.progress, 0);
    assert.equal(state.transition?.eased, 0);
    assert.equal(state.transition?.fromIndex, 0);
    assert.equal(state.transition?.toIndex, 1);
  });

  it('resolves the middle of a transition with easing applied', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    const state = resolveFrame(timeline, 99); // t = 3.3 → progress 0.5
    assert.ok(Math.abs((state.transition?.progress ?? 0) - 0.5) < 1e-9);
    assert.ok(Math.abs((state.transition?.eased ?? 0) - 0.5) < 1e-9); // easeInOutCubic(0.5) = 0.5
    assert.ok(Math.abs(state.localTime - 0.3) < 1e-9);
    assert.ok(Math.abs((state.fromLocalTime ?? 0) - 3.3) < 1e-9);
  });

  it('applies a non-symmetric easing to the transition', () => {
    const timeline = buildTimeline(
      [
        { id: 'a', duration: 1, transition: null },
        { id: 'b', duration: 1, transition: { type: 'fade', duration: 0.4, ease: 'easeInQuad', direction: 'left' } },
      ],
      30,
    );
    // Transition runs 0.6..1.0. At t = 0.8 progress is 0.5 and easeInQuad(0.5) = 0.25.
    const state = resolveFrame(timeline, 24);
    assert.ok(Math.abs((state.transition?.progress ?? -1) - 0.5) < 1e-9);
    assert.ok(Math.abs((state.transition?.eased ?? -1) - 0.25) < 1e-9);
  });

  it('drops the transition state once it has finished', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    const state = resolveFrame(timeline, 108); // t = 3.6, transitionEnd
    assert.equal(state.sceneIndex, 1);
    assert.equal(state.transition, null);
    assert.equal(state.fromLocalTime, null);
    assert.ok(Math.abs(state.localTime - 0.6) < 1e-9);
  });

  it('resolves the last frame of the last scene', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    const state = resolveFrame(timeline, 317);
    assert.equal(state.frame, 317);
    assert.equal(state.sceneIndex, 2);
    assert.ok(Math.abs(state.localTime - (317 / 30 - 7.0)) < 1e-9);
  });

  it('handles a cut between scenes without a transition', () => {
    const timeline = buildTimeline(
      [
        { id: 'a', duration: 1, transition: null },
        { id: 'b', duration: 1, transition: null },
      ],
      30,
    );
    const before = resolveFrame(timeline, 29);
    assert.equal(before.sceneIndex, 0);
    assert.ok(Math.abs(before.localTime - 29 / 30) < 1e-9);
    const at = resolveFrame(timeline, 30);
    assert.equal(at.sceneIndex, 1);
    assert.equal(at.localTime, 0);
    assert.equal(at.transition, null);
  });

  it('rejects out-of-range and non-integer frames', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    assert.throws(() => resolveFrame(timeline, -1), RangeError);
    assert.throws(() => resolveFrame(timeline, timeline.totalFrames), RangeError);
    assert.throws(() => resolveFrame(timeline, 1.5), RangeError);
    assert.throws(() => resolveFrame(timeline, Number.NaN), RangeError);
  });

  it('clampFrame keeps frames inside the timeline', () => {
    const timeline = buildTimeline(threeScenes(), 30);
    assert.equal(clampFrame(timeline, -10), 0);
    assert.equal(clampFrame(timeline, 9999), 317);
    assert.equal(clampFrame(timeline, 12.6), 13);
    assert.equal(clampFrame(timeline, Number.NaN), 0);
  });

  it('rejects invalid fps, empty scene lists and bad durations', () => {
    assert.throws(() => buildTimeline([{ id: 'a', duration: 1, transition: null }], 0), RangeError);
    assert.throws(() => buildTimeline([{ id: 'a', duration: 1, transition: null }], 121), RangeError);
    assert.throws(() => buildTimeline([{ id: 'a', duration: 1, transition: null }], Number.NaN), RangeError);
    assert.throws(() => buildTimeline([], 30), RangeError);
    assert.throws(() => buildTimeline([{ id: 'a', duration: 0, transition: null }], 30), RangeError);
    assert.throws(() => buildTimeline([{ id: 'a', duration: -1, transition: null }], 30), RangeError);
    assert.throws(() => buildTimeline([{ id: 'a', duration: Number.POSITIVE_INFINITY, transition: null }], 30), RangeError);
    assert.throws(() => buildTimeline([{ id: 'a', duration: 1, transition: null }, { id: 'b', duration: 1, transition: trans('fade', -0.2) }], 30), RangeError);
  });

  it('rejects a transition that is longer than the scene it enters', () => {
    assert.throws(
      () =>
        buildTimeline(
          [
            { id: 'a', duration: 2, transition: null },
            { id: 'b', duration: 0.4, transition: trans('fade', 0.5) },
          ],
          30,
        ),
      /longer than that scene/,
    );
  });

  it('rejects a transition that is longer than the previous scene', () => {
    assert.throws(
      () =>
        buildTimeline(
          [
            { id: 'a', duration: 0.3, transition: null },
            { id: 'b', duration: 2, transition: trans('fade', 0.5) },
          ],
          30,
        ),
      /longer than the previous scene/,
    );
  });

  it('rejects transitions that overlap each other inside one scene', () => {
    assert.throws(
      () =>
        buildTimeline(
          [
            { id: 'a', duration: 2, transition: null },
            { id: 'b', duration: 1, transition: trans('fade', 0.6) },
            { id: 'c', duration: 2, transition: trans('fade', 0.6) },
          ],
          30,
        ),
      /overlap/,
    );
  });

  it('allows back-to-back transitions that exactly fill a scene', () => {
    const timeline = buildTimeline(
      [
        { id: 'a', duration: 2, transition: null },
        { id: 'b', duration: 1, transition: trans('fade', 0.5) },
        { id: 'c', duration: 2, transition: trans('fade', 0.5) },
      ],
      30,
    );
    assert.equal(timeline.totalFrames, 120);
    assert.ok(Math.abs(timeline.segments[1]!.start - 1.5) < 1e-9);
    assert.ok(Math.abs(timeline.segments[1]!.end - 2.5) < 1e-9);
    assert.ok(Math.abs(timeline.segments[2]!.start - 2.0) < 1e-9);
    assert.ok(Math.abs(timeline.segments[2]!.end - 4.0) < 1e-9);
  });

  it('snaps the total frame count to a whole number of frames', () => {
    const timeline = buildTimeline([{ id: 'a', duration: 1.01, transition: null }], 30);
    assert.equal(timeline.totalFrames, 30);
    assert.equal(timeline.duration, 1);
    const odd = buildTimeline([{ id: 'a', duration: 1.02, transition: null }], 30);
    assert.equal(odd.totalFrames, 31);
  });
});
