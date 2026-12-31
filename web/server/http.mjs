import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const MAX_JSON_BYTES = 1024 * 1024; // 1 MiB
const MAX_ATTACHMENT_BYTES = 15 * 1024 * 1024; // 15 MiB for pasted images/files
export const MAX_VOICE_TRANSCRIBE_BYTES = 4 * 1024 * 1024; // 4 MiB for base64 60s 16kHz 16-bit mono WAV JSON payload
const DEFAULT_HEARTBEAT_MS = 15_000;
const COOKIE_NAME = 'relie_token';
const COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 30; // 30 days

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

function tokensMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function parseCookies(header) {
  const cookies = Object.create(null);
  if (!header || typeof header !== 'string') return cookies;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(val);
    } catch {
      cookies[key] = val;
    }
  }
  return cookies;
}

function parseHostHeader(hostHeader) {
  if (!hostHeader || typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) return null;
    const hostname = trimmed.slice(1, closeIdx).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) return { hostname, port: '' };
    if (!rest.startsWith(':')) return null;
    return { hostname, port: rest.slice(1) };
  }
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx === -1) {
    return { hostname: trimmed.toLowerCase(), port: '' };
  }
  // Reject multiple colons without brackets
  if (trimmed.indexOf(':', colonIdx + 1) !== -1) return null;
  return {
    hostname: trimmed.slice(0, colonIdx).toLowerCase(),
    port: trimmed.slice(colonIdx + 1),
  };
}

function isAllowedHostAndOrigin(req, allowedHosts, actualPort) {
  const parsedHost = parseHostHeader(req.headers.host);
  if (!parsedHost) return false;
  if (!allowedHosts.has(parsedHost.hostname)) return false;
  if (parsedHost.port && parsedHost.port !== String(actualPort)) return false;

  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originUrl;
    try {
      originUrl = new URL(origin);
    } catch {
      return false;
    }
    if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
    const originHost = originUrl.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!allowedHosts.has(originHost)) return false;
    if (originUrl.port !== String(actualPort)) return false;
  }

  return true;
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.writableEnded || res.destroyed) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function sendUnauthorizedHtml(res, { invalidToken = false } = {}) {
  if (res.writableEnded) return;
  const note = invalidToken
    ? 'That token did not match the running Relie server. Paste the latest Open URL or token printed by relie-web.'
    : 'This installed window is not paired with the running Relie server yet (or the token changed). Paste the Open URL or token printed by relie-web.';
  const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Connect Relie</title>
    <style>
      body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0B1220; color: #E2E8F0; font-family: system-ui, -apple-system, sans-serif; padding: 24px; }
      main { width: min(460px, 100%); background: #111A2E; border: 1px solid #23324D; border-radius: 12px; padding: 24px; box-sizing: border-box; }
      h1 { margin: 0 0 8px; font-size: 18px; }
      p { margin: 0 0 16px; color: #94A3B8; font-size: 14px; line-height: 1.45; }
      form { display: flex; flex-direction: column; gap: 10px; }
      input { padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0B1220; color: #F8FAFC; font-family: ui-monospace, monospace; font-size: 13px; }
      button { padding: 10px 14px; border-radius: 8px; border: 0; background: #6366F1; color: #FFFFFF; font-weight: 600; cursor: pointer; font-size: 14px; }
      button:hover { background: #4F46E5; }
    </style>
  </head>
  <body>
    <main>
      <h1>Connect to Relie</h1>
      <p>${note}</p>
      <form id="connect-form" method="get" action="/">
        <input id="token-input" name="t" type="text" placeholder="http://127.0.0.1:4317/?t=... or token" autocomplete="off" spellcheck="false" autofocus required />
        <button type="submit">Connect</button>
      </form>
    </main>
    <script>
      document.getElementById('connect-form').addEventListener('submit', function (e) {
        var input = document.getElementById('token-input');
        var raw = (input.value || '').trim();
        if (!raw) { e.preventDefault(); return; }
        try {
          if (/^https?:\\/\\//i.test(raw) || raw.indexOf('t=') !== -1) {
            var parsed = new URL(raw, window.location.origin);
            var tok = parsed.searchParams.get('t');
            if (tok) raw = tok;
          }
        } catch (_) {}
        input.value = raw;
      });
    </script>
  </body>
</html>`;
  res.writeHead(401, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': Buffer.byteLength(html),
    'cache-control': 'no-store',
  });
  res.end(html);
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Payload too large');
    this.name = 'PayloadTooLargeError';
    this.status = 413;
  }
}

// Closing mid-upload can reset the socket before the client receives its 413.
// Discard modest overruns without buffering or waiting for an endless upload.
async function drainRejectedBody(req, budget) {
  if (req.readableEnded || req.destroyed) return;
  await new Promise((resolve) => {
    let discarded = 0;
    const timer = setTimeout(finish, 2000);
    function finish() {
      clearTimeout(timer);
      req.pause();
      req.off('data', discard);
      req.off('end', finish);
      req.off('close', finish);
      req.off('error', finish);
      resolve();
    }
    function discard(chunk) {
      discarded += chunk.length;
      if (discarded > budget) finish();
    }
    req.once('end', finish);
    req.once('close', finish);
    req.once('error', finish);
    req.on('data', discard);
    req.resume();
  });
}

async function readBody(req, maxBytes = MAX_JSON_BYTES) {
  const maxOverrun = 1024 * 1024;
  const contentLengthHeader = req.headers['content-length'];
  if (contentLengthHeader !== undefined) {
    const len = Number(contentLengthHeader);
    if (Number.isFinite(len) && len > maxBytes) {
      if (len <= maxBytes + maxOverrun) await drainRejectedBody(req, len);
      throw new PayloadTooLargeError();
    }
  }

  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    totalBytes += chunk.length;
    if (totalBytes > maxBytes) {
      break;
    }
    chunks.push(chunk);
  }

  if (totalBytes > maxBytes) {
    await drainRejectedBody(req, maxOverrun);
    throw new PayloadTooLargeError();
  }
  return Buffer.concat(chunks);
}

function formatSseMessage(event, data) {
  let out = '';
  if (event) {
    out += `event: ${String(event).replace(/[\r\n]/g, '')}\n`;
  }
  if (typeof data === 'string') {
    for (const line of data.split(/\r?\n/)) {
      out += `data: ${line}\n`;
    }
  } else {
    out += `data: ${JSON.stringify(data ?? null)}\n`;
  }
  return `${out}\n`;
}

function isWithinRoot(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function resolveStaticFile(publicDir, rawPath, pathname) {
  // Reject explicit traversal segments in the raw request path before URL normalization
  const rawSegments = rawPath.split('/');
  for (const seg of rawSegments) {
    let decodedSeg;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      return { status: 400 };
    }
    if (decodedSeg === '..' || decodedSeg.includes('\0') || decodedSeg.includes('\\')) {
      return { status: 403 };
    }
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return { status: 400 };
  }

  if (decodedPath.includes('\0') || decodedPath.includes('\\')) {
    return { status: 403 };
  }

  const root = path.resolve(publicDir);
  let realRoot;
  try {
    realRoot = await fs.realpath(root);
  } catch {
    return { status: 404 };
  }

  const relPath = decodedPath.replace(/^\/+/, '');
  let candidate = path.resolve(root, relPath || 'index.html');
  if (!isWithinRoot(root, candidate)) {
    return { status: 403 };
  }

  let stat;
  try {
    stat = await fs.stat(candidate);
  } catch {
    return { status: 404 };
  }

  if (stat.isDirectory()) {
    candidate = path.join(candidate, 'index.html');
    if (!isWithinRoot(root, candidate)) {
      return { status: 403 };
    }
    try {
      stat = await fs.stat(candidate);
    } catch {
      return { status: 404 };
    }
  }

  if (!stat.isFile()) {
    return { status: 404 };
  }

  let realTarget;
  try {
    realTarget = await fs.realpath(candidate);
  } catch {
    return { status: 404 };
  }

  if (!isWithinRoot(realRoot, realTarget)) {
    return { status: 403 };
  }

  const ext = path.extname(realTarget).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const content = await fs.readFile(realTarget);
  return { status: 200, content, contentType };
}

/**
 * Starts a local HTTP + SSE web server using only `node:http`.
 */
export async function startWebServer({
  host = '127.0.0.1',
  port = 0,
  token,
  publicDir,
  handle,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
} = {}) {
  const activeToken = token ? String(token) : randomBytes(24).toString('hex');
  const allowedHosts = new Set(['127.0.0.1', 'localhost', '::1', host.toLowerCase()]);
  const sseClients = new Set();

  let actualPort = Number(port) || 0;

  /** Writes one SSE message to every client; returns how many received it. */
  const broadcast = (event, data) => {
    const payload = formatSseMessage(event, data);
    let delivered = 0;
    for (const client of sseClients) {
      if (client.res.writableEnded || client.res.destroyed) {
        clearInterval(client.timer);
        sseClients.delete(client);
        continue;
      }
      try {
        client.res.write(payload);
        delivered += 1;
      } catch {
        clearInterval(client.timer);
        sseClients.delete(client);
      }
    }
    return delivered;
  };

  const server = createServer(async (req, res) => {
    try {
      if (!isAllowedHostAndOrigin(req, allowedHosts, actualPort)) {
        sendJson(res, 403, { error: 'Forbidden host or origin' });
        return;
      }

      const rawUrl = req.url || '/';
      const rawPath = rawUrl.split('?')[0];
      let url;
      try {
        url = new URL(rawUrl, `http://${host}:${actualPort}`);
      } catch {
        sendJson(res, 400, { error: 'Bad request URL' });
        return;
      }

      const queryToken = url.searchParams.get('t');
      const headerToken = typeof req.headers['x-relie-token'] === 'string'
        ? req.headers['x-relie-token'].trim()
        : undefined;
      const cookies = parseCookies(req.headers.cookie);
      const cookieToken = cookies[COOKIE_NAME];

      let authenticated = false;
      let setCookieHeader = null;

      if (queryToken !== null) {
        if (tokensMatch(queryToken, activeToken)) {
          authenticated = true;
          setCookieHeader = `${COOKIE_NAME}=${encodeURIComponent(activeToken)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${COOKIE_MAX_AGE_SECONDS}`;
        }
      } else if (headerToken !== undefined) {
        if (tokensMatch(headerToken, activeToken)) {
          authenticated = true;
        }
      } else if (cookieToken !== undefined) {
        if (tokensMatch(cookieToken, activeToken)) {
          authenticated = true;
        }
      }

      const method = (req.method || 'GET').toUpperCase();
      const pathname = url.pathname;

      if (!authenticated) {
        const accept = String(req.headers.accept || '');
        if (method === 'GET' && !pathname.startsWith('/api/') && accept.includes('text/html')) {
          sendUnauthorizedHtml(res, { invalidToken: queryToken !== null });
          return;
        }
        sendJson(res, 401, { error: 'Unauthorized' });
        return;
      }

      const extraHeaders = setCookieHeader ? { 'set-cookie': setCookieHeader } : {};

      // SSE endpoint
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-transform',
          connection: 'keep-alive',
          ...extraHeaders,
        });
        res.write(': connected\n\n');

        const client = { res, timer: null };
        client.timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(client.timer);
            sseClients.delete(client);
            return;
          }
          try {
            res.write(': heartbeat\n\n');
          } catch {
            clearInterval(client.timer);
            sseClients.delete(client);
          }
        }, heartbeatMs);
        client.timer.unref?.();

        sseClients.add(client);
        const cleanup = () => {
          clearInterval(client.timer);
          sseClients.delete(client);
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      // Static files (non-API GET/HEAD)
      if (publicDir && (method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/')) {
        const staticRes = await resolveStaticFile(publicDir, rawPath, pathname);
        if (staticRes.status === 200) {
          res.writeHead(200, {
            'content-type': staticRes.contentType,
            'content-length': staticRes.content.length,
            'cache-control': 'no-cache',
            ...extraHeaders,
          });
          res.end(method === 'HEAD' ? undefined : staticRes.content);
          return;
        }
        if (staticRes.status === 403) {
          sendJson(res, 403, { error: 'Forbidden' }, extraHeaders);
          return;
        }
        if (staticRes.status === 400) {
          sendJson(res, 400, { error: 'Bad request' }, extraHeaders);
          return;
        }
        if (!handle) {
          sendJson(res, 404, { error: 'Not found' }, extraHeaders);
          return;
        }
      }

      // Parse request body for non-GET/HEAD or API routes with content
      let rawBody = Buffer.alloc(0);
      let body;
      const hasBody = method !== 'GET' && method !== 'HEAD';
      if (hasBody) {
        const maxBodyBytes =
          method === 'POST' && pathname === '/api/attachments'
            ? MAX_ATTACHMENT_BYTES
            : method === 'POST' && pathname === '/api/voice/transcribe'
              ? MAX_VOICE_TRANSCRIBE_BYTES
              : MAX_JSON_BYTES;
        try {
          rawBody = await readBody(req, maxBodyBytes);
        } catch (err) {
          if (err instanceof PayloadTooLargeError) {
            sendJson(res, 413, { error: 'Payload too large' }, { ...extraHeaders, connection: 'close' });
            return;
          }
          throw err;
        }

        if (req.aborted || !req.complete || res.destroyed || res.writableEnded) {
          return;
        }

        const contentType = String(req.headers['content-type'] || '').toLowerCase();
        if (rawBody.length > 0 && contentType.includes('application/json')) {
          try {
            body = JSON.parse(rawBody.toString('utf8'));
          } catch {
            sendJson(res, 400, { error: 'Invalid JSON' }, extraHeaders);
            return;
          }
        }
      }

      if (typeof handle === 'function') {
        if (setCookieHeader) {
          res.setHeader('set-cookie', setCookieHeader);
        }
        const json = (data, status = 200) => sendJson(res, status, data, extraHeaders);
        const result = await handle({
          req,
          res,
          url,
          method,
          pathname,
          query: url.searchParams,
          body,
          rawBody,
          broadcast,
          json,
        });

        if (res.writableEnded || res.headersSent) {
          return;
        }

        if (result !== undefined && result !== false) {
          sendJson(res, 200, result, extraHeaders);
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' }, extraHeaders);
    } catch (err) {
      if (res.destroyed || res.writableEnded) return;
      if (!res.headersSent) {
        sendJson(res, 500, { error: err?.message || 'Internal server error' });
      } else {
        res.end();
      }
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  actualPort = typeof addr === 'object' && addr ? addr.port : Number(port);
  const urlHost = host.includes(':') ? `[${host}]` : host;
  const url = `http://${urlHost}:${actualPort}`;

  const close = async () => {
    for (const client of sseClients) {
      clearInterval(client.timer);
      try {
        if (!client.res.writableEnded) client.res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
    server.closeAllConnections?.();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    url,
    port: actualPort,
    token: activeToken,
    close,
    broadcast,
  };
}
