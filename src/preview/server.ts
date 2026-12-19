/**
 * Frame-by-frame preview server. It serves one read-only HTML page that embeds the compiled
 * video and the browser runtime, so playback and scrubbing run locally in the browser without
 * a render round trip. The page is self-contained and uses a strict CSP.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { RUNTIME_SOURCE, STAGE_CSS } from '../browser/runtime.js';
import { compileVideo, type CompiledVideo } from '../compile.js';
import type { Video } from '../types.js';

export interface PreviewServerOptions {
  /** Video definition or compiled video. */
  readonly video: Video | CompiledVideo | unknown;
  /** Port to bind. 0 picks a free port. Defaults to 5173. */
  readonly port?: number;
  /** Host to bind. Defaults to `127.0.0.1`. */
  readonly host?: string;
  readonly baseDir?: string;
  readonly allowRemoteImages?: boolean;
}

export interface PreviewServer {
  readonly url: string;
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: https: http:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** JSON that is safe to place inside an inline <script> element. */
export function serializeForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

const PREVIEW_UI_SCRIPT = `(function () {
  'use strict';
  var video = window.__RF_VIDEO__;
  var rf = window.__reelforge;
  var W = video.meta.width, H = video.meta.height, fps = video.timeline.fps, total = video.timeline.totalFrames;
  var segs = video.timeline.segments;
  var frame = 0, playing = false, raf = 0, lastTick = 0, carry = 0;
  var viewport = document.getElementById('viewport');
  var root = document.getElementById('rf-root');
  var slider = document.getElementById('slider');
  var playBtn = document.getElementById('play');
  var readout = document.getElementById('readout');
  var sceneLabel = document.getElementById('scene');
  slider.max = String(total - 1);

  function fit() {
    var vw = viewport.clientWidth, vh = viewport.clientHeight;
    if (vw <= 0 || vh <= 0) return;
    var s = Math.min(vw / W, vh / H);
    root.style.transform = 'scale(' + s + ')';
    root.style.left = Math.round((vw - W * s) / 2) + 'px';
    root.style.top = Math.round((vh - H * s) / 2) + 'px';
  }

  function sceneAt(t) {
    var idx = 0;
    for (var i = segs.length - 1; i >= 0; i--) { if (t >= segs[i].start - 1e-9) { idx = i; break; } }
    var seg = segs[idx];
    var label = 'Scene ' + (idx + 1) + ' · ' + seg.id;
    if (seg.transitionIn && t < seg.transitionEnd - 1e-9) label += '  (transition: ' + seg.transitionIn.type + ')';
    return label;
  }

  function paint(f) {
    frame = Math.max(0, Math.min(total - 1, Math.round(f)));
    rf.paint(frame);
    slider.value = String(frame);
    readout.textContent = 'Frame ' + frame + ' / ' + (total - 1) + '  ·  ' + (frame / fps).toFixed(2) + 's';
    sceneLabel.textContent = sceneAt(frame / fps);
  }

  function tick(ts) {
    if (!playing) return;
    if (!lastTick) lastTick = ts;
    carry += ts - lastTick;
    lastTick = ts;
    var frameMs = 1000 / fps;
    var step = Math.floor(carry / frameMs);
    if (step > 0) {
      carry -= step * frameMs;
      var next = frame + step;
      if (next >= total) next = 0;
      paint(next);
    }
    raf = requestAnimationFrame(tick);
  }

  function setPlaying(value) {
    playing = value;
    playBtn.textContent = value ? 'Pause' : 'Play';
    playBtn.setAttribute('aria-pressed', String(value));
    if (value) {
      lastTick = 0;
      carry = 0;
      raf = requestAnimationFrame(tick);
    } else {
      cancelAnimationFrame(raf);
    }
  }

  slider.addEventListener('input', function () { setPlaying(false); paint(Number(slider.value)); });
  document.getElementById('prev').addEventListener('click', function () { setPlaying(false); paint(frame - 1); });
  document.getElementById('next').addEventListener('click', function () { setPlaying(false); paint(frame + 1); });
  document.getElementById('first').addEventListener('click', function () { setPlaying(false); paint(0); });
  document.getElementById('last').addEventListener('click', function () { setPlaying(false); paint(total - 1); });
  playBtn.addEventListener('click', function () { setPlaying(!playing); });
  document.addEventListener('keydown', function (e) {
    if (e.code === 'Space') { e.preventDefault(); setPlaying(!playing); }
    else if (e.code === 'ArrowLeft') { e.preventDefault(); setPlaying(false); paint(frame - 1); }
    else if (e.code === 'ArrowRight') { e.preventDefault(); setPlaying(false); paint(frame + 1); }
    else if (e.code === 'Home') { e.preventDefault(); setPlaying(false); paint(0); }
    else if (e.code === 'End') { e.preventDefault(); setPlaying(false); paint(total - 1); }
  });
  window.addEventListener('resize', fit);

  rf.init(video).then(function () {
    fit();
    paint(0);
    document.getElementById('loading').hidden = true;
  }, function (error) {
    document.getElementById('loading').textContent = 'Preview failed to load: ' + error.message;
  });
})();`;

const PREVIEW_CSS = `
*{box-sizing:border-box}
html,body{margin:0;height:100%;background:#070a13;color:#eef2ff;font-family:"Inter","Liberation Sans","Helvetica Neue",Arial,"DejaVu Sans",sans-serif;overflow:hidden}
body{display:flex;flex-direction:column}
header{display:flex;align-items:baseline;justify-content:space-between;gap:16px;padding:16px 22px 10px;flex-wrap:wrap}
header h1{margin:0;font-size:17px;font-weight:800}
header p{margin:0;color:#94a3c8;font-size:13px}
#scene{color:#94a3c8;font-size:13px}
#viewport{position:relative;flex:1;min-height:0;margin:0 18px;border-radius:16px;overflow:hidden;background:radial-gradient(circle at 50% 40%,#101833,#05070e 75%);border:1px solid rgba(255,255,255,.08)}
#rf-root{position:absolute;left:0;top:0;transform-origin:0 0;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.55)}
#loading{position:absolute;inset:0;display:grid;place-items:center;color:#94a3c8;font-size:14px;background:rgba(7,10,19,.7)}
#loading[hidden]{display:none}
.controls{display:flex;align-items:center;gap:10px;padding:14px 22px 18px;flex-wrap:wrap}
.controls button{font-family:inherit;font-size:13px;font-weight:700;color:#eef2ff;background:rgba(255,255,255,.06);border:1px solid rgba(255,255,255,.12);border-radius:10px;padding:8px 14px;cursor:pointer}
.controls button:hover{background:rgba(255,255,255,.12)}
.controls button:focus-visible{outline:2px solid #a5c0ff;outline-offset:2px}
.controls button#play{background:linear-gradient(135deg,#5b8cff,#8b5cf6);border-color:transparent}
#slider{flex:1;min-width:180px;accent-color:#5b8cff}
#readout{font-family:"DejaVu Sans Mono","Liberation Mono",Menlo,Consolas,monospace;font-size:12.5px;color:#b9c7ea;min-width:230px;text-align:right}
`;

/** Build the standalone preview page for a compiled video. */
export function buildPreviewHtml(compiled: CompiledVideo): string {
  const title = `Reelforge preview · ${compiled.meta.name}`;
  const meta = `${compiled.meta.name} · ${compiled.meta.width}×${compiled.meta.height} · ${compiled.meta.fps} fps · ${compiled.timeline.totalFrames} frames · ${compiled.timeline.duration.toFixed(2)}s`;
  const escapeHtml = (text: string): string =>
    text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>${STAGE_CSS}
${PREVIEW_CSS}</style>
</head>
<body>
<header>
  <h1>Reelforge preview</h1>
  <p>${escapeHtml(meta)}</p>
  <p id="scene"></p>
</header>
<div id="viewport">
  <div id="rf-root"></div>
  <div id="loading">Loading preview…</div>
</div>
<div class="controls">
  <button type="button" id="first" title="First frame (Home)">⏮</button>
  <button type="button" id="prev" title="Previous frame (Left arrow)">◀</button>
  <button type="button" id="play" aria-pressed="false" title="Play or pause (Space)">Play</button>
  <button type="button" id="next" title="Next frame (Right arrow)">▶</button>
  <button type="button" id="last" title="Last frame (End)">⏭</button>
  <input type="range" id="slider" min="0" max="1" step="1" value="0" aria-label="Frame">
  <span id="readout"></span>
</div>
<script>window.__RF_VIDEO__ = ${serializeForInlineScript(compiled)};</script>
<script>${RUNTIME_SOURCE}</script>
<script>${PREVIEW_UI_SCRIPT}</script>
</body>
</html>`;
}

function isCompiled(value: unknown): value is CompiledVideo {
  return typeof value === 'object' && value !== null && 'timeline' in value && 'meta' in value && Array.isArray((value as CompiledVideo).scenes);
}

function isLoopback(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

function hostAllowed(req: IncomingMessage, boundHostname: string): boolean {
  const host = req.headers.host;
  if (!host) return false;
  let hostname: string;
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  if (isLoopback(boundHostname)) return isLoopback(hostname);
  return true;
}

/** Start the preview server. Resolves once the server is listening. */
export async function startPreviewServer(options: PreviewServerOptions): Promise<PreviewServer> {
  const compiled = isCompiled(options.video)
    ? options.video
    : await compileVideo(options.video, { baseDir: options.baseDir, allowRemoteImages: options.allowRemoteImages });
  const html = Buffer.from(buildPreviewHtml(compiled), 'utf8');
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 5173;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('port must be an integer between 0 and 65535');

  let boundHostname = host;
  let listening = false;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    if (!hostAllowed(req, boundHostname)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Forbidden host');
      return;
    }
    let pathname = '/';
    try {
      pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad request');
      return;
    }
    const method = req.method ?? 'GET';
    if (pathname === '/' || pathname === '/index.html') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Method not allowed');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.length,
        'Content-Security-Policy': PREVIEW_CSP,
      });
      res.end(method === 'HEAD' ? undefined : html);
      return;
    }
    if (pathname === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      listening = true;
      const address = server.address();
      if (address && typeof address === 'object') boundHostname = address.address;
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  const urlHost = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const url = `http://${urlHost.includes(':') && !urlHost.startsWith('[') ? `[${urlHost}]` : urlHost}:${actualPort}/`;

  return {
    url,
    port: actualPort,
    host,
    close(): Promise<void> {
      return new Promise<void>((resolve) => {
        if (!listening) {
          resolve();
          return;
        }
        listening = false;
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
