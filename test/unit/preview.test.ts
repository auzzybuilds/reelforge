import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import { compileVideo } from '../../src/compile.js';
import { RUNTIME_SOURCE } from '../../src/browser/runtime.js';
import { buildPreviewHtml, serializeForInlineScript, startPreviewServer } from '../../src/preview/server.js';
import type { Video } from '../../src/types.js';
import { makeTempDir, tinyVideo } from '../helpers.js';

function rawGet(port: number, path: string, host?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers: host ? { Host: host } : {} }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('preview server', () => {
  it('escapes values for inline scripts', () => {
    const out = serializeForInlineScript({ text: '</script><script>alert(1)</script>', sep: '\u2028\u2029', amp: '&' });
    assert.doesNotMatch(out, /<\/script>/i);
    assert.doesNotMatch(out, /<!--/);
    assert.match(out, /\\u003c\/script\\u003e/);
    assert.match(out, /\\u2028/);
    assert.match(out, /\\u0026/);
    // The escaped form still parses back to the original data.
    assert.deepEqual(JSON.parse(out), { text: '</script><script>alert(1)</script>', sep: '\u2028\u2029', amp: '&' });
  });

  it('builds a self-contained page with the runtime, the video data and a CSP', async () => {
    const compiled = await compileVideo(tinyVideo());
    const html = buildPreviewHtml(compiled);
    assert.match(html, /<title>Reelforge preview · tiny<\/title>/);
    assert.ok(html.includes('window.__RF_VIDEO__ = '));
    assert.ok(html.includes('"totalFrames":36'));
    assert.ok(html.includes('__reelforge'));
    assert.ok(html.includes('id="slider"'));
    assert.ok(html.includes('id="play"'));
    assert.ok(!html.includes('http://') && !html.includes('https://'), 'the preview page must not load remote resources');
  });

  it('neutralises a scene that tries to break out of the inline script', async () => {
    const evil: Video = {
      ...tinyVideo(),
      meta: { name: '</script><script>window.pwned=1</script>', width: 320, height: 180, fps: 30 },
      scenes: [
        {
          id: 'x',
          duration: 0.2,
          layers: [{ type: 'text', text: '</script><img src=x onerror=alert(1)>', x: 100, y: 100 }],
        },
      ],
    };
    const compiled = await compileVideo(evil);
    const html = buildPreviewHtml(compiled);
    const scriptTags = html.match(/<\/script>/gi) ?? [];
    // Exactly the three script blocks of the page may close a script tag.
    assert.equal(scriptTags.length, 3);
    assert.doesNotMatch(html, /<img src=x/);
    assert.equal((html.match(/<script>/g) ?? []).length, 3);
  });

  it('serves the preview page on localhost with strict headers', async () => {
    const server = await startPreviewServer({ video: tinyVideo(), port: 0 });
    try {
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
      const page = await fetch(server.url);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-type') ?? '', /text\/html/);
      const csp = page.headers.get('content-security-policy') ?? '';
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'unsafe-inline'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(page.headers.get('referrer-policy'), 'no-referrer');
      const html = await page.text();
      assert.ok(html.includes(RUNTIME_SOURCE.slice(0, 120)));

      assert.equal((await fetch(`${server.url}favicon.ico`)).status, 204);
      assert.equal((await fetch(`${server.url}anything-else`)).status, 404);
      assert.equal((await fetch(server.url, { method: 'POST' })).status, 405);
    } finally {
      await server.close();
    }
  });

  it('rejects foreign Host headers while bound to loopback', async () => {
    const server = await startPreviewServer({ video: tinyVideo(), port: 0 });
    try {
      const bad = await rawGet(server.port, '/', 'evil.example');
      assert.equal(bad.status, 403);
      const good = await rawGet(server.port, '/', `127.0.0.1:${server.port}`);
      assert.equal(good.status, 200);
      const localhost = await rawGet(server.port, '/', `localhost:${server.port}`);
      assert.equal(localhost.status, 200);
    } finally {
      await server.close();
    }
  });

  it('compiles images relative to baseDir before embedding them', async () => {
    const temp = await makeTempDir();
    try {
      const { writeFile } = await import('node:fs/promises');
      const path = await import('node:path');
      const png = Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
        'base64',
      );
      await writeFile(path.join(temp.dir, 'dot.png'), png);
      const video: Video = {
        meta: { name: 'img', width: 320, height: 180, fps: 30 },
        scenes: [
          {
            duration: 0.2,
            layers: [{ type: 'image', src: 'dot.png', x: 160, y: 90, width: 64, height: 64 }],
          },
        ],
      };
      const server = await startPreviewServer({ video, port: 0, baseDir: temp.dir });
      try {
        const html = await (await fetch(server.url)).text();
        assert.ok(html.includes('data:image/png;base64,'));
        assert.doesNotMatch(html, /dot\.png/);
      } finally {
        await server.close();
      }
    } finally {
      await temp.cleanup();
    }
  });

  it('rejects invalid port values', async () => {
    await assert.rejects(() => startPreviewServer({ video: tinyVideo(), port: -1 }), RangeError);
    await assert.rejects(() => startPreviewServer({ video: tinyVideo(), port: 70000 }), RangeError);
  });
});
