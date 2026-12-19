import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { parseCommandArgs, runCli, usageFor } from '../../src/cli/index.js';
import { VERSION } from '../../src/version.js';

function collector(): { stream: Writable; text: () => string } {
  let buffer = '';
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      buffer += String(chunk);
      callback();
    },
  });
  return { stream, text: () => buffer };
}

async function cli(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out = collector();
  const err = collector();
  const code = await runCli(argv, out.stream, err.stream);
  return { code, out: out.text(), err: err.text() };
}

describe('CLI (in-process)', () => {
  it('prints help and version', async () => {
    const help = await cli([]);
    assert.equal(help.code, 0);
    assert.match(help.out, /code-first video rendering/);
    assert.match(help.out, /reelforge render/);
    const version = await cli(['--version']);
    assert.equal(version.code, 0);
    assert.equal(version.out.trim(), VERSION);
    assert.equal((await cli(['-V'])).out.trim(), VERSION);
    assert.equal((await cli(['--help'])).code, 0);
    assert.equal((await cli(['help'])).code, 0);
  });

  it('shows per-command help', async () => {
    for (const [command, pattern] of [
      ['render', /Usage: reelforge render/],
      ['preview', /Usage: reelforge preview/],
      ['doctor', /Usage: reelforge doctor/],
      ['serve', /Usage: reelforge serve/],
      ['worker', /Usage: reelforge worker/],
      ['bench', /Usage: reelforge bench/],
      ['templates', /reelforge templates/],
    ] as const) {
      const result = await cli([command, '--help']);
      assert.equal(result.code, 0, `${command} --help`);
      assert.match(result.out, pattern);
      assert.match(usageFor(command), pattern);
    }
  });

  it('lists templates as text and JSON', async () => {
    const text = await cli(['templates']);
    assert.equal(text.code, 0);
    assert.match(text.out, /launch\s+Launch video/);
    assert.match(text.out, /social\s+Vertical social clip/);
    assert.match(text.out, /1920x1080/);
    assert.match(text.out, /1080x1920/);
    const json = await cli(['templates', '--json']);
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.out) as any[];
    assert.deepEqual(parsed.map((t) => t.name), ['launch', 'social']);
    assert.equal(parsed[0].frames, 318);
    assert.equal(parsed[1].frames, 204);
    const extra = await cli(['templates', 'junk']);
    assert.equal(extra.code, 2);
    assert.match(extra.err, /takes no arguments/);
  });

  it('reports unknown commands and options with exit code 2', async () => {
    const unknown = await cli(['frobnicate']);
    assert.equal(unknown.code, 2);
    assert.match(unknown.err, /Unknown command "frobnicate"/);
    const badOption = await cli(['render', '--nope']);
    assert.equal(badOption.code, 2);
    assert.match(badOption.err, /Unknown option "--nope"/);
    const missingValue = await cli(['render', '-o']);
    assert.equal(missingValue.code, 2);
    assert.match(missingValue.err, /needs a value/);
    const badInt = await cli(['render', 'test/fixtures/scene-ok.ts', '-o', 'x.mp4', '--fps', 'fast']);
    assert.equal(badInt.code, 2);
    assert.match(badInt.err, /must be an integer/);
    const badFlagValue = await cli(['render', '--json=yes']);
    assert.equal(badFlagValue.code, 2);
    assert.match(badFlagValue.err, /does not take a value/);
  });

  it('rejects missing or conflicting render inputs', async () => {
    const noOutput = await cli(['render', 'scene.ts']);
    assert.equal(noOutput.code, 2);
    assert.match(noOutput.err, /Missing -o/);
    const noSource = await cli(['render', '-o', 'out.mp4']);
    assert.equal(noSource.code, 2);
    assert.match(noSource.err, /Provide a scene file or --template/);
    const both = await cli(['render', 'scene.ts', '--template', 'launch', '-o', 'out.mp4']);
    assert.equal(both.code, 2);
    assert.match(both.err, /not both/);
    const twoFiles = await cli(['render', 'a.ts', 'b.ts', '-o', 'out.mp4']);
    assert.equal(twoFiles.code, 2);
    assert.match(twoFiles.err, /at most one scene file/);
  });

  it('fails with exit code 1 for a missing scene file or unknown template', async () => {
    const missing = await cli(['render', 'does-not-exist.ts', '-o', 'out.mp4']);
    assert.equal(missing.code, 1);
    assert.match(missing.err, /Scene file not found/);
    const unknownTemplate = await cli(['render', '--template', 'nope', '-o', 'out.mp4']);
    assert.equal(unknownTemplate.code, 1);
    assert.match(unknownTemplate.err, /Unknown template "nope".*Available: launch, social/);
    const badPreview = await cli(['preview', '--template', 'nope']);
    assert.equal(badPreview.code, 1);
  });

  it('rejects scene files with the wrong extension', async () => {
    const result = await cli(['render', 'package.json', '-o', 'out.mp4']);
    assert.equal(result.code, 1);
    assert.match(result.err, /must end in \.ts, \.mts, \.js or \.mjs/);
  });

  it('parses arguments, aliases, inline values and "--"', () => {
    const spec = { string: ['output', 'fps'], boolean: ['json', 'help'], aliases: { o: 'output', h: 'help' } };
    const parsed = parseCommandArgs(['scene.ts', '-o', 'out.mp4', '--fps=24', '--json', '--', '--not-a-flag'], spec, 'render');
    assert.deepEqual(parsed.positionals, ['scene.ts', '--not-a-flag']);
    assert.equal(parsed.values.output, 'out.mp4');
    assert.equal(parsed.values.fps, '24');
    assert.equal(parsed.values.json, true);
    assert.equal(parsed.values.help, undefined);
    // Values that look like negative numbers are not treated as flags.
    const negative = parseCommandArgs(['--fps', '-5'], spec, 'render');
    assert.equal(negative.values.fps, '-5');
    assert.throws(() => parseCommandArgs(['--bogus'], spec, 'render'), /Unknown option "--bogus"/);
    assert.throws(() => parseCommandArgs(['-x'], spec, 'render'), /Unknown option "-x"/);
    assert.throws(() => parseCommandArgs(['--output'], spec, 'render'), /needs a value/);
  });

  it('keeps the package metadata and version in sync', async () => {
    const pkg = JSON.parse(await readFile(path.resolve(import.meta.dirname, '..', '..', 'package.json'), 'utf8')) as any;
    assert.equal(pkg.name, 'reelforge');
    assert.equal(pkg.version, VERSION);
    assert.equal(pkg.license, 'MIT');
    assert.equal(pkg.bin.reelforge, 'dist/cli/index.js');
    assert.equal(pkg.type, 'module');
    assert.equal(pkg.scripts.build.includes('copy-assets'), true);
    assert.ok(pkg.files.includes('dist'));
  });

  it('bench rejects an invalid worker list', async () => {
    const result = await cli(['bench', '--workers', '1,abc']);
    assert.equal(result.code, 2);
    assert.match(result.err, /Invalid worker count/);
    const empty = await cli(['bench', '--workers', ',']);
    assert.equal(empty.code, 2);
    assert.match(empty.err, /at least one value/);
  });
});
