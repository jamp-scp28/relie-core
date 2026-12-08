import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startWebServer } from '../web/server/http.mjs';

function rawRequest({ port, host = '127.0.0.1', method = 'GET', reqPath = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: host,
        port,
        method,
        path: reqPath,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('web/server/http.mjs', () => {
  it('starts on 127.0.0.1 with ephemeral port and generated token', async () => {
    const srv = await startWebServer();
    try {
      assert.equal(typeof srv.port, 'number');
      assert.ok(srv.port > 0);
      assert.equal(srv.url, `http://127.0.0.1:${srv.port}`);
      assert.equal(typeof srv.token, 'string');
      assert.ok(srv.token.length >= 16);
      assert.equal(typeof srv.close, 'function');
      assert.equal(typeof srv.broadcast, 'function');
    } finally {
      await srv.close();
    }
  });

  it('authenticates via ?t= (sets HttpOnly SameSite=Strict cookie), cookie, or x-relie-token', async () => {
    const srv = await startWebServer({
      token: 'secret-tok-123',
      handle: ({ pathname }) => (pathname === '/api/ping' ? { ok: true } : false),
    });
    try {
      // Unauthenticated -> 401
      const noAuth = await fetch(`${srv.url}/api/ping`);
      assert.equal(noAuth.status, 401);

      // Wrong x-relie-token -> 401
      const badHeader = await fetch(`${srv.url}/api/ping`, {
        headers: { 'x-relie-token': 'wrong' },
      });
      assert.equal(badHeader.status, 401);

      // Wrong ?t= -> 401
      const badQuery = await fetch(`${srv.url}/api/ping?t=wrong`);
      assert.equal(badQuery.status, 401);

      // Valid ?t= -> 200 + Set-Cookie HttpOnly; SameSite=Strict
      const viaQuery = await fetch(`${srv.url}/api/ping?t=secret-tok-123`);
      assert.equal(viaQuery.status, 200);
      assert.deepEqual(await viaQuery.json(), { ok: true });
      const setCookie = viaQuery.headers.get('set-cookie');
      assert.ok(setCookie, 'expected set-cookie header');
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /SameSite=Strict/i);
      assert.match(setCookie, /Max-Age=\d+/i);

      // Browser navigation without token gets an HTML connect form (not raw JSON)
      const browserNoAuth = await fetch(`${srv.url}/`, {
        headers: { accept: 'text/html' },
      });
      assert.equal(browserNoAuth.status, 401);
      assert.match(browserNoAuth.headers.get('content-type') || '', /text\/html/);
      const connectHtml = await browserNoAuth.text();
      assert.match(connectHtml, /<form[^>]*id="connect-form"/i);
      assert.match(connectHtml, /name="t"/i);

      // Subsequent request with cookie -> 200
      const cookiePair = setCookie.split(';')[0];
      const viaCookie = await fetch(`${srv.url}/api/ping`, {
        headers: { cookie: cookiePair },
      });
      assert.equal(viaCookie.status, 200);
      assert.deepEqual(await viaCookie.json(), { ok: true });

      // Valid x-relie-token -> 200
      const viaHeader = await fetch(`${srv.url}/api/ping`, {
        headers: { 'x-relie-token': 'secret-tok-123' },
      });
      assert.equal(viaHeader.status, 200);
      assert.deepEqual(await viaHeader.json(), { ok: true });
    } finally {
      await srv.close();
    }
  });

  it('returns 403 on foreign Host or foreign Origin', async () => {
    const srv = await startWebServer({
      token: 'tok-host',
      handle: ({ pathname }) => (pathname === '/api/ok' ? { ok: true } : false),
    });
    try {
      // Foreign Host header
      const foreignHost = await rawRequest({
        port: srv.port,
        reqPath: '/api/ok',
        headers: {
          host: `evil.com:${srv.port}`,
          'x-relie-token': 'tok-host',
        },
      });
      assert.equal(foreignHost.status, 403);

      // Foreign Origin header
      const foreignOrigin = await fetch(`${srv.url}/api/ok`, {
        headers: {
          'x-relie-token': 'tok-host',
          origin: 'http://evil.com',
        },
      });
      assert.equal(foreignOrigin.status, 403);

      // Wrong Origin port
      const wrongOriginPort = await fetch(`${srv.url}/api/ok`, {
        headers: {
          'x-relie-token': 'tok-host',
          origin: 'http://127.0.0.1:9999',
        },
      });
      assert.equal(wrongOriginPort.status, 403);

      // Allowed Origin
      const validOrigin = await fetch(`${srv.url}/api/ok`, {
        headers: {
          'x-relie-token': 'tok-host',
          origin: `http://127.0.0.1:${srv.port}`,
        },
      });
      assert.equal(validOrigin.status, 200);
    } finally {
      await srv.close();
    }
  });

  it('serves static files from publicDir and blocks path traversal', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'relie-web-static-'));
    const publicDir = path.join(tmpRoot, 'public');
    await fs.mkdir(publicDir, { recursive: true });
    await fs.writeFile(path.join(publicDir, 'index.html'), '<h1>Relie</h1>', 'utf8');
    await fs.writeFile(path.join(publicDir, 'app.js'), 'console.log(1);', 'utf8');
    await fs.writeFile(path.join(tmpRoot, 'secret.txt'), 'TOP_SECRET', 'utf8');

    const srv = await startWebServer({ token: 'tok-static', publicDir });
    try {
      const idx = await fetch(`${srv.url}/?t=tok-static`);
      assert.equal(idx.status, 200);
      assert.match(idx.headers.get('content-type') || '', /text\/html/);
      assert.equal(await idx.text(), '<h1>Relie</h1>');

      const js = await fetch(`${srv.url}/app.js`, {
        headers: { 'x-relie-token': 'tok-static' },
      });
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type') || '', /application\/javascript/);
      assert.equal(js.headers.get('cache-control'), 'no-cache');
      assert.equal(await js.text(), 'console.log(1);');

      // Encoded traversal attempt
      const travEncoded = await rawRequest({
        port: srv.port,
        reqPath: '/%2e%2e/secret.txt',
        headers: {
          host: `127.0.0.1:${srv.port}`,
          'x-relie-token': 'tok-static',
        },
      });
      assert.equal(travEncoded.status, 403);
      assert.ok(!travEncoded.body.includes('TOP_SECRET'));

      // Raw dot-dot traversal attempt
      const travRaw = await rawRequest({
        port: srv.port,
        reqPath: '/../secret.txt',
        headers: {
          host: `127.0.0.1:${srv.port}`,
          'x-relie-token': 'tok-static',
        },
      });
      assert.equal(travRaw.status, 403);
      assert.ok(!travRaw.body.includes('TOP_SECRET'));

      // Missing file -> 404
      const missing = await fetch(`${srv.url}/missing.txt`, {
        headers: { 'x-relie-token': 'tok-static' },
      });
      assert.equal(missing.status, 404);
    } finally {
      await srv.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('streams SSE on GET /api/events with broadcast and heartbeat', async () => {
    const srv = await startWebServer({ token: 'tok-sse', heartbeatMs: 40 });
    const ac = new AbortController();
    try {
      const res = await fetch(`${srv.url}/api/events`, {
        headers: { 'x-relie-token': 'tok-sse' },
        signal: ac.signal,
      });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /text\/event-stream/);

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      const readUntil = async (needle, timeoutMs = 2000) => {
        const deadline = Date.now() + timeoutMs;
        while (!buffer.includes(needle)) {
          if (Date.now() > deadline) {
            throw new Error(`Timed out waiting for "${needle}" in SSE stream. Got:\n${buffer}`);
          }
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
        }
      };

      await readUntil(': connected');
      srv.broadcast('task', { id: 7, status: 'done' });
      await readUntil('event: task\ndata: {"id":7,"status":"done"}\n\n');
      await readUntil(': heartbeat');

      ac.abort();
      await reader.cancel().catch(() => {});
    } finally {
      ac.abort();
      await srv.close();
    }
  });

  it('enforces 1MB JSON limit and parses valid JSON for handle', async () => {
    const srv = await startWebServer({
      token: 'tok-json',
      handle: ({ method, pathname, body }) => {
        if (method === 'POST' && pathname === '/api/echo') {
          return { received: body };
        }
        return false;
      },
    });
    try {
      const okRes = await fetch(`${srv.url}/api/echo`, {
        method: 'POST',
        headers: {
          'x-relie-token': 'tok-json',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ hello: 'world' }),
      });
      assert.equal(okRes.status, 200);
      assert.deepEqual(await okRes.json(), { received: { hello: 'world' } });

      // Invalid JSON -> 400
      const badJson = await fetch(`${srv.url}/api/echo`, {
        method: 'POST',
        headers: {
          'x-relie-token': 'tok-json',
          'content-type': 'application/json',
        },
        body: '{not valid json',
      });
      assert.equal(badJson.status, 400);

      // > 1MB JSON -> 413
      const oversized = JSON.stringify({ pad: 'a'.repeat(1024 * 1024 + 64) });
      const tooBig = await fetch(`${srv.url}/api/echo`, {
        method: 'POST',
        headers: {
          'x-relie-token': 'tok-json',
          'content-type': 'application/json',
        },
        body: oversized,
      });
      assert.equal(tooBig.status, 413);
    } finally {
      await srv.close();
    }
  });
});
