// Remetra local server: static site + app, and the backend API under /api.
// Usage: node server.js [port]      (set REMETRA_DEV=1 to enable the "settle now" endpoint)
const http = require('http');
const fs = require('fs');
const path = require('path');
const api = require('./backend/api');

const ROOT = __dirname;
const PORT = Number(process.argv[2] || process.env.PORT || 8080);
// never served as static files: backend code, the database and keys, scripts, tests, tooling
const PRIVATE = /^\/(backend|scripts|test|sdk|onchain|zk|agent|node_modules)(\/|$)|^\/server\.js$|^\/(README\.md|Dockerfile|package\.json)$|\/\./;

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.woff': 'font/woff', '.otf': 'font/otf', '.ttf': 'font/ttf',
  '.mp4': 'video/mp4', '.webm': 'video/webm',
};

function serveFile(res, filePath, status = 200) {
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(status, { 'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
    res.end(data);
  });
}

http.createServer((req, res) => {
  let url, pathname;
  try { url = new URL(req.url, 'http://x'); pathname = decodeURIComponent(url.pathname); } catch { res.writeHead(400); res.end(); return; }
  if (pathname === '/api' || pathname.startsWith('/api/')) return api.handle(req, res, url);
  // REMETRA_API_ONLY=1: the site and app are hosted elsewhere, so this server answers the API and nothing else
  if (process.env.REMETRA_API_ONLY === '1') { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, ''); // /contact/ -> /contact (pages use page-relative asset paths)
  if (PRIVATE.test(pathname)) { res.writeHead(404); res.end('Not found'); return; }
  const filePath = path.join(ROOT, pathname === '/' ? 'index.html' : pathname);
  if (!filePath.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }

  fs.stat(filePath, (err, st) => {
    if (!err && st.isFile()) return serveFile(res, filePath);
    // Each route is a real pre-rendered page saved as <route>/index.html
    const routeIndex = path.join(filePath, 'index.html');
    fs.stat(routeIndex, (err2, st2) => {
      if (!err2 && st2.isFile()) return serveFile(res, routeIndex);
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
    });
  });
}).listen(PORT, () => console.log(`Serving ${ROOT} at http://localhost:${PORT}/  (API at /api)`));
