// Serves the files in ./site on 127.0.0.1. The port comes from PORT or the first argument.
const http = require('http');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, 'site');

function createServer() {
  return http.createServer((req, res) => {
    const p = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    const f = path.resolve(root, '.' + (p === '/' ? '/index.html' : p));
    if (!f.startsWith(root + path.sep) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
      res.writeHead(404);
      return res.end('not found');
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    fs.createReadStream(f).pipe(res);
  });
}

if (require.main === module) {
  const port = parseInt(process.env.PORT || process.argv[2] || '3000', 10);
  createServer().listen(port, '127.0.0.1', () => process.stdout.write('ready ' + port + '\n'));
}

module.exports = { createServer };
