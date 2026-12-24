// Starts the site on a free port, checks two pages, and writes reports/junit.xml.
const fs = require('fs');
const http = require('http');
const { createServer } = require('./serve.js');

function get(port, p) {
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path: p }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      })
      .on('error', reject);
  });
}

const checks = [
  ['home page answers 200', async (port) => (await get(port, '/')).status === 200],
  ['login page has the login form', async (port) => (await get(port, '/login.html')).body.includes('id="login"')],
];

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

const server = createServer().listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const cases = [];
  for (const [name, check] of checks) {
    let ok = false;
    try {
      ok = await check(port);
    } catch {
      ok = false;
    }
    cases.push({ name, ok });
  }
  server.close();
  const failures = cases.filter((c) => !c.ok).length;
  const xml =
    `<testsuites><testsuite name="node-app" tests="${cases.length}" failures="${failures}">` +
    cases.map((c) => `<testcase name="${esc(c.name)}" classname="site">${c.ok ? '' : '<failure message="check failed"/>'}</testcase>`).join('') +
    '</testsuite></testsuites>\n';
  fs.mkdirSync('reports', { recursive: true });
  fs.writeFileSync('reports/junit.xml', xml);
  for (const c of cases) process.stdout.write(`${c.ok ? 'ok' : 'FAIL'} - ${c.name}\n`);
  process.exitCode = failures === 0 ? 0 : 1;
});
