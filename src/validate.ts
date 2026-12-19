/** Structural validation for video definitions. Collects every issue instead of failing on the first one. */

import { isValidColor, isGradient, paintToCss } from './color.js';
import { ValidationError, type ValidationIssue } from './errors.js';
import { FPS_MAX, FPS_MIN } from './timeline.js';
import { isValidEasing, validateNumberTrack } from './tracks.js';
import type { Video } from './types.js';

export const LIMITS = Object.freeze({
  maxScenes: 200,
  maxLayersPerScene: 300,
  maxTextLength: 4000,
  maxDimension: 7680,
  minDimension: 16,
  maxImageBytes: 20 * 1024 * 1024,
  maxStops: 16,
});

const LAYER_BASE_KEYS = ['id', 'type', 'x', 'y', 'from', 'to', 'opacity', 'scale', 'rotate', 'enter', 'exit', 'blend', 'blur', 'z'];
const TEXT_KEYS = [
  ...LAYER_BASE_KEYS,
  'text',
  'fontSize',
  'fontFamily',
  'fontWeight',
  'fontStyle',
  'lineHeight',
  'letterSpacing',
  'align',
  'width',
  'color',
  'paint',
  'stroke',
  'shadow',
  'textTransform',
];
const SHAPE_KEYS = [...LAYER_BASE_KEYS, 'shape', 'width', 'height', 'radius', 'fill', 'stroke', 'strokeWidth', 'ringWidth'];
const IMAGE_KEYS = [...LAYER_BASE_KEYS, 'src', 'width', 'height', 'fit', 'radius'];
const ENTER_EXIT_TYPES = ['fade', 'slideUp', 'slideDown', 'slideLeft', 'slideRight', 'zoomIn', 'zoomOut'];
const BLEND_MODES = ['normal', 'screen', 'overlay', 'multiply', 'lighten', 'difference'];
const SHAPES = ['rect', 'circle', 'ring', 'triangle', 'line'];
const TRANSITION_TYPES = ['none', 'fade', 'slide', 'wipe', 'zoom'];
const DIRECTIONS = ['left', 'right', 'up', 'down'];
const IMAGE_FITS = ['cover', 'contain', 'fill'];

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function validateVideo(input: unknown): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const add = (path: string, message: string): void => {
    issues.push({ path, message });
  };
  const checkKeys = (obj: Record<string, unknown>, allowed: readonly string[], path: string): void => {
    for (const key of Object.keys(obj)) {
      if (!allowed.includes(key)) add(path ? `${path}.${key}` : key, 'unknown field');
    }
  };

  const checkPaint = (value: unknown, path: string, optional = false): void => {
    if (value === null || value === undefined) {
      if (!optional) add(path, 'must be a colour or a gradient');
      return;
    }
    if (typeof value === 'string') {
      if (!isValidColor(value)) add(path, `invalid colour "${value}"`);
      return;
    }
    if (!isGradient(value)) {
      add(path, 'must be a colour string or a gradient object');
      return;
    }
    const g = value as unknown as Record<string, unknown>;
    if (g.type !== 'linear' && g.type !== 'radial') {
      add(`${path}.type`, 'must be "linear" or "radial"');
      return;
    }
    checkKeys(g, g.type === 'linear' ? ['type', 'angle', 'stops'] : ['type', 'shape', 'at', 'size', 'stops'], path);
    if (g.type === 'linear' && g.angle !== undefined && !isFiniteNumber(g.angle)) {
      add(`${path}.angle`, 'must be a finite number of degrees');
    }
    if (g.type === 'radial') {
      if (g.shape !== undefined && g.shape !== 'circle' && g.shape !== 'ellipse') {
        add(`${path}.shape`, 'must be "circle" or "ellipse"');
      }
      for (const key of ['at', 'size'] as const) {
        if (g[key] !== undefined && (typeof g[key] !== 'string' || !/^[0-9a-zA-Z.%+\- ]+$/.test(g[key]))) {
          add(`${path}.${key}`, 'must be a CSS position or extent made of letters, digits, %, dots, +, - and spaces');
        }
      }
    }
    if (!Array.isArray(g.stops) || g.stops.length < 2) {
      add(`${path}.stops`, 'must contain at least 2 colour stops');
      return;
    }
    if (g.stops.length > LIMITS.maxStops) add(`${path}.stops`, `must contain at most ${LIMITS.maxStops} colour stops`);
    let lastAt = -Infinity;
    g.stops.forEach((stop: unknown, i: number) => {
      const p = `${path}.stops[${i}]`;
      if (!isObj(stop)) {
        add(p, 'stop must be an object with `color` and `at`');
        return;
      }
      checkKeys(stop, ['color', 'at'], p);
      if (typeof stop.color !== 'string' || !isValidColor(stop.color)) add(`${p}.color`, 'must be a valid colour');
      if (!isFiniteNumber(stop.at) || stop.at < 0 || stop.at > 1) {
        add(`${p}.at`, 'must be a number between 0 and 1');
      } else {
        if (stop.at < lastAt) add(`${p}.at`, 'stops must be ordered by `at`');
        lastAt = stop.at;
      }
    });
    // Catch anything the runtime would reject later (for example bad extent keywords).
    if (issues.every((i) => !i.path.startsWith(path))) {
      try {
        paintToCss(value);
      } catch (error) {
        add(path, error instanceof Error ? error.message : 'invalid gradient');
      }
    }
  };

  const checkTransition = (value: unknown, path: string): void => {
    if (!isObj(value)) {
      add(path, 'must be a transition object');
      return;
    }
    checkKeys(value, ['type', 'duration', 'ease', 'direction'], path);
    if (typeof value.type !== 'string' || !TRANSITION_TYPES.includes(value.type)) {
      add(`${path}.type`, `must be one of ${TRANSITION_TYPES.join(', ')}`);
    }
    if (value.duration !== undefined && (!isFiniteNumber(value.duration) || value.duration < 0)) {
      add(`${path}.duration`, 'must be a number of seconds, 0 or greater');
    }
    if (value.ease !== undefined && !isValidEasing(value.ease)) {
      add(`${path}.ease`, 'must be a known easing name or [x1, y1, x2, y2]');
    }
    if (value.direction !== undefined && (typeof value.direction !== 'string' || !DIRECTIONS.includes(value.direction))) {
      add(`${path}.direction`, `must be one of ${DIRECTIONS.join(', ')}`);
    }
  };

  const checkEnterExit = (value: unknown, path: string): void => {
    if (!isObj(value)) {
      add(path, 'must be an object with `type` and `duration`');
      return;
    }
    checkKeys(value, ['type', 'duration', 'ease', 'delay', 'distance'], path);
    if (typeof value.type !== 'string' || !ENTER_EXIT_TYPES.includes(value.type)) {
      add(`${path}.type`, `must be one of ${ENTER_EXIT_TYPES.join(', ')}`);
    }
    if (!isFiniteNumber(value.duration) || value.duration <= 0) add(`${path}.duration`, 'must be a positive number of seconds');
    if (value.ease !== undefined && !isValidEasing(value.ease)) {
      add(`${path}.ease`, 'must be a known easing name or [x1, y1, x2, y2]');
    }
    if (value.delay !== undefined && (!isFiniteNumber(value.delay) || value.delay < 0)) {
      add(`${path}.delay`, 'must be a number of seconds, 0 or greater');
    }
    if (value.distance !== undefined && (!isFiniteNumber(value.distance) || value.distance < 0)) {
      add(`${path}.distance`, 'must be a non-negative number of pixels');
    }
  };

  const checkShadow = (value: unknown, path: string): void => {
    if (!isObj(value)) {
      add(path, 'must be an object');
      return;
    }
    checkKeys(value, ['color', 'blur', 'x', 'y'], path);
    if (value.color !== undefined && (typeof value.color !== 'string' || !isValidColor(value.color))) {
      add(`${path}.color`, 'must be a valid colour');
    }
    for (const key of ['blur', 'x', 'y'] as const) {
      if (value[key] !== undefined && !isFiniteNumber(value[key])) add(`${path}.${key}`, 'must be a finite number');
    }
    if (isFiniteNumber(value.blur) && value.blur < 0) add(`${path}.blur`, 'must be 0 or greater');
  };

  const checkLayer = (layer: unknown, path: string, sceneDuration: number | null): void => {
    if (!isObj(layer)) {
      add(path, 'must be a layer object');
      return;
    }
    const type = layer.type;
    if (type === 'text') checkKeys(layer, TEXT_KEYS, path);
    else if (type === 'shape') checkKeys(layer, SHAPE_KEYS, path);
    else if (type === 'image') checkKeys(layer, IMAGE_KEYS, path);
    else {
      add(`${path}.type`, 'must be "text", "shape" or "image"');
      return;
    }

    if (layer.id !== undefined && (typeof layer.id !== 'string' || layer.id.length === 0 || layer.id.length > 120)) {
      add(`${path}.id`, 'must be a non-empty string of at most 120 characters');
    }
    validateNumberTrack(layer.x, `${path}.x`, issues);
    validateNumberTrack(layer.y, `${path}.y`, issues);
    if (layer.from !== undefined && (!isFiniteNumber(layer.from) || layer.from < 0)) {
      add(`${path}.from`, 'must be a number of seconds, 0 or greater');
    }
    if (layer.to !== undefined && (!isFiniteNumber(layer.to) || layer.to <= 0)) {
      add(`${path}.to`, 'must be a positive number of seconds');
    }
    if (isFiniteNumber(layer.from) && isFiniteNumber(layer.to) && layer.to <= layer.from) {
      add(`${path}.to`, 'must be greater than `from`');
    }
    if (layer.from !== undefined && isFiniteNumber(layer.from) && sceneDuration !== null && layer.from >= sceneDuration) {
      add(`${path}.from`, `must be less than the scene duration (${sceneDuration}s), otherwise the layer never shows`);
    }
    if (layer.opacity !== undefined) validateNumberTrack(layer.opacity, `${path}.opacity`, issues, { min: 0, max: 1 });
    if (layer.scale !== undefined) validateNumberTrack(layer.scale, `${path}.scale`, issues, { min: 0 });
    if (layer.rotate !== undefined) validateNumberTrack(layer.rotate, `${path}.rotate`, issues);
    if (layer.enter !== undefined) checkEnterExit(layer.enter, `${path}.enter`);
    if (layer.exit !== undefined) checkEnterExit(layer.exit, `${path}.exit`);
    if (layer.blend !== undefined && (typeof layer.blend !== 'string' || !BLEND_MODES.includes(layer.blend))) {
      add(`${path}.blend`, `must be one of ${BLEND_MODES.join(', ')}`);
    }
    if (layer.blur !== undefined && (!isFiniteNumber(layer.blur) || layer.blur < 0)) {
      add(`${path}.blur`, 'must be 0 or greater');
    }
    if (layer.z !== undefined && !isFiniteNumber(layer.z)) add(`${path}.z`, 'must be a finite number');

    if (type === 'text') {
      if (typeof layer.text !== 'string' || layer.text.trim().length === 0) {
        add(`${path}.text`, 'must be a non-empty string');
      } else if (layer.text.length > LIMITS.maxTextLength) {
        add(`${path}.text`, `must be at most ${LIMITS.maxTextLength} characters`);
      }
      if (layer.fontSize !== undefined && (!isFiniteNumber(layer.fontSize) || layer.fontSize <= 0 || layer.fontSize > 1000)) {
        add(`${path}.fontSize`, 'must be a number between 0 and 1000');
      }
      if (
        layer.fontFamily !== undefined &&
        (typeof layer.fontFamily !== 'string' || layer.fontFamily.length === 0 || /[;{}<>]/.test(layer.fontFamily))
      ) {
        add(`${path}.fontFamily`, 'must be a CSS font family string without ; { } < >');
      }
      if (
        layer.fontWeight !== undefined &&
        (!isFiniteNumber(layer.fontWeight) || layer.fontWeight < 100 || layer.fontWeight > 900)
      ) {
        add(`${path}.fontWeight`, 'must be a number between 100 and 900');
      }
      if (layer.fontStyle !== undefined && layer.fontStyle !== 'normal' && layer.fontStyle !== 'italic') {
        add(`${path}.fontStyle`, 'must be "normal" or "italic"');
      }
      if (layer.lineHeight !== undefined && (!isFiniteNumber(layer.lineHeight) || layer.lineHeight <= 0 || layer.lineHeight > 10)) {
        add(`${path}.lineHeight`, 'must be a number between 0 and 10');
      }
      if (layer.letterSpacing !== undefined && !isFiniteNumber(layer.letterSpacing)) {
        add(`${path}.letterSpacing`, 'must be a finite number of pixels');
      }
      if (layer.align !== undefined && layer.align !== 'left' && layer.align !== 'center' && layer.align !== 'right') {
        add(`${path}.align`, 'must be "left", "center" or "right"');
      }
      if (layer.width !== undefined && (!isFiniteNumber(layer.width) || layer.width <= 0)) {
        add(`${path}.width`, 'must be a positive number of pixels');
      }
      if (layer.color !== undefined && (typeof layer.color !== 'string' || !isValidColor(layer.color))) {
        add(`${path}.color`, 'must be a valid colour');
      }
      if (layer.paint !== undefined) checkPaint(layer.paint, `${path}.paint`);
      if (layer.stroke !== undefined) {
        if (!isObj(layer.stroke)) add(`${path}.stroke`, 'must be an object with `color` and `width`');
        else {
          checkKeys(layer.stroke, ['color', 'width'], `${path}.stroke`);
          if (typeof layer.stroke.color !== 'string' || !isValidColor(layer.stroke.color)) {
            add(`${path}.stroke.color`, 'must be a valid colour');
          }
          if (!isFiniteNumber(layer.stroke.width) || layer.stroke.width <= 0 || layer.stroke.width > 200) {
            add(`${path}.stroke.width`, 'must be a number between 0 and 200');
          }
        }
      }
      if (layer.shadow !== undefined) checkShadow(layer.shadow, `${path}.shadow`);
      if (
        layer.textTransform !== undefined &&
        layer.textTransform !== 'none' &&
        layer.textTransform !== 'uppercase' &&
        layer.textTransform !== 'lowercase'
      ) {
        add(`${path}.textTransform`, 'must be "none", "uppercase" or "lowercase"');
      }
    }

    if (type === 'shape') {
      if (typeof layer.shape !== 'string' || !SHAPES.includes(layer.shape)) {
        add(`${path}.shape`, `must be one of ${SHAPES.join(', ')}`);
      }
      if (!isFiniteNumber(layer.width) || layer.width <= 0 || layer.width > 20000) {
        add(`${path}.width`, 'must be a positive number of pixels, at most 20000');
      }
      if (layer.height !== undefined && (!isFiniteNumber(layer.height) || layer.height <= 0 || layer.height > 20000)) {
        add(`${path}.height`, 'must be a positive number of pixels, at most 20000');
      }
      if (layer.radius !== undefined && (!isFiniteNumber(layer.radius) || layer.radius < 0)) {
        add(`${path}.radius`, 'must be 0 or greater');
      }
      if (layer.fill !== undefined) checkPaint(layer.fill, `${path}.fill`, true);
      if (layer.stroke !== undefined && layer.stroke !== null) {
        if (typeof layer.stroke !== 'string' || !isValidColor(layer.stroke)) add(`${path}.stroke`, 'must be a valid colour or null');
      }
      if (layer.strokeWidth !== undefined && (!isFiniteNumber(layer.strokeWidth) || layer.strokeWidth < 0 || layer.strokeWidth > 2000)) {
        add(`${path}.strokeWidth`, 'must be a number between 0 and 2000');
      }
      if (layer.ringWidth !== undefined && (!isFiniteNumber(layer.ringWidth) || layer.ringWidth <= 0)) {
        add(`${path}.ringWidth`, 'must be a positive number of pixels');
      }
      if (layer.shape === 'ring' && isFiniteNumber(layer.ringWidth) && isFiniteNumber(layer.width) && layer.ringWidth * 2 >= layer.width) {
        add(`${path}.ringWidth`, 'must be less than half of `width`');
      }
    }

    if (type === 'image') {
      const isData = typeof layer.src === 'string' && layer.src.startsWith('data:');
      if (typeof layer.src !== 'string' || layer.src.trim().length === 0 || layer.src.includes('\0')) {
        add(`${path}.src`, 'must be a non-empty image path, URL or data URL');
      } else if (!isData && layer.src.length > 4096) {
        add(`${path}.src`, 'path or URL is too long (use a data URL for embedded images)');
      }
      if (!isFiniteNumber(layer.width) || layer.width <= 0 || layer.width > 20000) {
        add(`${path}.width`, 'must be a positive number of pixels, at most 20000');
      }
      if (!isFiniteNumber(layer.height) || layer.height <= 0 || layer.height > 20000) {
        add(`${path}.height`, 'must be a positive number of pixels, at most 20000');
      }
      if (layer.fit !== undefined && (typeof layer.fit !== 'string' || !IMAGE_FITS.includes(layer.fit))) {
        add(`${path}.fit`, `must be one of ${IMAGE_FITS.join(', ')}`);
      }
      if (layer.radius !== undefined && (!isFiniteNumber(layer.radius) || layer.radius < 0)) {
        add(`${path}.radius`, 'must be 0 or greater');
      }
    }
  };

  if (!isObj(input)) {
    add('', 'video must be an object with `meta` and `scenes`');
    return issues;
  }
  checkKeys(input, ['meta', 'background', 'transition', 'scenes'], '');

  if (!isObj(input.meta)) {
    add('meta', 'must be an object with `width`, `height` and `fps`');
  } else {
    const meta = input.meta;
    checkKeys(meta, ['name', 'width', 'height', 'fps'], 'meta');
    for (const key of ['width', 'height'] as const) {
      const v = meta[key];
      if (!isFiniteNumber(v) || !Number.isInteger(v) || v < LIMITS.minDimension || v > LIMITS.maxDimension) {
        add(`meta.${key}`, `must be an even integer between ${LIMITS.minDimension} and ${LIMITS.maxDimension}`);
      } else if (v % 2 !== 0) {
        add(`meta.${key}`, 'must be even (H.264 with yuv420p needs even dimensions)');
      }
    }
    if (!isFiniteNumber(meta.fps) || meta.fps < FPS_MIN || meta.fps > FPS_MAX) {
      add('meta.fps', `must be a number between ${FPS_MIN} and ${FPS_MAX}`);
    }
    if (meta.name !== undefined && (typeof meta.name !== 'string' || meta.name.length > 120)) {
      add('meta.name', 'must be a string of at most 120 characters');
    }
  }

  if (input.background !== undefined) checkPaint(input.background, 'background');
  if (input.transition !== undefined) checkTransition(input.transition, 'transition');

  if (!Array.isArray(input.scenes) || input.scenes.length === 0) {
    add('scenes', 'must be a non-empty array of scenes');
  } else if (input.scenes.length > LIMITS.maxScenes) {
    add('scenes', `must contain at most ${LIMITS.maxScenes} scenes`);
  } else {
    input.scenes.forEach((scene: unknown, i: number) => {
      const p = `scenes[${i}]`;
      if (!isObj(scene)) {
        add(p, 'must be a scene object');
        return;
      }
      checkKeys(scene, ['id', 'duration', 'background', 'transition', 'layers'], p);
      if (scene.id !== undefined && (typeof scene.id !== 'string' || scene.id.length === 0 || scene.id.length > 120)) {
        add(`${p}.id`, 'must be a non-empty string of at most 120 characters');
      }
      const durationOk = isFiniteNumber(scene.duration) && scene.duration > 0;
      if (!durationOk) add(`${p}.duration`, 'must be a positive number of seconds');
      if (scene.background !== undefined) checkPaint(scene.background, `${p}.background`, true);
      if (scene.transition !== undefined) checkTransition(scene.transition, `${p}.transition`);
      if (!Array.isArray(scene.layers)) {
        add(`${p}.layers`, 'must be an array of layers');
      } else {
        if (scene.layers.length > LIMITS.maxLayersPerScene) {
          add(`${p}.layers`, `must contain at most ${LIMITS.maxLayersPerScene} layers`);
        }
        const sceneDuration = durationOk ? (scene.duration as number) : null;
        scene.layers.forEach((layer: unknown, j: number) => checkLayer(layer, `${p}.layers[${j}]`, sceneDuration));
      }
    });
    checkTransitionFit(input, add);
  }

  return issues;
}

/**
 * Transitions overlap the previous scene, so their length must fit inside the incoming and the
 * outgoing scene, and two transitions around the same scene must not overlap each other.
 * These checks mirror buildTimeline so an invalid definition is reported as a ValidationError
 * with the offending path, never as an internal RangeError.
 */
function checkTransitionFit(input: Record<string, unknown>, add: (path: string, message: string) => void): void {
  const scenes = input.scenes as unknown[];
  if (scenes.length < 2) return;
  const defaultTransition = isObj(input.transition) ? input.transition : null;
  const lengthFor = (index: number): number => {
    const scene = scenes[index];
    if (!isObj(scene)) return 0;
    const t = scene.transition !== undefined ? (isObj(scene.transition) ? scene.transition : null) : defaultTransition;
    if (!t || typeof t.type !== 'string' || t.type === 'none' || !TRANSITION_TYPES.includes(t.type)) return 0;
    if (t.duration === undefined) return 0.5;
    return isFiniteNumber(t.duration) && t.duration >= 0 ? t.duration : 0;
  };
  const lengths = scenes.map((_, index) => (index === 0 ? 0 : lengthFor(index)));
  const durationOf = (index: number): number | null => {
    const scene = scenes[index];
    return isObj(scene) && isFiniteNumber(scene.duration) && scene.duration > 0 ? scene.duration : null;
  };
  const eps = 1e-9;
  for (let i = 1; i < scenes.length; i += 1) {
    const d = lengths[i]!;
    if (d <= eps) continue;
    const current = durationOf(i);
    const previous = durationOf(i - 1);
    if (current !== null && d > current + eps) {
      add(`scenes[${i}].transition`, `duration ${d}s is longer than this scene (${current}s)`);
    }
    if (previous !== null && d > previous + eps) {
      add(`scenes[${i}].transition`, `duration ${d}s is longer than the previous scene (${previous}s)`);
    }
    const next = lengths[i + 1] ?? 0;
    if (current !== null && d + next > current + eps) {
      add(
        `scenes[${i}].transition`,
        `transitions around this scene overlap: ${d}s in + ${next}s out is longer than the scene (${current}s)`,
      );
    }
  }
}

/** Validate and throw a `ValidationError` with all issues when the input is not a valid video. */
export function assertValidVideo(input: unknown): asserts input is Video {
  const issues = validateVideo(input);
  if (issues.length > 0) throw new ValidationError(issues);
}

/** Type guard: true when `input` is a valid video definition. */
export function isValidVideo(input: unknown): input is Video {
  return validateVideo(input).length === 0;
}
