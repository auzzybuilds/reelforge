/** Read video metadata with ffprobe. */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { RenderError, errorMessage } from '../errors.js';
import { defaultFfprobePath } from './encoder.js';

const execFileAsync = promisify(execFile);

export interface VideoProbe {
  readonly container: string;
  readonly codec: string;
  readonly width: number;
  readonly height: number;
  readonly pixelFormat: string;
  readonly fps: number;
  readonly frames: number;
  readonly durationSeconds: number;
  readonly sizeBytes: number;
  readonly bitRate: number;
}

interface FfprobeStream {
  codec_name?: string;
  width?: number;
  height?: number;
  pix_fmt?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  nb_frames?: string;
  duration?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { format_name?: string; duration?: string; size?: string; bit_rate?: string };
}

export function parseRational(value: string | undefined): number {
  if (!value) return 0;
  const [a, b] = value.split('/');
  const num = Number(a);
  const den = b === undefined ? 1 : Number(b);
  if (!Number.isFinite(num) || !Number.isFinite(den) || den === 0) return 0;
  return num / den;
}

/** Run ffprobe on a file and return the first video stream's properties. */
export async function probeVideo(file: string, ffprobePath?: string): Promise<VideoProbe> {
  const bin = ffprobePath ?? defaultFfprobePath();
  const args = ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt,avg_frame_rate,r_frame_rate,nb_frames,duration:format=format_name,duration,size,bit_rate', '-of', 'json', file];
  let stdout: string;
  try {
    const result = await execFileAsync(bin, args, { timeout: 30_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true });
    stdout = result.stdout;
  } catch (error) {
    throw new RenderError('ERR_PROBE', `ffprobe failed for ${file}: ${errorMessage(error)}`, { cause: error });
  }
  let parsed: FfprobeOutput;
  try {
    parsed = JSON.parse(stdout) as FfprobeOutput;
  } catch (error) {
    throw new RenderError('ERR_PROBE', `ffprobe returned invalid JSON for ${file}`, { cause: error });
  }
  const stream = parsed.streams?.[0];
  if (!stream) throw new RenderError('ERR_PROBE', `No video stream found in ${file}`);
  const format = parsed.format ?? {};
  const fps = parseRational(stream.avg_frame_rate) || parseRational(stream.r_frame_rate);
  const durationSeconds = Number(format.duration ?? stream.duration ?? 0);
  return {
    container: (format.format_name ?? '').split(',')[0] ?? '',
    codec: stream.codec_name ?? '',
    width: stream.width ?? 0,
    height: stream.height ?? 0,
    pixelFormat: stream.pix_fmt ?? '',
    fps,
    frames: Number(stream.nb_frames ?? 0),
    durationSeconds,
    sizeBytes: Number(format.size ?? 0),
    bitRate: Number(format.bit_rate ?? 0),
  };
}
