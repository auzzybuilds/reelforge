import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { EncoderError } from '../../src/errors.js';
import { FrameEncoder, buildFfmpegArgs, defaultFfmpegPath, readPngSize } from '../../src/render/encoder.js';
import { FFMPEG_AVAILABLE, makeTempDir } from '../helpers.js';

/** Build a tiny PNG with ffmpeg (solid colour, given size). */
function makePng(width: number, height: number, colour = 'red'): Buffer {
  const result = spawnSync(
    defaultFfmpegPath(),
    ['-v', 'error', '-f', 'lavfi', '-i', `color=c=${colour}:s=${width}x${height}:d=0.04`, '-frames:v', '1', '-f', 'image2pipe', '-vcodec', 'png', 'pipe:1'],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0 || result.stdout.length === 0) throw new Error(`could not create test PNG: ${result.stderr?.toString()}`);
  return result.stdout;
}

describe('FrameEncoder helpers', () => {
  it('reads PNG dimensions and rejects non-PNG buffers', () => {
    const fake = Buffer.alloc(32);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(fake, 0);
    fake.write('IHDR', 12, 'ascii');
    fake.writeUInt32BE(1920, 16);
    fake.writeUInt32BE(1080, 20);
    assert.deepEqual(readPngSize(fake), { width: 1920, height: 1080 });
    assert.equal(readPngSize(Buffer.from('not a png at all, definitely not')), null);
    assert.equal(readPngSize(Buffer.alloc(4)), null);
    const wrongChunk = Buffer.from(fake);
    wrongChunk.write('IDAT', 12, 'ascii');
    assert.equal(readPngSize(wrongChunk), null);
  });

  it('builds ffmpeg arguments with the expected codec settings', () => {
    const args = buildFfmpegArgs({ output: '/tmp/x.mp4.part', width: 640, height: 360, fps: 30 }, 'pipe:0');
    const joined = args.join(' ');
    assert.ok(joined.includes('-f image2pipe'));
    assert.ok(joined.includes('-vcodec png'));
    assert.ok(joined.includes('-framerate 30'));
    assert.ok(joined.includes('-i pipe:0'));
    assert.ok(joined.includes('-c:v libx264'));
    assert.ok(joined.includes('-pix_fmt yuv420p'));
    assert.ok(joined.includes('-preset veryfast'));
    assert.ok(joined.includes('-crf 18'));
    assert.ok(joined.includes('-movflags +faststart'));
    assert.equal(args[args.length - 1], '/tmp/x.mp4.part');
    assert.equal(args[args.length - 2], 'mp4');
    const custom = buildFfmpegArgs({ output: '/tmp/y.mp4.part', width: 1, height: 2, fps: 24, crf: 0, preset: 'ultrafast' }, 'pipe:0').join(' ');
    assert.ok(custom.includes('-crf 0'));
    assert.ok(custom.includes('-preset ultrafast'));
  });

  it('validates constructor options', () => {
    assert.throws(() => new FrameEncoder({ output: '/tmp/x.mp4', width: 0, height: 10, fps: 30 }), /positive integers/);
    assert.throws(() => new FrameEncoder({ output: '/tmp/x.mp4', width: 10.5, height: 10, fps: 30 }), /positive integers/);
    assert.throws(() => new FrameEncoder({ output: '/tmp/x.mp4', width: 10, height: 10, fps: 0 }), /fps must be/);
    assert.throws(() => new FrameEncoder({ output: '/tmp/x.mp4', width: 10, height: 10, fps: 30, crf: 60 }), /crf must be/);
  });

  it('fails with a helpful message when ffmpeg is missing', async () => {
    const temp = await makeTempDir();
    try {
      const encoder = new FrameEncoder({
        output: path.join(temp.dir, 'x.mp4'),
        width: 320,
        height: 180,
        fps: 30,
        ffmpegPath: '/definitely/not/ffmpeg',
      });
      await assert.rejects(
        () => encoder.write(Buffer.from('x')),
        (error: unknown) => {
          assert.ok(error instanceof EncoderError);
          return true;
        },
      );
      await encoder.abort();
      assert.equal(existsSync(path.join(temp.dir, 'x.mp4')), false);
      assert.equal(existsSync(path.join(temp.dir, 'x.mp4.part')), false);
    } finally {
      await temp.cleanup();
    }
  });
});

describe('FrameEncoder with ffmpeg', { skip: !FFMPEG_AVAILABLE }, () => {
  it('encodes PNG frames into an MP4 and only then moves it into place', async () => {
    const temp = await makeTempDir();
    try {
      const output = path.join(temp.dir, 'out.mp4');
      const encoder = new FrameEncoder({ output, width: 320, height: 180, fps: 30, crf: 30, preset: 'ultrafast' });
      const red = makePng(320, 180, 'red');
      const blue = makePng(320, 180, 'blue');
      try {
        // Half the frames, then check that the final file does not exist yet.
        for (let i = 0; i < 3; i += 1) await encoder.write(i % 2 === 0 ? red : blue);
        assert.equal(encoder.framesWritten, 3);
        assert.equal(existsSync(output), false, 'the final path must not exist before finish()');
        for (let i = 0; i < 3; i += 1) await encoder.write(i % 2 === 0 ? blue : red);
        await encoder.finish();
        assert.equal(encoder.stateName, 'done');
        assert.equal(existsSync(`${output}.part`), false);
        const info = await stat(output);
        assert.ok(info.size > 500, 'the MP4 should have real content');
        const probe = spawnSync(
          'ffprobe',
          ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,width,height,pix_fmt,nb_frames', '-of', 'json', output],
          { encoding: 'utf8' },
        );
        const stream = JSON.parse(probe.stdout).streams[0];
        assert.equal(stream.codec_name, 'h264');
        assert.equal(stream.width, 320);
        assert.equal(stream.height, 180);
        assert.equal(stream.pix_fmt, 'yuv420p');
        assert.equal(stream.nb_frames, '6');
      } finally {
        await encoder.abort();
      }
    } finally {
      await temp.cleanup();
    }
  });

  it('rejects frames with the wrong size and frames that are not PNGs', async () => {
    const temp = await makeTempDir();
    try {
      const encoder = new FrameEncoder({ output: path.join(temp.dir, 'x.mp4'), width: 320, height: 180, fps: 30, ffmpegPath: defaultFfmpegPath() });
      try {
        await assert.rejects(() => encoder.write(makePng(64, 64)), /Frame is 64x64, expected 320x180/);
        await assert.rejects(() => encoder.write(Buffer.from('hello world, not a png')), /Frame is not a PNG image/);
        // A rejected frame does not corrupt the stream: a valid frame still encodes.
        await encoder.write(makePng(320, 180));
        assert.equal(encoder.framesWritten, 1);
      } finally {
        await encoder.abort();
      }
      assert.equal(existsSync(path.join(temp.dir, 'x.mp4.part')), false);
      await assert.rejects(() => encoder.write(makePng(320, 180)), /encoder is aborted/);
    } finally {
      await temp.cleanup();
    }
  });

  it('abort() kills ffmpeg, removes the partial file and is idempotent', async () => {
    const temp = await makeTempDir();
    try {
      const output = path.join(temp.dir, 'aborted.mp4');
      const encoder = new FrameEncoder({ output, width: 320, height: 180, fps: 30, ffmpegPath: defaultFfmpegPath() });
      await encoder.write(makePng(320, 180));
      for (let i = 0; i < 3; i += 1) await encoder.write(makePng(320, 180, 'green'));
      await encoder.abort();
      await encoder.abort();
      assert.equal(existsSync(`${output}.part`), false);
      assert.equal(existsSync(output), false);
      await assert.rejects(() => encoder.finish(), /encoder is aborted/);
      assert.equal(encoder.stateName, 'aborted');
    } finally {
      await temp.cleanup();
    }
  });

  it('finish() fails cleanly when no frames were written', async () => {
    const temp = await makeTempDir();
    try {
      const output = path.join(temp.dir, 'empty.mp4');
      const encoder = new FrameEncoder({ output, width: 320, height: 180, fps: 30, ffmpegPath: defaultFfmpegPath() });
      await assert.rejects(() => encoder.finish(), (error: unknown) => {
        assert.ok(error instanceof EncoderError);
        assert.match((error as Error).message, /ffmpeg exited with code/);
        return true;
      });
      assert.equal(existsSync(output), false);
      assert.equal(existsSync(`${output}.part`), false);
      await encoder.abort();
    } finally {
      await temp.cleanup();
    }
  });

  it('reports ffmpeg stderr when the output path is not writable', async () => {
    const temp = await makeTempDir();
    try {
      const encoder = new FrameEncoder({
        output: path.join(temp.dir, 'no-such-dir', 'out.mp4'),
        width: 320,
        height: 180,
        fps: 30,
        ffmpegPath: defaultFfmpegPath(),
      });
      const png = makePng(320, 180);
      let failed = false;
      try {
        for (let i = 0; i < 5; i += 1) await encoder.write(png);
        await encoder.finish();
      } catch (error) {
        failed = true;
        assert.ok(error instanceof EncoderError);
        assert.match((error as Error).message, /ffmpeg exited with code|ffmpeg is not running/);
      }
      assert.equal(failed, true, 'writing to a missing directory must fail');
      await encoder.abort();
    } finally {
      await temp.cleanup();
    }
  });
});
