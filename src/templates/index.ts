/** Built-in starter templates, available from the CLI, the API and the studio. */

import { normalizeVideo } from '../compile.js';
import type { Video } from '../types.js';
import { launchTemplate } from './launch.js';
import { socialTemplate } from './social.js';

export interface TemplateEntry {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly video: Video;
}

export interface TemplateSummary {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly scenes: number;
  readonly frames: number;
  readonly durationSeconds: number;
}

const ENTRIES: readonly TemplateEntry[] = Object.freeze([
  Object.freeze({
    name: 'launch',
    title: 'Launch video',
    description: 'Three-scene 1080p launch film: title, feature cards and a closing command.',
    video: launchTemplate,
  }),
  Object.freeze({
    name: 'social',
    title: 'Vertical social clip',
    description: '9:16 clip with a hook, three quick points and a call to action.',
    video: socialTemplate,
  }),
]);

export function getTemplate(name: string): Video | undefined {
  return ENTRIES.find((entry) => entry.name === name)?.video;
}

export function listTemplates(): TemplateSummary[] {
  return ENTRIES.map((entry) => {
    const compiled = normalizeVideo(entry.video);
    return {
      name: entry.name,
      title: entry.title,
      description: entry.description,
      width: compiled.meta.width,
      height: compiled.meta.height,
      fps: compiled.meta.fps,
      scenes: compiled.scenes.length,
      frames: compiled.timeline.totalFrames,
      durationSeconds: Math.round(compiled.timeline.duration * 1000) / 1000,
    };
  });
}

export function templateNames(): string[] {
  return ENTRIES.map((entry) => entry.name);
}

export { launchTemplate, socialTemplate };
