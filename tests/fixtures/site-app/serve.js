// Synthetic static site for Shipyard tests: node serve.js [port]. The port comes from PORT (or the first argument).
// Serves only files under ./site.
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, 'site');
const port = parseInt(process.env.PORT || process.argv[2], 10);

http
  .createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    const f = path.resolve(root, '.' + (p === '/' ? '/login.html' : p));
    if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
      res.writeHead(404);
      return res.end('not found');
    }
    const type = f.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8';
    res.writeHead(200, { 'Content-Type': type });
    fs.createReadStream(f).pipe(res);
  })
  .listen(port, '127.0.0.1', () => process.stdout.write('ready ' + port + '\n'));
