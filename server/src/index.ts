import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import httpProxy from 'http-proxy';
import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { openDatabase } from './db/index.js';
import { CliFigcraftBridge } from './figcraft/bridge.js';
import { McpSessionManager } from './mcp/session-manager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
const db = openDatabase(config.dbPath);
const bridge = new CliFigcraftBridge(config.figcraftServerBin, config.figcraftServerData, config.wsPublicUrl);
const mcpSessionManager = new McpSessionManager({
  cliBin: config.figcraftCliBin,
  wsPublicUrl: config.wsPublicUrl,
  sessionTtlMinutes: config.mcpSessionTtlMinutes,
  maxSessions: config.mcpMaxSessions,
});
const app = createApp({ db, config, bridge, mcpSessionManager });

const honoListener = getRequestListener(app.fetch);

const wsProxy = httpProxy.createProxyServer({
  target: config.figcraftServerInternalUrl,
  ws: true,
  xfwd: true,
});

wsProxy.on('error', (err, _req, res) => {
  process.stderr.write(`[ws-proxy] error: ${err.message}\n`);
  if (res && 'writeHead' in res) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
    }
  } else if (res && 'destroy' in res) {
    res.destroy();
  }
});

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.bin': 'application/octet-stream',
  '.txt': 'text/plain; charset=utf-8',
};

const HASHED_ASSET_REGEX = /-[a-f0-9]{8,}\.(?:js|css|wasm\.bin)$/i;

export function resolveSafeStaticPath(baseDir: string, rawRelPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawRelPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  const resolvedBase = path.resolve(baseDir);
  const candidate = path.resolve(resolvedBase, decoded.replace(/^\/+/, ''));

  if (candidate !== resolvedBase && !candidate.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return candidate;
}

function serveStaticFile(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  baseDir: string,
  relPath: string,
  options?: { fallbackIndex?: boolean }
): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain' });
    res.end('Method Not Allowed');
    return true;
  }

  let target = resolveSafeStaticPath(baseDir, relPath);
  if (!target) return false;

  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'index.html');
  }

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    if (options?.fallbackIndex) {
      target = path.join(path.resolve(baseDir), 'index.html');
      if (!fs.existsSync(target)) return false;
    } else {
      return false;
    }
  }

  const ext = path.extname(target).toLowerCase();
  const isWasmBin = target.endsWith('.wasm.bin');
  const contentType = isWasmBin ? 'application/octet-stream' : MIME_TYPES[ext] || 'application/octet-stream';
  const isImmutableAsset =
    isWasmBin || target.includes(`${path.sep}assets${path.sep}`) || HASHED_ASSET_REGEX.test(path.basename(target));
  const cacheControl = isImmutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Content-Security-Policy': "frame-ancestors 'self'",
  });

  if (req.method === 'HEAD') {
    res.end();
    return true;
  }

  const stream = fs.createReadStream(target);
  stream.on('error', (err) => {
    process.stderr.write(`[static] stream error for ${target}: ${err.message}\n`);
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
    }
    res.end();
  });
  stream.pipe(res);
  return true;
}

const webDistDir = path.resolve(__dirname, '../../web/dist');
const figcraftWebDir = path.resolve(config.figcraftWebDir);

const server = http.createServer((req, res) => {
  const rawUrl = req.url || '/';
  const pathname = rawUrl.split('?')[0];

  if (pathname === '/healthz') {
    req.url = '/healthz';
    wsProxy.web(req, res);
    return;
  }

  if (
    pathname.startsWith('/api/') ||
    pathname === '/mcp' ||
    pathname === '/mcp/' ||
    pathname.startsWith('/.well-known/') ||
    (pathname.startsWith('/oauth/') && pathname !== '/oauth/consent')
  ) {
    honoListener(req, res);
    return;
  }

  if (pathname === '/figcraft') {
    const query = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '';
    res.writeHead(302, { Location: `/figcraft/${query}` });
    res.end();
    return;
  }

  if (pathname.startsWith('/figcraft/')) {
    const subPath = pathname.slice('/figcraft/'.length) || 'index.html';
    if (serveStaticFile(req, res, figcraftWebDir, subPath)) {
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('FigCraft Web assets not found');
    return;
  }

  if (serveStaticFile(req, res, webDistDir, pathname === '/' ? 'index.html' : pathname.slice(1), { fallbackIndex: true })) {
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.on('upgrade', (req, socket, head) => {
  const rawUrl = req.url || '/';
  if (rawUrl === '/ws' || rawUrl.startsWith('/ws/') || rawUrl.startsWith('/ws?')) {
    const rest = rawUrl.slice(3);
    req.url = rest.startsWith('/') ? rest : `/${rest}`;
    wsProxy.ws(req, socket, head);
  } else {
    socket.destroy();
  }
});

server.listen(config.port, '0.0.0.0', () => {
  process.stdout.write(`[figcraft-hub] listening on http://0.0.0.0:${config.port} (public: ${config.publicUrl})\n`);
});

function handleShutdown(signal: string) {
  process.stdout.write(`[figcraft-hub] received ${signal}, shutting down MCP sessions...\n`);
  void mcpSessionManager.shutdown().finally(() => {
    server.close(() => process.exit(0));
  });
}

process.on('SIGTERM', () => handleShutdown('SIGTERM'));
process.on('SIGINT', () => handleShutdown('SIGINT'));
