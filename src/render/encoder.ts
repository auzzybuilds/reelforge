/**
 * Frame encoder: pipes PNG frames into ffmpeg and writes an H.264 MP4.
 *
 * Frames are written in order to a temporary file (`<output>.part`) and renamed to the final
 * path only after ffmpeg exits cleanly, so a failed or cancelled render never leaves a
 * half-written MP4 behind.
 */

import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { rename, rm } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import { EncoderError } from '../errors.js';

type FfmpegProcess = ChildProcessByStdio<Writable, null, Readable>;

export interface FrameEncoderOptions {
  /** Final output path. */
  readonly output: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  /** H.264 quality: lower is better. Defaults to 18. */
  readonly crf?: number;
  /** x264 speed preset. Defaults to `veryfast`. */
  readonly preset?: string;
  /** Path to the ffmpeg binary. Defaults to `process.env.REELFORGE_FFMPEG ?? 'ffmpeg'`. */
  readonly ffmpegPath?: string;
  /** Kept for diagnostics. Defaults to 16 KiB of stderr. */
  readonly maxStderrBytes?: number;
}

export type EncoderState = 'open' | 'finishing' | 'done' | 'aborted' | 'failed';

export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Read width and height from a PNG buffer. Returns null when the buffer is not a PNG. */
export function readPngSize(buffer: Buffer): { width: number; height: number } | null {
  if (buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export function defaultFfmpegPath(): string {
  return process.env.REELFORGE_FFMPEG && process.env.REELFORGE_FFMPEG.length > 0 ? process.env.REELFORGE_FFMPEG : 'ffmpeg';
}

export function defaultFfprobePath(): string {
  return process.env.REELFORGE_FFPROBE && process.env.REELFORGE_FFPROBE.length > 0 ? process.env.REELFORGE_FFPROBE : 'ffprobe';
}

export function buildFfmpegArgs(options: FrameEncoderOptions, inputPath: string): string[] {
  return [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-f',
    'image2pipe',
    '-vcodec',
    'png',
    '-framerate',
    String(options.fps),
    '-i',
    inputPath,
    '-an',
    '-c:v',
    'libx264',
    '-preset',
    options.preset ?? 'veryfast',
    '-crf',
    String(options.crf ?? 18),
    '-pix_fmt',
    'yuv420p',
    '-r',
    String(options.fps),
    '-movflags',
    '+faststart',
    '-f',
    'mp4',
    options.output,
  ];
}

export class FrameEncoder {
  private readonly options: FrameEncoderOptions;
  private readonly tmpPath: string;
  private readonly ffmpegPath: string;
  private readonly proc: FfmpegProcess;
  private readonly maxStderr: number;
  private stderr = '';
  private state: EncoderState = 'open';
  private frames = 0;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  private readonly exitPromise: Promise<void>;
  private exitError: Error | null = null;
  private activeWrite: { reject: (error: Error) => void } | null = null;

  constructor(options: FrameEncoderOptions) {
    if (!Number.isInteger(options.width) || !Number.isInteger(options.height) || options.width <= 0 || options.height <= 0) {
      throw new EncoderError('Frame size must be positive integers');
    }
    if (!(options.fps > 0) || !Number.isFinite(options.fps)) throw new EncoderError('fps must be a positive number');
    if (!(options.crf === undefined || (options.crf >= 0 && options.crf <= 51))) {
      throw new EncoderError('crf must be between 0 and 51');
    }
    this.options = options;
    this.tmpPath = `${options.output}.part`;
    this.ffmpegPath = options.ffmpegPath ?? defaultFfmpegPath();
    this.maxStderr = options.maxStderrBytes ?? 16 * 1024;

    const args = buildFfmpegArgs({ ...options, output: this.tmpPath }, 'pipe:0');
    try {
      this.proc = spawn(this.ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    } catch (error) {
      throw new EncoderError(`Could not start ffmpeg (${this.ffmpegPath}): ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk: string) => {
      this.stderr += chunk;
      if (this.stderr.length > this.maxStderr) this.stderr = this.stderr.slice(-this.maxStderr);
    });
    this.proc.stdin.on('error', (error) => {
      // EPIPE is expected when ffmpeg exits early; the exit handler reports the real error.
      this.exitError = this.exitError ?? error;
    });
    this.exitPromise = new Promise<void>((resolve) => {
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (this.exitInfo) return;
        this.exitInfo = { code, signal };
        if (this.activeWrite) {
          const w = this.activeWrite;
          this.activeWrite = null;
          w.reject(new EncoderError(this.describeFailure()));
        }
        resolve();
      };
      this.proc.once('close', finish);
      this.proc.once('error', (error) => {
        this.exitError = error;
        finish(null, null);
      });
    });
  }

  get stateName(): EncoderState {
    return this.state;
  }

  get framesWritten(): number {
    return this.frames;
  }

  /** Last bytes written to stderr, trimmed. Useful in diagnostics. */
  stderrTail(limit = 2000): string {
    return this.stderr.trim().slice(-limit);
  }

  private describeFailure(): string {
    if (this.exitInfo) {
      const { code, signal } = this.exitInfo;
      const tail = this.stderrTail();
      const detail = tail.length > 0 ? `: ${tail}` : '';
      if (code === null && signal === null) {
        const reason = this.exitError ? this.exitError.message : 'unknown error';
        return `ffmpeg could not be started (${this.ffmpegPath}): ${reason}. Install ffmpeg or set REELFORGE_FFMPEG.`;
      }
      return `ffmpeg exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail}`;
    }
    return 'ffmpeg is not running';
  }

  /** Write one PNG frame. Resolves when the frame has been handed to ffmpeg. */
  write(frame: Buffer): Promise<void> {
    if (this.state !== 'open') {
      return Promise.reject(new EncoderError(`Cannot write a frame: encoder is ${this.state}`));
    }
    if (this.exitInfo) {
      this.state = 'failed';
      return Promise.reject(new EncoderError(this.describeFailure()));
    }
    const size = readPngSize(frame);
    if (!size) return Promise.reject(new EncoderError('Frame is not a PNG image'));
    if (size.width !== this.options.width || size.height !== this.options.height) {
      return Promise.reject(
        new EncoderError(`Frame is ${size.width}x${size.height}, expected ${this.options.width}x${this.options.height}`),
      );
    }
    return new Promise<void>((resolve, reject) => {
      this.activeWrite = { reject };
      this.proc.stdin.write(frame, (error) => {
        if (this.activeWrite) this.activeWrite = null;
        if (error) {
          reject(new EncoderError(this.describeFailure(), { cause: error }));
          return;
        }
        this.frames += 1;
        resolve();
      });
    });
  }

  /** Close the input, wait for ffmpeg and move the finished file into place. */
  async finish(): Promise<void> {
    if (this.state !== 'open') throw new EncoderError(`Cannot finish: encoder is ${this.state}`);
    this.state = 'finishing';
    this.proc.stdin.end();
    await this.exitPromise;
    if (this.exitInfo?.code !== 0) {
      this.state = 'failed';
      await rm(this.tmpPath, { force: true }).catch(() => undefined);
      throw new EncoderError(this.describeFailure());
    }
    try {
      await rename(this.tmpPath, this.options.output);
    } catch (error) {
      this.state = 'failed';
      await rm(this.tmpPath, { force: true }).catch(() => undefined);
      throw new EncoderError(`Could not move the finished video into place: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      });
    }
    this.state = 'done';
  }

  /** Stop ffmpeg, wait for it to exit and delete the partial file. Safe to call at any time. */
  async abort(): Promise<void> {
    if (this.state === 'done' || this.state === 'aborted') return;
    this.state = 'aborted';
    if (this.activeWrite) {
      const w = this.activeWrite;
      this.activeWrite = null;
      w.reject(new EncoderError('Encode aborted'));
    }
    if (!this.exitInfo) {
      this.proc.stdin.destroy();
      this.proc.kill('SIGKILL');
      await Promise.race([this.exitPromise, new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref())]);
    }
    await rm(this.tmpPath, { force: true }).catch(() => undefined);
  }
}
