#!/usr/bin/env node
/**
 * Reelforge command line interface.
 *
 * Commands: render, preview, doctor, templates, serve, worker, bench, help.
 * Exit codes: 0 success, 1 runtime failure, 2 usage error.
 */

import { fork, type ChildProcess } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { benchmarkRender, benchmarkThroughput } from '../bench.js';
import { runDoctor } from '../doctor.js';
import { ValidationError, errorMessage } from '../errors.js';
import { DEFAULT_DB_PATH, DEFAULT_OUTPUT_DIR, createJobStore } from '../jobs/create-store.js';
import { JobQueue } from '../jobs/queue.js';
import { createRenderRunner } from '../jobs/runner.js';
import { resolveStoreOptionsFromEnv } from '../jobs/store.js';
import { isTerminalStatus } from '../jobs/types.js';
import { startPreviewServer } from '../preview/server.js';
import { renderVideo } from '../render/renderer.js';
import { createApp } from '../server/app.js';
import { getTemplate, listTemplates, templateNames } from '../templates/index.js';
import type { Video } from '../types.js';
import { PACKAGE_NAME, VERSION } from '../version.js';

class CliError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 2) {
    super(message);
    this.name = 'CliError';
    this.exitCode = exitCode;
  }
}

interface CommandSpec {
  readonly string: readonly string[];
  readonly boolean: readonly string[];
  readonly aliases?: Readonly<Record<string, string>>;
}

interface ParsedArgs {
  readonly positionals: string[];
  readonly values: Record<string, string | boolean | undefined>;
}

function parseCommandArgs(argv: readonly string[], spec: CommandSpec, command: string): ParsedArgs {
  const positionals: string[] = [];
  const values: Record<string, string | boolean | undefined> = {};
  const isString = new Set<string>([...spec.string, ...Object.keys(spec.aliases ?? {}).filter((k) => spec.string.includes(spec.aliases![k]!))]);
  const isBoolean = new Set<string>([...spec.boolean, ...Object.keys(spec.aliases ?? {}).filter((k) => spec.boolean.includes(spec.aliases![k]!))]);
  let endOfFlags = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (endOfFlags) {
      positionals.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    let name: string | null = null;
    let inlineValue: string | null = null;
    if (arg.startsWith('--') && arg.length > 2) {
      const eq = arg.indexOf('=');
      name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      inlineValue = eq === -1 ? null : arg.slice(eq + 1);
    } else if (arg.startsWith('-') && arg.length === 2 && !/^-\d/.test(arg)) {
      name = arg.slice(1);
    }
    if (name === null) {
      positionals.push(arg);
      continue;
    }
    const canonical = spec.aliases?.[name] ?? name;
    if (isBoolean.has(canonical)) {
      if (inlineValue !== null) throw new CliError(`Option --${canonical} does not take a value`);
      values[canonical] = true;
    } else if (isString.has(canonical)) {
      let value = inlineValue;
      if (value === null) {
        i += 1;
        if (i >= argv.length) throw new CliError(`Option --${canonical} needs a value`);
        value = argv[i]!;
      }
      values[canonical] = value;
    } else {
      throw new CliError(`Unknown option "${arg}" for "${command}". Run "reelforge ${command} --help" for usage.`);
    }
  }
  return { positionals, values };
}

function str(args: ParsedArgs, name: string): string | undefined {
  const value = args.values[name];
  return typeof value === 'string' ? value : undefined;
}

function flag(args: ParsedArgs, name: string): boolean {
  return args.values[name] === true;
}

function intOpt(args: ParsedArgs, name: string, options: { min?: number; max?: number } = {}): number | undefined {
  const raw = str(args, name);
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) throw new CliError(`Option --${name} must be an integer (got "${raw}")`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new CliError(`Option --${name} is out of range`);
  if (options.min !== undefined && value < options.min) throw new CliError(`Option --${name} must be at least ${options.min}`);
  if (options.max !== undefined && value > options.max) throw new CliError(`Option --${name} must be at most ${options.max}`);
  return value;
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

const MAIN_HELP = `${PACKAGE_NAME} ${VERSION} — code-first video rendering

Usage:
  reelforge render [scene.ts] -o out.mp4      Render a scene file or template to MP4
  reelforge preview [scene.ts]                Serve a frame-by-frame preview in the browser
  reelforge doctor                            Check Node, ffmpeg, ffprobe and Chromium
  reelforge templates                         List the built-in starter templates
  reelforge serve                             Start the job API, WebSocket and studio page
  reelforge worker                            Run a background worker (used by serve, or standalone)
  reelforge bench                             Measure render speed and job throughput

Options:
  -h, --help       Show help for a command
  -V, --version    Print the version

Run "reelforge <command> --help" for the options of a command.
`;

const RENDER_HELP = `Usage: reelforge render [scene.ts] -o out.mp4 [options]
       reelforge render --template <name> -o out.mp4 [options]

Options:
  -o, --output <file>     Output MP4 path (required)
      --template <name>   Render a built-in template instead of a scene file
      --width <px>        Output width (keeps the scene aspect ratio; set height too)
      --height <px>       Output height
      --fps <n>           Output frames per second
      --from <frame>      First timeline frame to render (inclusive)
      --to <frame>        Last timeline frame to render (inclusive)
      --crf <0-51>        H.264 quality, lower is better (default 18)
      --preset <name>     x264 preset (default veryfast)
      --workers <n>       Pages that capture frames in parallel (default 1)
      --ffmpeg <path>     ffmpeg binary (default: REELFORGE_FFMPEG or ffmpeg)
      --json              Print the result as JSON
      --quiet             Do not print progress
  -h, --help              Show this help
`;

const PREVIEW_HELP = `Usage: reelforge preview [scene.ts] [options]
       reelforge preview --template <name> [options]

Options:
      --port <n>          Port to listen on, 0 for any free port (default 5173)
      --host <addr>       Address to bind (default 127.0.0.1)
      --template <name>   Preview a built-in template instead of a scene file
  -h, --help              Show this help

The page runs entirely in your browser: Space plays and pauses, arrow keys step one frame.
`;

const SERVE_HELP = `Usage: reelforge serve [options]

Options:
      --port <n>              Port for the API and studio (default 4310)
      --host <addr>           Address to bind (default 127.0.0.1; use 0.0.0.0 to expose on your network)
      --db <path>             SQLite database file (default ${DEFAULT_DB_PATH}, or REELFORGE_DB)
      --database-url <url>    Postgres connection string instead of SQLite (or REELFORGE_DATABASE_URL)
      --output-dir <dir>      Where finished MP4 files are stored (default ${DEFAULT_OUTPUT_DIR}, or REELFORGE_OUTPUT_DIR)
      --workers <n>           Number of worker processes to start (default 1)
      --concurrency <n>       Jobs each worker runs at the same time (default 1)
      --inline                Run the workers inside the server process instead of forking
      --scenes-dir <dir>      Root directory for scene file jobs (default: current directory)
      --allow-scene-files     Allow jobs to render .ts/.js scene files from --scenes-dir
      --ffmpeg <path>         ffmpeg binary
      --preset <name>         Default x264 preset override
      --crf <0-51>            Default quality override
  -h, --help                  Show this help

Environment: REELFORGE_DATABASE_URL, REELFORGE_DB, REELFORGE_OUTPUT_DIR, REELFORGE_FFMPEG, REELFORGE_FFPROBE.
`;

const WORKER_HELP = `Usage: reelforge worker [options]

Claims jobs from the shared store and renders them. Start several workers against the same
database to scale out; "reelforge serve --workers N" does this for you.

Options:
      --db <path>             SQLite database file (default ${DEFAULT_DB_PATH}, or REELFORGE_DB)
      --database-url <url>    Postgres connection string (or REELFORGE_DATABASE_URL)
      --output-dir <dir>      Where finished MP4 files are stored (default ${DEFAULT_OUTPUT_DIR})
      --concurrency <n>       Jobs rendered at the same time by this process (default 1)
      --workers-per-job <n>   Pages per render (default 1)
      --scenes-dir <dir>      Root directory for scene file jobs (default: current directory)
      --allow-scene-files     Allow scene file jobs
      --ffmpeg <path>         ffmpeg binary
      --preset <name>         Default x264 preset override
      --crf <0-51>            Default quality override
      --stale-job-ms <ms>     Requeue jobs with no heartbeat for this long at start (default 60000, 0 disables)
      --drain                 Exit when no queued or running jobs are left
      --quiet                 Do not log worker start-up
  -h, --help                  Show this help
`;

const BENCH_HELP = `Usage: reelforge bench [options]

Options:
      --frames <n>            Frames per render benchmark (default 90)
      --workers <list>        Comma-separated worker counts to compare, e.g. 1,2,4 (default 1)
      --width <px>            Benchmark width (default 1920)
      --height <px>           Benchmark height (default 1080)
      --fps <n>               Benchmark fps (default 30)
      --crf <0-51>            Benchmark quality (default 20)
      --clips <n>             Clips for the throughput benchmark (default 4)
      --clip-frames <n>       Frames per throughput clip (default 45)
      --concurrency <n>       Queue concurrency for the throughput benchmark (default 2)
      --ffmpeg <path>         ffmpeg binary
      --json                  Print the results as JSON
  -h, --help                  Show this help
`;

const DOCTOR_HELP = `Usage: reelforge doctor [options]

Options:
      --json                  Print the report as JSON
      --ffmpeg <path>         ffmpeg binary to check
      --ffprobe <path>        ffprobe binary to check
      --output-dir <dir>      Directory to test for writability (default ${DEFAULT_OUTPUT_DIR})
      --skip-browser          Skip the Chromium launch check
  -h, --help                  Show this help
`;

const SCENE_EXTENSIONS = new Set(['.ts', '.mts', '.js', '.mjs']);

async function loadSceneFileCli(file: string): Promise<{ video: unknown; baseDir: string }> {
  const abs = path.resolve(file);
  let info;
  try {
    info = await stat(abs);
  } catch {
    throw new CliError(`Scene file not found: ${file}`, 1);
  }
  if (!info.isFile()) throw new CliError(`Not a file: ${file}`, 1);
  const ext = path.extname(abs).toLowerCase();
  if (!SCENE_EXTENSIONS.has(ext)) throw new CliError('Scene file must end in .ts, .mts, .js or .mjs', 1);
  let mod: { default?: unknown; video?: unknown };
  try {
    mod = (await import(`${pathToFileURL(abs).href}?v=${Date.now()}`)) as { default?: unknown; video?: unknown };
  } catch (error) {
    throw new CliError(`Could not load ${file}: ${errorMessage(error)}`, 1);
  }
  const video = mod.default ?? mod.video;
  if (video === undefined) throw new CliError(`${file} must have a default export (or a named "video" export)`, 1);
  return { video, baseDir: path.dirname(abs) };
}

async function resolveSceneSource(args: ParsedArgs, command: string): Promise<{ video: unknown; baseDir: string }> {
  const templateName = str(args, 'template');
  const file = args.positionals[0];
  if (args.positionals.length > 1) throw new CliError(`${command} takes at most one scene file`);
  if (!file && !templateName) throw new CliError('Provide a scene file or --template <name>');
  if (file && templateName) throw new CliError('Provide either a scene file or --template, not both');
  if (templateName) {
    const video = getTemplate(templateName);
    if (!video) throw new CliError(`Unknown template "${templateName}". Available: ${templateNames().join(', ')}`, 1);
    return { video, baseDir: process.cwd() };
  }
  return loadSceneFileCli(file!);
}

async function cmdRender(argv: readonly string[], stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream): Promise<number> {
  const args = parseCommandArgs(
    argv,
    {
      string: ['output', 'template', 'width', 'height', 'fps', 'from', 'to', 'crf', 'preset', 'workers', 'ffmpeg'],
      boolean: ['help', 'json', 'quiet'],
      aliases: { o: 'output', h: 'help' },
    },
    'render',
  );
  if (flag(args, 'help')) {
    stdout.write(RENDER_HELP);
    return 0;
  }
  const output = str(args, 'output');
  if (!output) throw new CliError('Missing -o / --output <file.mp4>. Run "reelforge render --help".');
  const source = await resolveSceneSource(args, 'render');
  const json = flag(args, 'json');
  const quiet = json || flag(args, 'quiet');
  const workers = intOpt(args, 'workers', { min: 1, max: 16 }) ?? 1;
  let nextReport = 25;
  const tty = Boolean((stderr as NodeJS.WriteStream).isTTY);

  const result = await renderVideo(source.video, {
    output,
    baseDir: source.baseDir,
    width: intOpt(args, 'width', { min: 16 }),
    height: intOpt(args, 'height', { min: 16 }),
    fps: intOpt(args, 'fps', { min: 1, max: 120 }),
    from: intOpt(args, 'from', { min: 0 }),
    to: intOpt(args, 'to', { min: 0 }),
    crf: intOpt(args, 'crf', { min: 0, max: 51 }),
    preset: str(args, 'preset'),
    workers,
    ffmpegPath: str(args, 'ffmpeg'),
    onProgress: (p) => {
      if (quiet) return;
      if (tty) {
        const eta = p.etaSeconds === null ? '--' : `${Math.ceil(p.etaSeconds)}s`;
        stderr.write(`\rRendering ${p.renderedFrames}/${p.totalFrames} frames (${p.percent.toFixed(1)}%) · ${p.fps.toFixed(1)} fps · ETA ${eta}   `);
        if (p.renderedFrames === p.totalFrames) stderr.write('\n');
      } else if (p.percent >= nextReport || p.renderedFrames === p.totalFrames) {
        nextReport = Math.floor(p.percent / 25) * 25 + 25;
        stderr.write(`Rendering ${Math.min(100, Math.round(p.percent))}% (${p.renderedFrames}/${p.totalFrames} frames)\n`);
      }
    },
  });

  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    stdout.write(
      `Rendered ${result.output}\n` +
        `  ${result.width}x${result.height} · ${result.fps} fps · ${result.frames} frames · ${result.durationSeconds.toFixed(2)}s · ${fmtBytes(result.bytes)}\n` +
        `  ${result.renderFps.toFixed(1)} frames/s including browser start-up (${(result.elapsedMs / 1000).toFixed(1)}s)\n`,
    );
  }
  return 0;
}

async function cmdPreview(argv: readonly string[], stdout: NodeJS.WritableStream): Promise<number> {
  const args = parseCommandArgs(
    argv,
    { string: ['port', 'host', 'template'], boolean: ['help'], aliases: { h: 'help', p: 'port' } },
    'preview',
  );
  if (flag(args, 'help')) {
    stdout.write(PREVIEW_HELP);
    return 0;
  }
  const source = await resolveSceneSource(args, 'preview');
  const port = intOpt(args, 'port', { min: 0, max: 65535 }) ?? 5173;
  const host = str(args, 'host') ?? '127.0.0.1';
  const preview = await startPreviewServer({ video: source.video as Video, port, host, baseDir: source.baseDir });
  stdout.write(`Preview running at ${preview.url}\nPress Ctrl+C to stop.\n`);
  await new Promise<void>((resolve) => {
    const stop = (): void => resolve();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  await preview.close();
  return 0;
}

async function cmdTemplates(argv: readonly string[], stdout: NodeJS.WritableStream): Promise<number> {
  const args = parseCommandArgs(argv, { string: [], boolean: ['help', 'json'], aliases: { h: 'help' } }, 'templates');
  if (flag(args, 'help')) {
    stdout.write('Usage: reelforge templates [--json]\n\nLists the built-in starter templates.\n');
    return 0;
  }
  if (args.positionals.length > 0) {
    throw new CliError(`templates takes no arguments (got "${args.positionals[0]}")`);
  }
  const templates = listTemplates();
  if (flag(args, 'json')) {
    stdout.write(`${JSON.stringify(templates, null, 2)}\n`);
    return 0;
  }
  for (const t of templates) {
    stdout.write(`${t.name.padEnd(8)} ${t.title} — ${t.width}x${t.height} · ${t.fps} fps · ${t.frames} frames (${t.durationSeconds}s)\n`);
    stdout.write(`         ${t.description}\n`);
  }
  return 0;
}

async function cmdDoctor(argv: readonly string[], stdout: NodeJS.WritableStream): Promise<number> {
  const args = parseCommandArgs(
    argv,
    { string: ['ffmpeg', 'ffprobe', 'output-dir'], boolean: ['help', 'json', 'skip-browser'], aliases: { h: 'help' } },
    'doctor',
  );
  if (flag(args, 'help')) {
    stdout.write(DOCTOR_HELP);
    return 0;
  }
  const report = await runDoctor({
    ffmpegPath: str(args, 'ffmpeg'),
    ffprobePath: str(args, 'ffprobe'),
    outputDir: str(args, 'output-dir'),
    skipBrowser: flag(args, 'skip-browser'),
  });
  if (flag(args, 'json')) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    for (const check of report.checks) {
      stdout.write(`${check.ok ? 'ok  ' : 'FAIL'}  ${check.name.padEnd(11)} ${check.detail}\n`);
    }
    stdout.write(report.ok ? '\nAll checks passed.\n' : '\nSome checks failed. Fix them before rendering.\n');
  }
  return report.ok ? 0 : 1;
}

interface WorkerFlags {
  readonly db?: string;
  readonly databaseUrl?: string;
  readonly outputDir: string;
  readonly concurrency: number;
  readonly workersPerJob: number;
  readonly scenesDir: string;
  readonly allowSceneFiles: boolean;
  readonly ffmpegPath?: string;
  readonly preset?: string;
  readonly crf?: number;
  readonly staleJobMs: number;
}

const WORKER_SPEC: CommandSpec = {
  string: [
    'db',
    'database-url',
    'output-dir',
    'concurrency',
    'workers-per-job',
    'scenes-dir',
    'ffmpeg',
    'preset',
    'crf',
    'stale-job-ms',
  ],
  boolean: ['help', 'allow-scene-files', 'drain', 'quiet'],
  aliases: { h: 'help' },
};

function readWorkerFlags(args: ParsedArgs): WorkerFlags {
  const env = resolveStoreOptionsFromEnv();
  return {
    db: str(args, 'db') ?? env.sqlitePath,
    databaseUrl: str(args, 'database-url') ?? env.databaseUrl,
    outputDir: str(args, 'output-dir') ?? process.env.REELFORGE_OUTPUT_DIR ?? DEFAULT_OUTPUT_DIR,
    concurrency: intOpt(args, 'concurrency', { min: 1, max: 64 }) ?? 1,
    workersPerJob: intOpt(args, 'workers-per-job', { min: 1, max: 16 }) ?? 1,
    scenesDir: str(args, 'scenes-dir') ?? process.cwd(),
    allowSceneFiles: flag(args, 'allow-scene-files'),
    ffmpegPath: str(args, 'ffmpeg'),
    preset: str(args, 'preset'),
    crf: intOpt(args, 'crf', { min: 0, max: 51 }),
    staleJobMs: intOpt(args, 'stale-job-ms', { min: 0 }) ?? 60_000,
  };
}

function workerArgsFromFlags(flags: WorkerFlags, concurrency: number, extra: string[] = []): string[] {
  const out: string[] = [];
  if (flags.databaseUrl) out.push('--database-url', flags.databaseUrl);
  else if (flags.db) out.push('--db', flags.db);
  out.push('--output-dir', flags.outputDir, '--concurrency', String(concurrency), '--workers-per-job', String(flags.workersPerJob));
  out.push('--scenes-dir', flags.scenesDir);
  if (flags.allowSceneFiles) out.push('--allow-scene-files');
  if (flags.ffmpegPath) out.push('--ffmpeg', flags.ffmpegPath);
  if (flags.preset) out.push('--preset', flags.preset);
  if (flags.crf !== undefined) out.push('--crf', String(flags.crf));
  return [...out, ...extra];
}

function forkWorkerProcess(args: string[]): ChildProcess {
  const entry = fileURLToPath(import.meta.url);
  const isTypeScript = entry.endsWith('.ts') || entry.endsWith('.mts');
  return fork(entry, ['worker', ...args], {
    execArgv: isTypeScript ? ['--import', 'tsx'] : [],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: process.env,
  });
}

function waitForShutdownSignal(): Promise<void> {
  return new Promise<void>((resolve) => {
    // Signal listeners and the queue's unref'd poll timers do not keep the event loop alive on
    // their own, so without a ref'd handle the worker and the server would exit immediately.
    const keepAlive = setInterval(() => undefined, 1 << 30);
    const done = (): void => {
      clearInterval(keepAlive);
      process.off('SIGINT', done);
      process.off('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
}

async function cmdWorker(argv: readonly string[], stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream): Promise<number> {
  const args = parseCommandArgs(argv, WORKER_SPEC, 'worker');
  if (flag(args, 'help')) {
    stdout.write(WORKER_HELP);
    return 0;
  }
  const flags = readWorkerFlags(args);
  const quiet = flag(args, 'quiet');
  const store = await createJobStore({ sqlitePath: flags.db, databaseUrl: flags.databaseUrl, defaultSqlitePath: DEFAULT_DB_PATH });
  const queue = new JobQueue({
    store,
    runner: createRenderRunner({
      outputDir: flags.outputDir,
      workersPerJob: flags.workersPerJob,
      ffmpegPath: flags.ffmpegPath,
      preset: flags.preset,
      crf: flags.crf,
      scenesDir: flags.scenesDir,
      allowSceneFiles: flags.allowSceneFiles,
    }),
    concurrency: flags.concurrency,
    pollIntervalMs: 100,
    staleJobMs: flags.staleJobMs,
    logger: (message) => stderr.write(`${message}\n`),
  });
  queue.on('queue:error', (error, context) => stderr.write(`[worker ${process.pid}] ${context}: ${error.message}\n`));
  await queue.start();
  if (!quiet) stderr.write(`[worker ${queue.workerId}] started (concurrency ${flags.concurrency})\n`);

  if (flag(args, 'drain')) {
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      if (queue.stats().active > 0) continue;
      const jobs = await store.list(500);
      if (!jobs.some((j) => !isTerminalStatus(j.status))) break;
    }
  } else {
    await waitForShutdownSignal();
  }
  await queue.stop();
  await store.close();
  return 0;
}

async function cmdServe(argv: readonly string[], stdout: NodeJS.WritableStream, stderr: NodeJS.WritableStream): Promise<number> {
  const args = parseCommandArgs(
    argv,
    {
      string: [
        'port',
        'host',
        'db',
        'database-url',
        'output-dir',
        'workers',
        'concurrency',
        'scenes-dir',
        'ffmpeg',
        'preset',
        'crf',
      ],
      boolean: ['help', 'inline', 'allow-scene-files'],
      aliases: { h: 'help', p: 'port' },
    },
    'serve',
  );
  if (flag(args, 'help')) {
    stdout.write(SERVE_HELP);
    return 0;
  }
  const env = resolveStoreOptionsFromEnv();
  const port = intOpt(args, 'port', { min: 0, max: 65535 }) ?? 4310;
  const host = str(args, 'host') ?? '127.0.0.1';
  const workers = intOpt(args, 'workers', { min: 1, max: 32 }) ?? 1;
  const inline = flag(args, 'inline');
  const workerFlags: WorkerFlags = {
    db: str(args, 'db') ?? env.sqlitePath,
    databaseUrl: str(args, 'database-url') ?? env.databaseUrl,
    outputDir: str(args, 'output-dir') ?? process.env.REELFORGE_OUTPUT_DIR ?? DEFAULT_OUTPUT_DIR,
    concurrency: intOpt(args, 'concurrency', { min: 1, max: 64 }) ?? 1,
    workersPerJob: 1,
    scenesDir: str(args, 'scenes-dir') ?? process.cwd(),
    allowSceneFiles: flag(args, 'allow-scene-files'),
    ffmpegPath: str(args, 'ffmpeg'),
    preset: str(args, 'preset'),
    crf: intOpt(args, 'crf', { min: 0, max: 51 }),
    staleJobMs: 60_000,
  };

  const store = await createJobStore({ sqlitePath: workerFlags.db, databaseUrl: workerFlags.databaseUrl, defaultSqlitePath: DEFAULT_DB_PATH });
  const queue = new JobQueue({
    store,
    runner: inline
      ? createRenderRunner({
          outputDir: workerFlags.outputDir,
          workersPerJob: workerFlags.workersPerJob,
          ffmpegPath: workerFlags.ffmpegPath,
          preset: workerFlags.preset,
          crf: workerFlags.crf,
          scenesDir: workerFlags.scenesDir,
          allowSceneFiles: workerFlags.allowSceneFiles,
        })
      : async () => {
          throw new Error('This server process does not run jobs; worker processes render them.');
        },
    concurrency: inline ? workerFlags.concurrency : 1,
    pollIntervalMs: 100,
    staleJobMs: inline ? workerFlags.staleJobMs : 0,
    logger: (message) => stderr.write(`${message}\n`),
  });
  if (inline) await queue.start();

  const children: ChildProcess[] = [];
  let shuttingDown = false;
  if (!inline) {
    for (let i = 0; i < workers; i += 1) {
      const child = forkWorkerProcess(workerArgsFromFlags(workerFlags, workerFlags.concurrency, ['--quiet']));
      children.push(child);
      child.on('exit', (code, signal) => {
        if (!shuttingDown) stderr.write(`[reelforge] worker ${child.pid} exited (code ${code}, signal ${signal})\n`);
      });
      child.on('error', (error) => stderr.write(`[reelforge] worker ${child.pid} error: ${error.message}\n`));
    }
  }

  const app = createApp({
    store,
    queue,
    outputDir: workerFlags.outputDir,
    allowSceneFiles: workerFlags.allowSceneFiles,
    logger: (message) => stderr.write(`${message}\n`),
  });
  const address = await app.listen(port, host);
  stdout.write(`Reelforge API listening on ${address.url}\nStudio: ${address.url}/\n`);
  if (!inline) stdout.write(`Workers: ${children.length} process(es) × concurrency ${workerFlags.concurrency}\n`);

  await waitForShutdownSignal();
  shuttingDown = true;
  await app.close();
  await queue.stop();
  await Promise.all(
    children.map(
      (child) =>
        new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) {
            resolve();
            return;
          }
          const timer = setTimeout(() => {
            child.kill('SIGKILL');
            resolve();
          }, 5000);
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          child.kill('SIGTERM');
        }),
    ),
  );
  await store.close();
  return 0;
}

async function cmdBench(argv: readonly string[], stdout: NodeJS.WritableStream): Promise<number> {
  const args = parseCommandArgs(
    argv,
    {
      string: ['frames', 'workers', 'width', 'height', 'fps', 'crf', 'clips', 'clip-frames', 'concurrency', 'ffmpeg'],
      boolean: ['help', 'json'],
      aliases: { h: 'help' },
    },
    'bench',
  );
  if (flag(args, 'help')) {
    stdout.write(BENCH_HELP);
    return 0;
  }
  const frames = intOpt(args, 'frames', { min: 1 }) ?? 90;
  const workerList = (str(args, 'workers') ?? '1')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => {
      if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 16) throw new CliError(`Invalid worker count "${s}"`);
      return Number(s);
    });
  if (workerList.length === 0) throw new CliError('--workers needs at least one value');
  const common = {
    width: intOpt(args, 'width', { min: 16 }) ?? 1920,
    height: intOpt(args, 'height', { min: 16 }) ?? 1080,
    fps: intOpt(args, 'fps', { min: 1, max: 120 }) ?? 30,
    ffmpegPath: str(args, 'ffmpeg'),
  };
  const crf = intOpt(args, 'crf', { min: 0, max: 51 }) ?? 20;
  if (!flag(args, 'json')) stdout.write(`Render benchmark: ${common.width}x${common.height} @ ${common.fps} fps, ${frames} frames, crf ${crf}\n`);
  const renders = [];
  for (const workers of workerList) {
    const result = await benchmarkRender({ ...common, frames, workers, crf });
    renders.push(result);
    if (!flag(args, 'json')) {
      stdout.write(
        `  workers=${workers}  ${result.renderFps.toFixed(2)} frames/s  ${(result.elapsedMs / 1000).toFixed(2)}s  ${fmtBytes(result.bytes)}\n`,
      );
    }
  }
  const throughput = await benchmarkThroughput({
    ...common,
    clips: intOpt(args, 'clips', { min: 1, max: 100 }) ?? 4,
    framesPerClip: intOpt(args, 'clip-frames', { min: 1 }) ?? 45,
    concurrency: intOpt(args, 'concurrency', { min: 1, max: 16 }) ?? 2,
  });
  if (flag(args, 'json')) {
    stdout.write(`${JSON.stringify({ renders, throughput }, null, 2)}\n`);
  } else {
    stdout.write(
      `\nThroughput: ${throughput.clips} clips of ${throughput.framesPerClip} frames, concurrency ${throughput.concurrency}: ` +
        `${throughput.clipsPerMinute.toFixed(2)} clips/min (${(throughput.totalMs / 1000).toFixed(2)}s total, ${throughput.failed} failed)\n`,
    );
  }
  return throughput.failed > 0 ? 1 : 0;
}

function usageFor(command: string): string {
  switch (command) {
    case 'render':
      return RENDER_HELP;
    case 'preview':
      return PREVIEW_HELP;
    case 'doctor':
      return DOCTOR_HELP;
    case 'serve':
      return SERVE_HELP;
    case 'worker':
      return WORKER_HELP;
    case 'bench':
      return BENCH_HELP;
    default:
      return MAIN_HELP;
  }
}

/** Run the CLI. Returns the process exit code. Never calls process.exit. */
export async function runCli(
  argv: readonly string[],
  stdout: NodeJS.WritableStream = process.stdout,
  stderr: NodeJS.WritableStream = process.stderr,
): Promise<number> {
  const command = argv[0];
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    stdout.write(MAIN_HELP);
    return 0;
  }
  if (command === '--version' || command === '-V' || command === 'version') {
    stdout.write(`${VERSION}\n`);
    return 0;
  }
  const rest = argv.slice(1);
  try {
    switch (command) {
      case 'render':
        return await cmdRender(rest, stdout, stderr);
      case 'preview':
        return await cmdPreview(rest, stdout);
      case 'doctor':
        return await cmdDoctor(rest, stdout);
      case 'templates':
        return await cmdTemplates(rest, stdout);
      case 'serve':
        return await cmdServe(rest, stdout, stderr);
      case 'worker':
        return await cmdWorker(rest, stdout, stderr);
      case 'bench':
        return await cmdBench(rest, stdout);
      default:
        throw new CliError(`Unknown command "${command}". Run "reelforge --help" for usage.`);
    }
  } catch (error) {
    if (error instanceof CliError) {
      stderr.write(`Error: ${error.message}\n`);
      if (error.exitCode === 2) stderr.write(`Run "reelforge ${command} --help" for usage.\n`);
      return error.exitCode;
    }
    if (error instanceof ValidationError) {
      stderr.write(`Invalid video definition (${error.issues.length} issue${error.issues.length === 1 ? '' : 's'}):\n`);
      for (const issue of error.issues.slice(0, 20)) stderr.write(`  ${issue.path || '<root>'}: ${issue.message}\n`);
      if (error.issues.length > 20) stderr.write(`  ... and ${error.issues.length - 20} more\n`);
      return 1;
    }
    const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code: unknown }).code) : '';
    stderr.write(`Error${code ? ` [${code}]` : ''}: ${errorMessage(error)}\n`);
    return 1;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`Fatal: ${errorMessage(error)}\n`);
      process.exitCode = 1;
    },
  );
}

export { parseCommandArgs, usageFor };
