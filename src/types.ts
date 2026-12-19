/**
 * Scene definition types. A `Video` is plain data: a timeline of scenes, each with
 * layers (text, shapes, images) animated with keyframes and enter/exit presets.
 */

import type { Gradient, GradientStop, LinearGradient, Paint, RadialGradient, RGBA } from './color.js';
import type { Easing, EasingName } from './easing.js';

export type { Easing, EasingName, Gradient, GradientStop, LinearGradient, Paint, RadialGradient, RGBA };

/** A single keyframe. `at` is in seconds on the scene-local timeline. The ease applies from this keyframe to the next one. */
export interface Keyframe<T> {
  readonly at: number;
  readonly value: T;
  readonly ease?: Easing;
}

/** A value that is either constant or animated through keyframes. */
export type Animatable<T> = T | readonly Keyframe<T>[];

export type EnterExitType = 'fade' | 'slideUp' | 'slideDown' | 'slideLeft' | 'slideRight' | 'zoomIn' | 'zoomOut';

/** An enter or exit animation. `duration` is in seconds. */
export interface EnterExit {
  readonly type: EnterExitType;
  readonly duration: number;
  readonly ease?: Easing;
  /** Seconds to wait before this animation starts (relative to the layer's start for enter, or its end for exit). */
  readonly delay?: number;
  /** Travel distance in pixels for the slide presets. Defaults to 80. */
  readonly distance?: number;
}

export type LayerBlendMode = 'normal' | 'screen' | 'overlay' | 'multiply' | 'lighten' | 'difference';

export interface Shadow {
  readonly color?: string;
  readonly blur?: number;
  readonly x?: number;
  readonly y?: number;
}

export interface Stroke {
  readonly color: string;
  readonly width: number;
}

export interface LayerBase {
  /** Optional stable name. Useful in debug output and error messages. */
  readonly id?: string;
  /** Centre of the layer in pixels, measured from the top-left of the frame. Animatable. */
  readonly x: Animatable<number>;
  /** Centre of the layer in pixels, measured from the top-left of the frame. Animatable. */
  readonly y: Animatable<number>;
  /** Seconds from the start of the scene when the layer appears. Defaults to 0. */
  readonly from?: number;
  /** Seconds from the start of the scene when the layer disappears. Defaults to the scene duration. */
  readonly to?: number;
  /** 0 to 1. Multiplies with enter and exit fades. Animatable. */
  readonly opacity?: Animatable<number>;
  /** Scale factor. 1 is the authored size. Animatable. */
  readonly scale?: Animatable<number>;
  /** Rotation in degrees, clockwise. Animatable. */
  readonly rotate?: Animatable<number>;
  /** Enter animation, relative to `from`. */
  readonly enter?: EnterExit;
  /** Exit animation, relative to `to`. */
  readonly exit?: EnterExit;
  /** CSS blend mode applied to the layer. Defaults to `normal`. */
  readonly blend?: LayerBlendMode;
  /** Gaussian blur in pixels, applied to the layer. Defaults to 0. */
  readonly blur?: number;
  /** Stacking order. Higher numbers draw on top. Layers with equal `z` keep their list order. Defaults to 0. */
  readonly z?: number;
}

export interface TextLayer extends LayerBase {
  readonly type: 'text';
  /** Text content. Use `\n` for hard line breaks. */
  readonly text: string;
  /** Font size in pixels. Defaults to 72. */
  readonly fontSize?: number;
  /** CSS font family list. Defaults to a portable sans-serif stack. */
  readonly fontFamily?: string;
  /** Numeric font weight from 100 to 900. Defaults to 600. */
  readonly fontWeight?: number;
  readonly fontStyle?: 'normal' | 'italic';
  /** Line height multiplier. Defaults to 1.15. */
  readonly lineHeight?: number;
  /** Extra space between characters in pixels. Defaults to 0. */
  readonly letterSpacing?: number;
  /** Text alignment inside the text block. Defaults to `center`. */
  readonly align?: 'left' | 'center' | 'right';
  /** Maximum width of the text block in pixels. Text wraps at this width. Defaults to no wrapping. */
  readonly width?: number;
  /** Solid text colour. Defaults to `#ffffff`. */
  readonly color?: string;
  /** Gradient text. Overrides `color`. */
  readonly paint?: Paint;
  readonly stroke?: Stroke;
  readonly shadow?: Shadow;
  readonly textTransform?: 'none' | 'uppercase' | 'lowercase';
}

export type ShapeKind = 'rect' | 'circle' | 'ring' | 'triangle' | 'line';

export interface ShapeLayer extends LayerBase {
  readonly type: 'shape';
  readonly shape: ShapeKind;
  /** Width in pixels. For circles and rings this is the outer diameter. For lines this is the length. */
  readonly width: number;
  /** Height in pixels. Defaults to `width` for circles and rings, and to `width / 2` for triangles, and to 4 for lines. */
  readonly height?: number;
  /** Corner radius in pixels for rectangles. */
  readonly radius?: number;
  /** Fill colour or gradient. `null` means no fill. Defaults to `#ffffff` for closed shapes and to the stroke/fill colour for lines and rings. */
  readonly fill?: Paint | null;
  /** Stroke colour. Ignored for lines. */
  readonly stroke?: string | null;
  /** Stroke width in pixels. Defaults to 0. */
  readonly strokeWidth?: number;
  /** Ring thickness in pixels. Defaults to 8. Ignored unless `shape` is `ring`. */
  readonly ringWidth?: number;
}

export interface ImageLayer extends LayerBase {
  readonly type: 'image';
  /** Image source: a path relative to the scene file, an absolute path, an http(s) URL or a data URL. */
  readonly src: string;
  /** Width of the image box in pixels. */
  readonly width: number;
  /** Height of the image box in pixels. */
  readonly height: number;
  /** How the image fits its box. Defaults to `cover`. */
  readonly fit?: 'cover' | 'contain' | 'fill';
  /** Corner radius in pixels. */
  readonly radius?: number;
}

export type Layer = TextLayer | ShapeLayer | ImageLayer;

export type TransitionType = 'none' | 'fade' | 'slide' | 'wipe' | 'zoom';
export type Direction = 'left' | 'right' | 'up' | 'down';

export interface TransitionSpec {
  readonly type: TransitionType;
  /** Length of the transition in seconds. It overlaps the end of the previous scene and the start of this one. Defaults to 0.5 for visible transitions. */
  readonly duration?: number;
  readonly ease?: Easing;
  /** Direction of the motion for `slide` and `wipe`. Defaults to `left` (the new scene enters from the right). */
  readonly direction?: Direction;
}

export interface Scene {
  readonly id?: string;
  /** Length of the scene in seconds. */
  readonly duration: number;
  /** Background of this scene. `null` means transparent (the video background shows through). Defaults to `null`. */
  readonly background?: Paint | null;
  /** Transition from the previous scene into this one. Scene 0 ignores it. Defaults to the video-level transition. */
  readonly transition?: TransitionSpec;
  readonly layers: readonly Layer[];
}

export interface VideoMeta {
  readonly name?: string;
  /** Frame width in pixels. Must be a positive even number. */
  readonly width: number;
  /** Frame height in pixels. Must be a positive even number. */
  readonly height: number;
  /** Frames per second. Must be greater than 0 and at most 120. */
  readonly fps: number;
}

export interface Video {
  readonly meta: VideoMeta;
  /** Canvas colour behind all scenes. Defaults to `#000000`. */
  readonly background?: Paint;
  /** Default transition into each scene. Defaults to `{ type: 'none' }`. */
  readonly transition?: TransitionSpec;
  readonly scenes: readonly Scene[];
}

/** Common output sizes. */
export const presets = Object.freeze({
  /** 1920x1080 landscape at 30 fps. */
  hd: Object.freeze({ width: 1920, height: 1080, fps: 30 }),
  /** 1080x1920 portrait at 30 fps. */
  vertical: Object.freeze({ width: 1080, height: 1920, fps: 30 }),
  /** 1080x1080 square at 30 fps. */
  square: Object.freeze({ width: 1080, height: 1080, fps: 30 }),
});

/** Default font stack, chosen to resolve on Linux, macOS and Windows without bundled fonts. */
export const DEFAULT_FONT_FAMILY = '"Inter", "Liberation Sans", "Helvetica Neue", Arial, "DejaVu Sans", sans-serif';
