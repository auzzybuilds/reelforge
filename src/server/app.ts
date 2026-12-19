/**
 * HTTP + WebSocket API for the render service, plus the static studio page.
 *
 * Security model: the API is meant for local or trusted-network use. It binds to loopback
 * by default, rejects foreign Host headers while bound to loopback (DNS rebinding guard),
 * checks the Origin header on mutations and WebSocket upgrades, never serves files outside
 * the output directory, and never runs scene files unless explicitly enabled.
 */

import { EventEmitter } from 'node:events';
import { createReadStream, readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { errorMessage } from '../errors.js';
import { sanitizeJobOptions } from '../jobs/queue.js';
import type { JobStore } from '../jobs/store.js';
import { isTerminalStatus, toPublicJob, type JobRecord, type NewJobInput } from '../jobs/types.js';
import type { JobQueue } from '../jobs/queue.js';
import { listTemplates, type TemplateSummary } from '../templates/index.js';
import { validateVideo } from '../validate.js';
import { PACKAGE_NAME, VERSION } from '../version.js';

export interface AppOptions {
  readonly store: JobStore;
  readonly queue: JobQueue;
  /** Directory that holds finished MP4 files. Only files inside it are served. */
  readonly outputDir: string;
  /** Templates exposed to clients. Defaults to the built-in templates. */
  readonly templates?: readonly TemplateSummary[];
  /** Directory with the studio assets (index.html, app.js, styles.css). */
  readonly studioDir?: string;
  /** Allow POST /api/jobs with a `scenePath`. Defaults to false. */
  readonly allowSceneFiles?: boolean;
  /** Longest long-poll wait for GET /api/jobs/:id/events, in milliseconds. Defaults to 15000. */
  readonly longPollMs?: number;
  /**
   * How often, in milliseconds, the app checks the store for job changes made by worker processes
   * while a WebSocket client or a long-poll waiter is listening. 0 disables the poller (useful when
   * every job runs in this process). Defaults to 250.
   */
  readonly externalPollMs?: number;
  /** WebSocket ping interval. Defaults to 30000. */
  readonly wsHeartbeatMs?: number;
  readonly logger?: (message: string) => void;
}

export interface ListeningAddress {
  readonly url: string;
  readonly host: string;
  readonly port: number;
}

export interface ReelforgeApp {
  readonly server: http.Server;
  /** Start listening. Resolves with the bound address. */
  listen(port?: number, host?: string): Promise<ListeningAddress>;
  /** Close WebSockets, the HTTP server and queue listeners. Does not stop the queue or the store. */
  close(): Promise<void>;
}

interface StudioAssets {
  readonly index: Buffer;
  readonly appJs: Buffer;
  readonly stylesCss: Buffer;
}

const DEFAULT_PORT = 4310;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_CLIENTS = 200;
const JOB_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const HTML_CSP =
  "default-src 'self'; img-src 'self' data: blob:; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self' ws: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function defaultStudioDir(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'studio');
}

function loadStudio(dir: string): StudioAssets {
  try {
    return {
      index: readFileSync(path.join(dir, 'index.html')),
      appJs: readFileSync(path.join(dir, 'app.js')),
      stylesCss: readFileSync(path.join(dir, 'styles.css')),
    };
  } catch (error) {
    throw new Error(`Studio assets are missing from ${dir}: ${errorMessage(error)}. Run "npm run build" to copy them.`);
  }
}

/**
 * Parse a single-range `Range` header.
 * Returns null when there is no header, `'invalid'` when it cannot be served, or the inclusive byte range.
 */
export function parseRangeHeader(header: string | undefined, size: number): { start: number; end: number } | 'invalid' | null {
  if (header === undefined || header.trim() === '') return null;
  if (size <= 0) return 'invalid';
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return 'invalid';
  const [, startText = '', endText = ''] = match;
  if (startText === '' && endText === '') return 'invalid';
  if (startText === '') {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return 'invalid';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startText);
  if (!Number.isSafeInteger(start) || start < 0 || start >= size) return 'invalid';
  let end = endText === '' ? size - 1 : Number(endText);
  if (!Number.isSafeInteger(end)) return 'invalid';
  end = Math.min(end, size - 1);
  if (end < start) return 'invalid';
  return { start, end };
}

function isInsideDir(root: string, file: string): boolean {
  const rel = path.relative(root, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function formatUrl(host: string, port: number): string {
  const h = host === '0.0.0.0' || host === '::' || host === '' ? '127.0.0.1' : host;
  return `http://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}:${port}`;
}

type BodyResult = { ok: true; value: unknown } | { ok: false; status: number; code: string; message: string };

function readJsonBody(req: IncomingMessage, limit: number): Promise<BodyResult> {
  return new Promise<BodyResult>((resolve) => {
    const contentType = (req.headers['content-type'] ?? '').toLowerCase();
    if (!contentType.startsWith('application/json')) {
      req.resume();
      resolve({ ok: false, status: 415, code: 'ERR_UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' });
      return;
    }
    let settled = false;
    let tooLarge = false;
    let size = 0;
    const chunks: Buffer[] = [];
    const finish = (result: BodyResult): void => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        finish({ ok: false, status: 413, code: 'ERR_BODY_TOO_LARGE', message: `Request body is larger than ${limit} bytes` });
        return;
      }
      if (size === 0) {
        finish({ ok: false, status: 400, code: 'ERR_INVALID_JSON', message: 'Request body must be JSON' });
        return;
      }
      try {
        finish({ ok: true, value: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch {
        finish({ ok: false, status: 400, code: 'ERR_INVALID_JSON', message: 'Request body is not valid JSON' });
      }
    });
    req.on('aborted', () => finish({ ok: false, status: 400, code: 'ERR_BODY_ABORTED', message: 'Request was aborted' }));
    req.on('error', () => finish({ ok: false, status: 400, code: 'ERR_BODY_ABORTED', message: 'Request stream failed' }));
  });
}

const POST_JOB_KEYS = ['template', 'scenePath', 'spec', 'title', 'options', 'maxAttempts'] as const;

export function createApp(options: AppOptions): ReelforgeApp {
  const { store, queue } = options;
  const outputRoot = path.resolve(options.outputDir);
  const templates = options.templates ?? listTemplates();
  const allowSceneFiles = options.allowSceneFiles ?? false;
  const longPollMs = options.longPollMs ?? 15_000;
  const wsHeartbeatMs = options.wsHeartbeatMs ?? 30_000;
  const log = options.logger ?? (() => undefined);
  const studio = loadStudio(options.studioDir ?? defaultStudioDir());
  const startedAt = Date.now();

  let boundHostname: string | null = null;
  let listening = false;
  let closing: Promise<void> | null = null;

  const hostAllowed = (req: IncomingMessage): boolean => {
    const host = req.headers.host;
    if (!host) return false;
    let hostname: string;
    try {
      hostname = new URL(`http://${host}`).hostname;
    } catch {
      return false;
    }
    if (boundHostname === null) return isLoopbackHostname(hostname);
    if (!isLoopbackHostname(boundHostname)) return true; // explicitly bound to a non-loopback address
    return isLoopbackHostname(hostname);
  };

  const originAllowed = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (origin === undefined) return true;
    try {
      const o = new URL(origin);
      const h = new URL(`http://${req.headers.host ?? ''}`);
      return (o.protocol === 'http:' || o.protocol === 'https:') && o.host === h.host;
    } catch {
      return false;
    }
  };

  const baseHeaders = (res: ServerResponse): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  };

  const sendJson = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void => {
    const data = Buffer.from(JSON.stringify(body));
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': data.length,
      'Cache-Control': 'no-store',
      ...headers,
    });
    res.end(data);
  };

  const sendError = (res: ServerResponse, status: number, code: string, message: string, extra: Record<string, unknown> = {}): void => {
    sendJson(res, status, { error: { code, message, ...extra } });
  };

  const sendMethodNotAllowed = (res: ServerResponse, allowed: readonly string[]): void => {
    sendJson(
      res,
      405,
      { error: { code: 'ERR_METHOD_NOT_ALLOWED', message: `Use ${allowed.join(' or ')} for this resource` } },
      { Allow: allowed.join(', ') },
    );
  };

  const handlePostJob = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (!originAllowed(req)) {
      sendError(res, 403, 'ERR_ORIGIN', 'Cross-origin requests are not allowed');
      return;
    }
    const body = await readJsonBody(req, MAX_BODY_BYTES);
    if (!body.ok) {
      if (body.status === 413) res.setHeader('Connection', 'close');
      sendError(res, body.status, body.code, body.message);
      return;
    }
    if (!isPlainObject(body.value)) {
      sendError(res, 400, 'ERR_INVALID_INPUT', 'Request body must be a JSON object');
      return;
    }
    for (const key of Object.keys(body.value)) {
      if (!(POST_JOB_KEYS as readonly string[]).includes(key)) {
        sendError(res, 400, 'ERR_UNKNOWN_FIELD', `Unknown field "${key}". Allowed: ${POST_JOB_KEYS.join(', ')}`);
        return;
      }
    }
    const raw = body.value;
    const sources = [raw.template !== undefined, raw.scenePath !== undefined, raw.spec !== undefined].filter(Boolean).length;
    if (sources !== 1) {
      sendError(res, 400, 'ERR_INVALID_INPUT', 'Provide exactly one of "template", "scenePath" or "spec"');
      return;
    }
    const input: { -readonly [K in keyof NewJobInput]: NewJobInput[K] } = {};
    if (raw.template !== undefined) {
      if (typeof raw.template !== 'string') {
        sendError(res, 400, 'ERR_INVALID_INPUT', '"template" must be a string');
        return;
      }
      if (!templates.some((t) => t.name === raw.template)) {
        sendError(res, 404, 'ERR_UNKNOWN_TEMPLATE', `Unknown template "${raw.template}"`, {
          available: templates.map((t) => t.name),
        });
        return;
      }
      input.template = raw.template;
    }
    if (raw.scenePath !== undefined) {
      if (!allowSceneFiles) {
        sendError(res, 403, 'ERR_SCENE_FILES_DISABLED', 'Scene file jobs are disabled. Start the server with --allow-scene-files to enable them.');
        return;
      }
      if (typeof raw.scenePath !== 'string') {
        sendError(res, 400, 'ERR_INVALID_INPUT', '"scenePath" must be a string');
        return;
      }
      input.scenePath = raw.scenePath;
    }
    if (raw.spec !== undefined) {
      const issues = validateVideo(raw.spec);
      if (issues.length > 0) {
        sendError(res, 400, 'ERR_INVALID_SCENE', 'The scene definition is not valid', { issues: issues.slice(0, 20) });
        return;
      }
      input.spec = raw.spec as NonNullable<NewJobInput['spec']>;
    }
    if (raw.title !== undefined) {
      if (typeof raw.title !== 'string') {
        sendError(res, 400, 'ERR_INVALID_INPUT', '"title" must be a string');
        return;
      }
      input.title = raw.title;
    }
    if (raw.options !== undefined) {
      try {
        input.options = sanitizeJobOptions(raw.options);
      } catch (error) {
        sendError(res, 400, 'ERR_INVALID_INPUT', errorMessage(error));
        return;
      }
    }
    if (raw.maxAttempts !== undefined) {
      if (typeof raw.maxAttempts !== 'number') {
        sendError(res, 400, 'ERR_INVALID_INPUT', '"maxAttempts" must be a number');
        return;
      }
      input.maxAttempts = raw.maxAttempts;
    }
    try {
      const job = await queue.submit(input);
      sendJson(res, 201, { job: toPublicJob(job) });
    } catch (error) {
      if (error instanceof TypeError) {
        sendError(res, 400, 'ERR_INVALID_INPUT', error.message);
        return;
      }
      throw error;
    }
  };

  // ---- job change bus ----
  // Job changes come from two places: the in-process queue (when this server also runs jobs) and
  // worker processes that only write to the shared store. A small store poller, started lazily
  // while somebody is listening (a WebSocket client or a long-poll waiter) and stopped when nobody
  // is, bridges the second case so live progress works with forked workers too.
  interface Client {
    readonly ws: WebSocket;
    jobId: string | null;
    alive: boolean;
  }
  const clients = new Set<Client>();
  const jobEvents = new EventEmitter();
  jobEvents.setMaxListeners(0);
  const seen = new Map<string, string>();
  let seenPruneAt = 0;
  const signatureOf = (job: JobRecord): string =>
    `${job.status}|${job.updatedAt}|${job.workerId ?? ''}|${job.cancelRequested ? 1 : 0}|${job.progress.percent}`;
  const publish = (job: JobRecord): void => {
    const signature = signatureOf(job);
    if (seen.get(job.id) === signature) return;
    seen.set(job.id, signature);
    jobEvents.emit('job', job);
  };
  const onQueueJob = (job: JobRecord): void => publish(job);
  queue.on('job', onQueueJob);

  const broadcast = (job: JobRecord): void => {
    let payload: string | null = null;
    const terminal = isTerminalStatus(job.status);
    for (const client of clients) {
      if (client.jobId !== null && client.jobId !== job.id) continue;
      if (client.ws.readyState !== client.ws.OPEN) continue;
      // Drop progress updates for a client that is not reading. Terminal updates are always sent.
      if (!terminal && client.ws.bufferedAmount > 512 * 1024) continue;
      if (payload === null) payload = JSON.stringify({ type: 'job', job: toPublicJob(job) });
      client.ws.send(payload);
    }
  };
  jobEvents.on('job', broadcast);

  const externalPollMs = options.externalPollMs ?? 250;
  let pollTimer: NodeJS.Timeout | null = null;
  let polling = false;
  let primed = false;
  const pollStore = async (): Promise<void> => {
    if (polling) return;
    polling = true;
    try {
      const jobs = await store.list(200);
      if (!primed) {
        // First poll only records what is already there; those jobs are not news to anyone.
        primed = true;
        for (const job of jobs) seen.set(job.id, signatureOf(job));
        return;
      }
      for (const job of jobs) publish(job);
      if (seen.size > 200 && Date.now() >= seenPruneAt) {
        const live = new Set(jobs.map((j) => j.id));
        for (const key of [...seen.keys()]) if (!live.has(key)) seen.delete(key);
        seenPruneAt = Date.now() + 30_000;
      }
    } catch (error) {
      log(`[reelforge api] job store poll failed: ${errorMessage(error)}`);
    } finally {
      polling = false;
    }
  };
  const hasListeners = (): boolean => clients.size > 0 || jobEvents.listenerCount('job') > 1;
  const stopPollingIfIdle = (): void => {
    if (hasListeners() || pollTimer === null) return;
    clearInterval(pollTimer);
    pollTimer = null;
  };
  const startPolling = (): void => {
    if (pollTimer !== null || externalPollMs <= 0) return;
    pollTimer = setInterval(() => {
      if (hasListeners()) void pollStore();
      else stopPollingIfIdle();
    }, externalPollMs);
    pollTimer.unref?.();
    void pollStore();
  };

  const handleEvents = async (id: string, url: URL, res: ServerResponse): Promise<void> => {
    const job = await store.get(id);
    if (!job) {
      sendError(res, 404, 'ERR_NOT_FOUND', `No job with id ${id}`);
      return;
    }
    const waitRaw = url.searchParams.get('wait');
    let waitMs = 0;
    if (waitRaw !== null) {
      if (waitRaw === '' || waitRaw === 'true') waitMs = longPollMs;
      else {
        const parsed = Number(waitRaw);
        if (!Number.isFinite(parsed) || parsed < 0) {
          sendError(res, 400, 'ERR_INVALID_QUERY', '"wait" must be a number of milliseconds');
          return;
        }
        waitMs = Math.min(longPollMs, Math.floor(parsed));
      }
    }
    const sinceRaw = url.searchParams.get('since');
    let since: number | null = null;
    if (sinceRaw !== null) {
      const parsed = Number(sinceRaw);
      if (!Number.isFinite(parsed)) {
        sendError(res, 400, 'ERR_INVALID_QUERY', '"since" must be a timestamp in milliseconds');
        return;
      }
      since = parsed;
    }
    const shouldWait = waitMs > 0 && !isTerminalStatus(job.status) && (since === null || job.updatedAt <= since);
    if (shouldWait) {
      // The waiter already knows this exact state; do not treat its own poll snapshot as a change.
      seen.set(job.id, signatureOf(job));
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          jobEvents.off('job', onJob);
          res.off('close', finish);
          res.off('error', finish);
          stopPollingIfIdle();
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        const onJob = (changed: JobRecord): void => {
          if (changed.id === id) finish();
        };
        jobEvents.on('job', onJob);
        res.on('close', finish);
        res.on('error', finish);
        startPolling();
      });
      if (res.writableEnded || res.destroyed) return;
    }
    const latest = await store.get(id);
    if (!latest) {
      sendError(res, 404, 'ERR_NOT_FOUND', `No job with id ${id}`);
      return;
    }
    sendJson(res, 200, { job: toPublicJob(latest) });
  };

  const handleVideo = async (id: string, req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const job = await store.get(id);
    if (!job) {
      sendError(res, 404, 'ERR_NOT_FOUND', `No job with id ${id}`);
      return;
    }
    if (job.status !== 'succeeded') {
      sendError(res, 409, 'ERR_NOT_READY', `Job is ${job.status}; the video is available after it succeeds`);
      return;
    }
    const declared = job.outputPath ? path.resolve(job.outputPath) : null;
    if (!declared || !isInsideDir(outputRoot, declared)) {
      sendError(res, 404, 'ERR_NOT_FOUND', 'The output file for this job is not available');
      return;
    }
    let info;
    try {
      info = await stat(declared);
    } catch {
      sendError(res, 410, 'ERR_FILE_MISSING', 'The output file is no longer on disk');
      return;
    }
    if (!info.isFile()) {
      sendError(res, 410, 'ERR_FILE_MISSING', 'The output path is not a regular file');
      return;
    }
    const etag = `"rf-${info.size}-${Math.floor(info.mtimeMs)}"`;
    const headers: Record<string, string | number> = {
      'Content-Type': 'video/mp4',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=0, must-revalidate',
      ETag: etag,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'private, max-age=0, must-revalidate' });
      res.end();
      return;
    }
    const range = parseRangeHeader(req.headers.range, info.size);
    if (range === 'invalid') {
      res.writeHead(416, { ...headers, 'Content-Range': `bytes */${info.size}` });
      res.end();
      return;
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : info.size - 1;
    const status = range ? 206 : 200;
    const responseHeaders: Record<string, string | number> = { ...headers, 'Content-Length': end - start + 1 };
    if (range) responseHeaders['Content-Range'] = `bytes ${start}-${end}/${info.size}`;
    res.writeHead(status, responseHeaders);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = createReadStream(declared, { start, end });
    stream.on('error', () => {
      res.destroy();
    });
    res.on('close', () => {
      stream.destroy();
    });
    stream.pipe(res);
  };

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    baseHeaders(res);
    const method = req.method ?? 'GET';
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendError(res, 400, 'ERR_URL', 'Malformed request URL');
      return;
    }
    if (!hostAllowed(req)) {
      sendError(res, 403, 'ERR_HOST', 'Host header is not allowed');
      return;
    }
    const pathname = url.pathname;

    // ---- studio ----
    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') return sendMethodNotAllowed(res, ['GET', 'HEAD']);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': studio.index.length,
        'Content-Security-Policy': HTML_CSP,
        'Cache-Control': 'no-cache',
      });
      res.end(method === 'HEAD' ? undefined : studio.index);
      return;
    }
    if (pathname === '/assets/app.js' || pathname === '/assets/styles.css') {
      if (method !== 'GET' && method !== 'HEAD') return sendMethodNotAllowed(res, ['GET', 'HEAD']);
      const isJs = pathname.endsWith('app.js');
      const body = isJs ? studio.appJs : studio.stylesCss;
      res.writeHead(200, {
        'Content-Type': isJs ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
        'Content-Length': body.length,
        'Cache-Control': 'no-cache',
      });
      res.end(method === 'HEAD' ? undefined : body);
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }

    // ---- API ----
    if (pathname === '/api/health') {
      if (method !== 'GET' && method !== 'HEAD') return sendMethodNotAllowed(res, ['GET', 'HEAD']);
      sendJson(res, 200, {
        ok: true,
        name: PACKAGE_NAME,
        version: VERSION,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
        allowSceneFiles,
        templates: templates.map((t) => t.name),
      });
      return;
    }
    if (pathname === '/api/templates') {
      if (method !== 'GET' && method !== 'HEAD') return sendMethodNotAllowed(res, ['GET', 'HEAD']);
      sendJson(res, 200, { templates });
      return;
    }
    if (pathname === '/api/jobs') {
      if (method === 'POST') {
        await handlePostJob(req, res);
        return;
      }
      if (method === 'GET' || method === 'HEAD') {
        const rawLimit = url.searchParams.get('limit');
        let limit = 50;
        if (rawLimit !== null) {
          const parsed = Number(rawLimit);
          if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
            sendError(res, 400, 'ERR_INVALID_QUERY', '"limit" must be an integer between 1 and 200');
            return;
          }
          limit = parsed;
        }
        const jobs = await store.list(limit);
        sendJson(res, 200, { jobs: jobs.map(toPublicJob) });
        return;
      }
      return sendMethodNotAllowed(res, ['GET', 'POST', 'HEAD']);
    }

    const jobMatch = /^\/api\/jobs\/([^/]+)(?:\/(events|video))?$/.exec(pathname);
    if (jobMatch) {
      let id: string;
      try {
        id = decodeURIComponent(jobMatch[1]!);
      } catch {
        sendError(res, 400, 'ERR_URL', 'Malformed job id');
        return;
      }
      if (!JOB_ID_PATTERN.test(id)) {
        sendError(res, 404, 'ERR_NOT_FOUND', 'No such job');
        return;
      }
      const sub = jobMatch[2];
      if (sub === undefined) {
        if (method === 'GET' || method === 'HEAD') {
          const job = await store.get(id);
          if (!job) sendError(res, 404, 'ERR_NOT_FOUND', `No job with id ${id}`);
          else sendJson(res, 200, { job: toPublicJob(job) });
          return;
        }
        if (method === 'DELETE') {
          if (!originAllowed(req)) {
            sendError(res, 403, 'ERR_ORIGIN', 'Cross-origin requests are not allowed');
            return;
          }
          const result = await queue.cancel(id);
          if (result.outcome === 'not_found') {
            sendError(res, 404, 'ERR_NOT_FOUND', `No job with id ${id}`);
            return;
          }
          if (result.outcome === 'finished') {
            sendError(res, 409, 'ERR_ALREADY_FINISHED', 'The job already finished and cannot be cancelled', {
              job: result.job ? toPublicJob(result.job) : null,
            });
            return;
          }
          sendJson(res, 202, { outcome: result.outcome, job: result.job ? toPublicJob(result.job) : null });
          return;
        }
        return sendMethodNotAllowed(res, ['GET', 'DELETE', 'HEAD']);
      }
      if (sub === 'events') {
        if (method !== 'GET' && method !== 'HEAD') return sendMethodNotAllowed(res, ['GET', 'HEAD']);
        await handleEvents(id, url, res);
        return;
      }
      if (sub === 'video') {
        if (method !== 'GET' && method !== 'HEAD') return sendMethodNotAllowed(res, ['GET', 'HEAD']);
        await handleVideo(id, req, res);
        return;
      }
    }

    sendError(res, 404, 'ERR_NOT_FOUND', 'Not found');
  };

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((error: unknown) => {
      log(`[reelforge api] ${req.method} ${req.url}: ${errorMessage(error)}`);
      if (!res.headersSent) {
        baseHeaders(res);
        sendError(res, 500, 'ERR_INTERNAL', 'Internal server error');
      } else {
        res.destroy();
      }
    });
  });

  // ---- WebSocket ----
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096, perMessageDeflate: false });

  const rejectUpgrade = (socket: Duplex, status: string, reason: string): void => {
    try {
      socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    } catch {
      // Ignore write errors on a dying socket.
    }
    socket.destroy();
  };

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      rejectUpgrade(socket, '400', 'Bad Request');
      return;
    }
    if (pathname !== '/ws') return rejectUpgrade(socket, '404', 'Not Found');
    if (!hostAllowed(req) || !originAllowed(req)) return rejectUpgrade(socket, '403', 'Forbidden');
    if (clients.size >= MAX_CLIENTS) return rejectUpgrade(socket, '503', 'Service Unavailable');
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    let jobId: string | null = null;
    try {
      const filter = new URL(req.url ?? '/ws', 'http://localhost').searchParams.get('jobId');
      if (filter !== null && JOB_ID_PATTERN.test(filter)) jobId = filter;
    } catch {
      jobId = null;
    }
    const client: Client = { ws, jobId, alive: true };
    clients.add(client);
    startPolling();
    ws.on('pong', () => {
      client.alive = true;
    });
    ws.on('message', (data) => {
      let message: unknown;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (!isPlainObject(message)) return;
      if (message.type === 'ping') {
        ws.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (message.type === 'subscribe') {
        if (message.jobId === null || message.jobId === undefined) client.jobId = null;
        else if (typeof message.jobId === 'string' && JOB_ID_PATTERN.test(message.jobId)) client.jobId = message.jobId;
      }
    });
    ws.on('close', () => {
      clients.delete(client);
      stopPollingIfIdle();
    });
    ws.on('error', () => {
      clients.delete(client);
      ws.terminate();
      stopPollingIfIdle();
    });
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'hello', name: PACKAGE_NAME, version: VERSION, time: Date.now() }));
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of clients) {
      if (!client.alive) {
        client.ws.terminate();
        clients.delete(client);
        continue;
      }
      client.alive = false;
      try {
        client.ws.ping();
      } catch {
        client.ws.terminate();
        clients.delete(client);
      }
    }
  }, wsHeartbeatMs);
  heartbeat.unref?.();

  return {
    server,
    listen(port = DEFAULT_PORT, host = '127.0.0.1'): Promise<ListeningAddress> {
      return new Promise<ListeningAddress>((resolve, reject) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening);
          reject(error);
        };
        const onListening = (): void => {
          server.off('error', onError);
          server.on('error', (error) => log(`[reelforge api] server error: ${errorMessage(error)}`));
          const address = server.address();
          const actualPort = address && typeof address === 'object' ? address.port : port;
          boundHostname = address && typeof address === 'object' ? address.address : host;
          listening = true;
          resolve({ url: formatUrl(host, actualPort), host, port: actualPort });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },
    close(): Promise<void> {
      if (closing) return closing;
      closing = (async () => {
        clearInterval(heartbeat);
        if (pollTimer !== null) clearInterval(pollTimer);
        pollTimer = null;
        queue.off('job', onQueueJob);
        jobEvents.removeAllListeners();
        for (const client of clients) client.ws.terminate();
        clients.clear();
        await new Promise<void>((resolve) => {
          wss.close(() => resolve());
        });
        if (listening) {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections?.();
          });
        }
        listening = false;
      })();
      return closing;
    },
  };
}
