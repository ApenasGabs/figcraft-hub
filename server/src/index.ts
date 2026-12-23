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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
const db = openDatabase(config.dbPath);
const bridge = new CliFigcraftBridge(config.figcraftServerBin, config.figcraftServerData, config.wsPublicUrl);
const app = createApp({ db, config, bridge });

const honoListener = getRequestListener(app.fetch);

const wsProxy = httpProxy.createProxyServer({
  target: config.figcraftServerInternalUrl,
  ws: true,
  xfwd: true,
});

wsProxy.on('error', (err, _req, res) => {
  console.error('[ws-proxy] error:', err.message);
  if (res && 'writeHead' in res && !res.headersSent) {
    res.writeHead(502, { 'Content-Type': 'text/plain' });
    res.end('Bad Gateway');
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

function serveStaticFile(
  res: http.ServerResponse,
  baseDir: string,
  relPath: string,
  options?: { fallbackIndex?: boolean }
): boolean {
  const safePath = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
  let target = path.join(baseDir, safePath);

  if (!target.startsWith(path.resolve(baseDir))) {
    return false;
  }

  if (fs.existsSync(target) && fs.statSync(target).isDirectory()) {
    target = path.join(target, 'index.html');
  }

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    if (options?.fallbackIndex) {
      target = path.join(baseDir, 'index.html');
      if (!fs.existsSync(target)) return false;
    } else {
      return false;
    }
  }

  const ext = path.extname(target).toLowerCase();
  const isWasmBin = target.endsWith('.wasm.bin');
  const contentType = isWasmBin ? 'application/octet-stream' : MIME_TYPES[ext] || 'application/octet-stream';
  const cacheControl =
    isWasmBin || target.includes('/assets/') || ext === '.js' || ext === '.css'
      ? 'public, max-age=31536000, immutable'
      : 'no-cache';

  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': cacheControl,
    'X-Content-Type-Options': 'nosniff',
  });
  fs.createReadStream(target).pipe(res);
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

  if (pathname.startsWith('/api/')) {
    honoListener(req, res);
    return;
  }

  if (pathname === '/figcraft' || pathname.startsWith('/figcraft/')) {
    const subPath = pathname === '/figcraft' ? 'index.html' : pathname.slice('/figcraft/'.length) || 'index.html';
    if (serveStaticFile(res, figcraftWebDir, subPath)) {
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('FigCraft Web assets not found');
    return;
  }

  if (serveStaticFile(res, webDistDir, pathname === '/' ? 'index.html' : pathname.slice(1), { fallbackIndex: true })) {
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not found');
});

server.on('upgrade', (req, socket, head) => {
  const rawUrl = req.url || '/';
  if (rawUrl.startsWith('/ws')) {
    req.url = rawUrl.replace(/^\/ws/, '') || '/';
    wsProxy.ws(req, socket, head);
  } else {
    socket.destroy();
  }
});

server.listen(config.port, '0.0.0.0', () => {
  console.log(`[figcraft-hub] listening on http://0.0.0.0:${config.port} (public: ${config.publicUrl})`);
});
