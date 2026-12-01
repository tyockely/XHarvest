/**
 * X-Vault Local Test Harness & HLS/MP4 Fixture Server
 * Serves the mock X/Twitter DOM page, extension assets, and local .m3u8/.ts/.mp4 fixtures.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PORT = parseInt(process.env.PORT || '4173', 10);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t',
  '.m4s': 'video/iso.segment',
  '.mp4': 'video/mp4'
};

function resolveFilePath(reqPath) {
  const clean = reqPath.split('?')[0];
  if (clean === '/' || clean === '/index.html') {
    return path.join(__dirname, 'mock-x.html');
  }
  if (clean.startsWith('/fixtures/')) {
    return path.join(__dirname, clean.slice(1));
  }
  return path.join(ROOT, clean.slice(1));
}

const server = http.createServer((req, res) => {
  const filePath = resolveFilePath(req.url || '/');
  const normalized = path.normalize(filePath);
  if (!normalized.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(normalized) || fs.statSync(normalized).isDirectory()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }

  const ext = path.extname(normalized).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  const stat = fs.statSync(normalized);

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-cache');

  // Support HTTP Range requests for smooth video seeking in browser
  const range = req.headers.range;
  if (range && (ext === '.mp4' || ext === '.ts' || ext === '.m4s')) {
    const match = range.match(/bytes=(\d+)-(\d*)/);
    if (match) {
      const start = parseInt(match[1], 10);
      const end = match[2] ? Math.min(parseInt(match[2], 10), stat.size - 1) : stat.size - 1;
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1
      });
      fs.createReadStream(normalized, { start, end }).pipe(res);
      return;
    }
  }

  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes'
  });
  fs.createReadStream(normalized).pipe(res);
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`X-Vault test harness running at http://127.0.0.1:${PORT}/`);
});
