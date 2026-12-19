/** Colour parsing, mixing and CSS formatting for paints (solid colours and gradients). */

export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

export class ColorError extends RangeError {
  constructor(message: string) {
    super(message);
    this.name = 'ColorError';
  }
}

const NAMED: Readonly<Record<string, string>> = {
  transparent: '#00000000',
  black: '#000000',
  white: '#ffffff',
  red: '#ff0000',
  green: '#008000',
  lime: '#00ff00',
  blue: '#0000ff',
  yellow: '#ffff00',
  orange: '#ffa500',
  purple: '#800080',
  pink: '#ffc0cb',
  cyan: '#00ffff',
  magenta: '#ff00ff',
  gray: '#808080',
  grey: '#808080',
  silver: '#c0c0c0',
  navy: '#000080',
  teal: '#008080',
  olive: '#808000',
  maroon: '#800000',
  gold: '#ffd700',
  indigo: '#4b0082',
  violet: '#ee82ee',
  coral: '#ff7f50',
  tomato: '#ff6347',
  crimson: '#dc143c',
  skyblue: '#87ceeb',
  slate: '#708090',
  slategray: '#708090',
  whitesmoke: '#f5f5f5',
  midnightblue: '#191970',
  darkblue: '#00008b',
  darkgreen: '#006400',
  darkgray: '#a9a9a9',
  darkgrey: '#a9a9a9',
  lightgray: '#d3d3d3',
  lightgrey: '#d3d3d3',
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function parseHex(hex: string): RGBA {
  const h = hex.slice(1);
  let full: string;
  if (h.length === 3 || h.length === 4) {
    full = h
      .split('')
      .map((c) => c + c)
      .join('');
  } else if (h.length === 6 || h.length === 8) {
    full = h;
  } else {
    throw new ColorError(`Invalid hex colour "#${h}"`);
  }
  if (!/^[0-9a-fA-F]+$/.test(full)) throw new ColorError(`Invalid hex colour "#${h}"`);
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  const a = full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1;
  return { r, g, b, a };
}

function parseAlpha(text: string): number {
  const value = text.trim();
  const n = value.endsWith('%') ? parseFloat(value) / 100 : parseFloat(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new ColorError(`Invalid alpha value "${text}"`);
  return n;
}

function parseHue(text: string): number {
  const value = text.trim().toLowerCase();
  let n: number;
  if (value.endsWith('deg')) n = parseFloat(value);
  else if (value.endsWith('turn')) n = parseFloat(value) * 360;
  else if (value.endsWith('rad')) n = (parseFloat(value) * 180) / Math.PI;
  else n = parseFloat(value);
  if (!Number.isFinite(n)) throw new ColorError(`Invalid hue "${text}"`);
  return ((n % 360) + 360) % 360;
}

function parsePercent(text: string, what: string): number {
  const n = parseFloat(text);
  if (!Number.isFinite(n)) throw new ColorError(`Invalid ${what} "${text}"`);
  return clamp(n, 0, 100) / 100;
}

function hslToRgb(h: number, s: number, l: number): { r: number; g: number; b: number } {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = h / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  return { r: (r + m) * 255, g: (g + m) * 255, b: (b + m) * 255 };
}

/** Parse a CSS colour string into RGBA channels (r, g, b in 0..255, a in 0..1). */
export function parseColor(input: string): RGBA {
  if (typeof input !== 'string') throw new ColorError('Colour must be a string');
  const text = input.trim().toLowerCase();
  if (text.length === 0) throw new ColorError('Colour must not be empty');
  if (text.startsWith('#')) return parseHex(text);
  if (Object.prototype.hasOwnProperty.call(NAMED, text)) return parseHex(NAMED[text]!);

  const fn = /^(rgba?|hsla?)\(([^)]*)\)$/.exec(text);
  if (!fn) throw new ColorError(`Unsupported colour "${input}"`);
  const name = fn[1]!;
  const args = fn[2]!.split(/[\s,/]+/).filter(Boolean);
  if (name === 'rgb' || name === 'rgba') {
    if (args.length !== 3 && args.length !== 4) throw new ColorError(`Invalid colour "${input}"`);
    const channel = (raw: string): number => {
      const n = raw.endsWith('%') ? (parseFloat(raw) / 100) * 255 : parseFloat(raw);
      if (!Number.isFinite(n)) throw new ColorError(`Invalid colour "${input}"`);
      return clamp(Math.round(n), 0, 255);
    };
    const r = channel(args[0]!);
    const g = channel(args[1]!);
    const b = channel(args[2]!);
    const a = args.length === 4 ? parseAlpha(args[3]!) : 1;
    return { r, g, b, a };
  }
  if (args.length !== 3 && args.length !== 4) throw new ColorError(`Invalid colour "${input}"`);
  const h = parseHue(args[0]!);
  const s = parsePercent(args[1]!, 'saturation');
  const l = parsePercent(args[2]!, 'lightness');
  const a = args.length === 4 ? parseAlpha(args[3]!) : 1;
  const rgb = hslToRgb(h, s, l);
  return { r: Math.round(rgb.r), g: Math.round(rgb.g), b: Math.round(rgb.b), a };
}

export function isValidColor(input: unknown): input is string {
  if (typeof input !== 'string') return false;
  try {
    parseColor(input);
    return true;
  } catch {
    return false;
  }
}

/** Format RGBA as a CSS `rgba()` string. Channels are rounded and clamped. */
export function formatColor(color: RGBA): string {
  const r = clamp(Math.round(color.r), 0, 255);
  const g = clamp(Math.round(color.g), 0, 255);
  const b = clamp(Math.round(color.b), 0, 255);
  const a = Math.round(clamp(color.a, 0, 1) * 1000) / 1000;
  if (a === 1) return `rgb(${r}, ${g}, ${b})`;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

/** Normalise any supported colour string to CSS `rgb()`/`rgba()` form. */
export function normalizeColor(input: string): string {
  return formatColor(parseColor(input));
}

/** Mix two colours in straight (non-premultiplied) RGBA space. `t` is clamped to [0, 1]. */
export function mixColor(from: string, to: string, t: number): string {
  const a = parseColor(from);
  const b = parseColor(to);
  const u = clamp(t, 0, 1);
  return formatColor({
    r: a.r + (b.r - a.r) * u,
    g: a.g + (b.g - a.g) * u,
    b: a.b + (b.b - a.b) * u,
    a: a.a + (b.a - a.a) * u,
  });
}

export function withAlpha(input: string, alpha: number): string {
  const c = parseColor(input);
  return formatColor({ ...c, a: clamp(alpha, 0, 1) });
}

export interface GradientStop {
  /** Colour at this stop. */
  readonly color: string;
  /** Position along the gradient, from 0 to 1. */
  readonly at: number;
}

export interface LinearGradient {
  readonly type: 'linear';
  /** CSS angle in degrees: 0 points to the top, 90 to the right, 180 to the bottom. */
  readonly angle?: number;
  readonly stops: readonly GradientStop[];
}

export interface RadialGradient {
  readonly type: 'radial';
  readonly shape?: 'circle' | 'ellipse';
  /** Centre of the gradient, as a CSS position. Defaults to `50% 50%`. */
  readonly at?: string;
  /** Size of the gradient, as a CSS extent keyword or length. Defaults to `farthest-corner`. */
  readonly size?: string;
  readonly stops: readonly GradientStop[];
}

export type Gradient = LinearGradient | RadialGradient;
export type Paint = string | Gradient;

export function isGradient(value: unknown): value is Gradient {
  return typeof value === 'object' && value !== null && 'type' in value && 'stops' in value;
}

/** Convert a paint (colour or gradient) into a CSS value usable in `background`, `color` and `fill`. */
export function paintToCss(paint: Paint): string {
  if (typeof paint === 'string') return normalizeColor(paint);
  if (paint.type === 'linear') {
    const angle = paint.angle ?? 180;
    const stops = paint.stops.map((s) => `${normalizeColor(s.color)} ${Math.round(clamp(s.at, 0, 1) * 10000) / 100}%`);
    return `linear-gradient(${angle}deg, ${stops.join(', ')})`;
  }
  const shape = paint.shape ?? 'circle';
  const at = sanitizeCssPosition(paint.at ?? '50% 50%');
  const size = sanitizeCssExtent(paint.size ?? 'farthest-corner');
  const stops = paint.stops.map((s) => `${normalizeColor(s.color)} ${Math.round(clamp(s.at, 0, 1) * 10000) / 100}%`);
  return `radial-gradient(${shape} ${size} at ${at}, ${stops.join(', ')})`;
}

function sanitizeCssPosition(value: string): string {
  if (!/^[0-9a-zA-Z.%+\- ]+$/.test(value)) throw new ColorError(`Invalid gradient position "${value}"`);
  return value.trim();
}

function sanitizeCssExtent(value: string): string {
  if (!/^[0-9a-zA-Z.%+\- ]+$/.test(value)) throw new ColorError(`Invalid gradient size "${value}"`);
  return value.trim();
}
