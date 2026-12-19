/**
 * Compile a validated `Video` into a `CompiledVideo`: defaults filled in, transitions resolved,
 * timeline built, and image files inlined as data URLs so a render frame never depends on the
 * file system or the network.
 */

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { isGradient, type Paint } from './color.js';
import { ValidationError, type ValidationIssue } from './errors.js';
import { buildTimeline, type CompiledTransition, type Timeline } from './timeline.js';
import type { ImageLayer, Layer, Scene, TransitionSpec, Video } from './types.js';
import { LIMITS, validateVideo } from './validate.js';

export interface CompiledScene {
  readonly id: string;
  readonly duration: number;
  readonly background: Paint | null;
  /** Transition into this scene. Null for the first scene and for cuts. */
  readonly transition: CompiledTransition | null;
  readonly layers: readonly Layer[];
}

export interface CompiledVideo {
  readonly meta: { readonly name: string; readonly width: number; readonly height: number; readonly fps: number };
  readonly background: Paint;
  readonly scenes: readonly CompiledScene[];
  readonly timeline: Timeline;
}

export interface CompileOptions {
  /** Directory used to resolve relative image paths. Defaults to `process.cwd()`. */
  readonly baseDir?: string;
  /** Allow http(s) image URLs. Local files are always inlined. Defaults to true. */
  readonly allowRemoteImages?: boolean;
  /** Maximum size in bytes for one inlined image file. Defaults to 20 MiB. */
  readonly maxImageBytes?: number;
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};

export function defaultTransitionDuration(type: TransitionSpec['type']): number {
  return type === 'none' ? 0 : 0.5;
}

function compileTransition(spec: TransitionSpec | undefined): CompiledTransition | null {
  if (!spec || spec.type === 'none') return null;
  return {
    type: spec.type,
    duration: spec.duration ?? defaultTransitionDuration(spec.type),
    ease: spec.ease ?? 'easeInOutCubic',
    direction: spec.direction ?? 'left',
  };
}

/** Fill defaults and build the timeline for an already validated video. Synchronous. */
export function normalizeVideo(video: Video): CompiledVideo {
  const scenes: CompiledScene[] = video.scenes.map((scene: Scene, index: number) => {
    const incoming = index === 0 ? undefined : (scene.transition ?? video.transition);
    const transition = index === 0 ? null : compileTransition(incoming);
    return {
      id: scene.id ?? `scene-${index + 1}`,
      duration: scene.duration,
      background: scene.background ?? null,
      transition: transition && transition.duration > 0 ? transition : null,
      layers: scene.layers,
    };
  });

  const timeline = buildTimeline(
    scenes.map((s) => ({ id: s.id, duration: s.duration, transition: s.transition })),
    video.meta.fps,
  );

  return {
    meta: {
      name: video.meta.name ?? 'untitled',
      width: video.meta.width,
      height: video.meta.height,
      fps: video.meta.fps,
    },
    background: video.background ?? '#000000',
    scenes,
    timeline,
  };
}

function isRemote(src: string): boolean {
  return /^https?:\/\//i.test(src);
}

async function inlineImage(
  src: string,
  baseDir: string,
  options: Required<Pick<CompileOptions, 'allowRemoteImages' | 'maxImageBytes'>>,
): Promise<string> {
  if (src.startsWith('data:')) return src;
  if (isRemote(src)) {
    if (!options.allowRemoteImages) throw new Error('remote image URLs are disabled');
    return src;
  }
  const filePath = path.resolve(baseDir, src);
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error('not a regular file');
  if (info.size > options.maxImageBytes) {
    throw new Error(`image is ${info.size} bytes, the limit is ${options.maxImageBytes} bytes`);
  }
  const mime = MIME_BY_EXT[path.extname(filePath).toLowerCase()];
  if (!mime) throw new Error(`unsupported image type "${path.extname(filePath) || '(none)'}"`);
  const data = await readFile(filePath);
  return `data:${mime};base64,${data.toString('base64')}`;
}

/** Validate, fill defaults, inline images and build the render timeline. */
export async function compileVideo(input: unknown, options: CompileOptions = {}): Promise<CompiledVideo> {
  const issues = validateVideo(input);
  if (issues.length > 0) throw new ValidationError(issues);

  const video = input as Video;
  const compiled = normalizeVideo(video);
  const baseDir = options.baseDir ?? process.cwd();
  const resolveOptions = {
    allowRemoteImages: options.allowRemoteImages ?? true,
    maxImageBytes: options.maxImageBytes ?? LIMITS.maxImageBytes,
  };

  const cache = new Map<string, string>();
  const imageIssues: ValidationIssue[] = [];
  const scenes: CompiledScene[] = [];

  for (let i = 0; i < compiled.scenes.length; i += 1) {
    const scene = compiled.scenes[i]!;
    const layers: Layer[] = [];
    for (let j = 0; j < scene.layers.length; j += 1) {
      const layer = scene.layers[j]!;
      if (layer.type !== 'image') {
        layers.push(layer);
        continue;
      }
      const image = layer as ImageLayer;
      let resolved = cache.get(image.src);
      if (resolved === undefined) {
        try {
          resolved = await inlineImage(image.src, baseDir, resolveOptions);
          cache.set(image.src, resolved);
        } catch (error) {
          imageIssues.push({
            path: `scenes[${i}].layers[${j}].src`,
            message: `cannot load image "${image.src}": ${error instanceof Error ? error.message : String(error)}`,
          });
          layers.push(layer);
          continue;
        }
      }
      layers.push({ ...image, src: resolved });
    }
    scenes.push({ ...scene, layers });
  }

  if (imageIssues.length > 0) throw new ValidationError(imageIssues);
  return { ...compiled, scenes };
}

/** True when a value is a compiled video (used to accept plain `Video` objects in the service API). */
export function isVideoDefinition(value: unknown): value is Video {
  return typeof value === 'object' && value !== null && 'meta' in value && 'scenes' in value && !('timeline' in value);
}

export { isGradient };
