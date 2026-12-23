// Final-review fixes of the production check: session files per mode (M4), a reopened name (M1), the confirmation held
// by the session (I1) and a guard that takes the browser with it when it dies (I2).
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { closeSession, guardCommand, openSession, type OpenOptions } from '../../src/browser/session.js';
import { loadRun } from '../../src/core/run.js';
import { processStart } from '../../src/core/exec.js';
import { browserRun, hasChromium } from '../helpers/browser.js';
import { tmp } from '../helpers/project.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-bpf-home-');
  work = tmp('shipyard-bpf-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms = 15000): Promise<boolean> => {
  for (let i = 0; i < ms / 100; i++) {
    if (cond()) return true;
    await sleep(100);
  }
  return cond();
};
const gone = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
};

async function site(): Promise<{ origin: string; close(): Promise<void> }> {
  const srv = http.createServer((_q, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><body>ok</body></html>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return {
    origin: `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`,
    close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()); }),
  };
}

const opts = (o: Partial<OpenOptions>): OpenOptions => ({
  url: '', allow: [], loginRegex: '/login', slowMo: 0, headless: true, packageSha: '', loginOrigins: [], base: '', ...o,
});
const readJ = (f: string): Record<string, unknown> => JSON.parse(fs.readFileSync(f, 'utf8')) as Record<string, unknown>;

test.skipIf(!hasChromium())('M4 and M1 and I1: test-mode files carry no prod fields; a prod open holds the confirmation and clears an old close marker', async () => {
  const s = await site();
  const { id, dir } = await browserRun(home, work, ['C1']);
  const run = loadRun(id);
  const tdir = path.join(dir, 'browser', 't1');
  const pdir = path.join(dir, 'browser', 'p1');
  try {
    expect((await openSession(run, 't1', opts({ url: `${s.origin}/x.html`, allow: [s.origin] }))).status).toBe('PASS');
    const keys = Object.keys(readJ(path.join(tdir, 'session.json')));
    for (const k of ['login_origins', 'base_url', 'approval_binding', 'cases_sha256']) expect(keys).not.toContain(k);
    await closeSession(run, 't1');
    const closedKeys = Object.keys(readJ(path.join(tdir, 'session.closed.json')));
    for (const k of ['login_origins', 'base_url', 'approval_binding', 'cases_sha256']) expect(closedKeys).not.toContain(k);

    // a stale close marker of an earlier use of the name
    fs.mkdirSync(pdir, { recursive: true });
    fs.writeFileSync(path.join(pdir, 'session.closed.json'), JSON.stringify({ guard_down: true, blocked_navigations: 9 }));
    const base = `${s.origin}/app/`;
    const o = await openSession(run, 'p1', opts({ mode: 'prod-readonly', headless: false, url: `${base}ok.html`, base, approvalBinding: 'b'.repeat(64), casesSha256: 'c'.repeat(64) }));
    expect(o.status, JSON.stringify(o)).toBe('PASS');
    expect(fs.existsSync(path.join(pdir, 'session.closed.json'))).toBe(false);
    expect(readJ(path.join(pdir, 'session.json'))).toMatchObject({ approval_binding: 'b'.repeat(64), cases_sha256: 'c'.repeat(64), base_url: base, login_origins: [] });
  } finally {
    if (fs.existsSync(path.join(pdir, 'session.json'))) await closeSession(run, 'p1');
    if (fs.existsSync(path.join(tdir, 'session.json'))) await closeSession(run, 't1');
    await s.close();
  }
}, 180000);

// ---- I2: a fake browser endpoint, so the guard can be made to die while the "browser" (a plain process) lives ----

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function frame(text: string): Buffer {
  const p = Buffer.from(text);
  const head = p.length < 126 ? Buffer.from([0x81, p.length]) : Buffer.from([0x81, 126, p.length >> 8, p.length & 255]);
  return Buffer.concat([head, p]);
}
interface FakeCdp {
  port: number;
  methods: string[];
  sockets: net.Socket[];
  close(): Promise<void>;
}
async function fakeCdp(): Promise<FakeCdp> {
  const methods: string[] = [];
  const sockets: net.Socket[] = [];
  const srv = http.createServer((_q, res) => {
    const port = (srv.address() as net.AddressInfo).port;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/x` }));
  });
  srv.on('upgrade', (req, socket: net.Socket) => {
    sockets.push(socket);
    const key = String(req.headers['sec-websocket-key']);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${crypto.createHash('sha1').update(key + GUID).digest('base64')}\r\n\r\n`);
    let buf = Buffer.alloc(0);
    socket.on('error', () => undefined);
    socket.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        if (buf.length < 2) return;
        let len = buf[1]! & 127;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        }
        if (buf.length < off + 4 + len) return;
        const mask = buf.subarray(off, off + 4);
        const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)).map((b, i) => b ^ mask[i % 4]!);
        buf = buf.subarray(off + 4 + len);
        const msg = JSON.parse(data.toString()) as { id: number; method: string };
        methods.push(msg.method);
        socket.write(frame(JSON.stringify({ id: msg.id, result: msg.method === 'Target.getTargets' ? { targetInfos: [] } : {} })));
      }
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  return {
    port: (srv.address() as net.AddressInfo).port,
    methods,
    sockets,
    close: () => new Promise<void>((r) => { sockets.forEach((x) => x.destroy()); srv.closeAllConnections(); srv.close(() => r()); }),
  };
}

const IDLE = ['-e', 'setInterval(() => {}, 1000)'];

async function startGuard(cdp: FakeCdp, sdir: string): Promise<{ browserPid: number; guardPid: number }> {
  fs.mkdirSync(sdir, { recursive: true });
  const browser = spawn(process.execPath, IDLE, { stdio: 'ignore' });
  const bpid = browser.pid!;
  const g = guardCommand();
  const guard = spawn(process.execPath, [...g.args, String(cdp.port), sdir, 'http://127.0.0.1:1', '[]', String(bpid), processStart(bpid)], { cwd: g.cwd, stdio: 'ignore' });
  expect(await waitFor(() => fs.existsSync(path.join(sdir, 'guard.ready')), 30000)).toBe(true);
  return { browserPid: bpid, guardPid: guard.pid! };
}
const stepDetails = (sdir: string): string[] =>
  fs.readFileSync(path.join(sdir, 'steps.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { detail: string }).detail);

test('I2: when the guard loses its connection it logs PROD_GUARD_DOWN and ends the browser process', async () => {
  const cdp = await fakeCdp();
  const sdir = path.join(work, 'g1');
  const { browserPid } = await startGuard(cdp, sdir);
  try {
    expect(gone(browserPid)).toBe(false);
    cdp.sockets.forEach((x) => x.destroy());
    expect(await waitFor(() => gone(browserPid), 20000)).toBe(true);
    expect(stepDetails(sdir)).toContain('PROD_GUARD_DOWN');
  } finally {
    if (!gone(browserPid)) process.kill(browserPid);
    await cdp.close();
  }
}, 60000);

test('I2: when the guard crashes with the connection open it asks the browser to close, then ends the process', async () => {
  const cdp = await fakeCdp();
  const sdir = path.join(work, 'g2');
  const { browserPid } = await startGuard(cdp, sdir);
  try {
    cdp.sockets[0]!.write(frame('{ not json')); // an exception inside the guard's message handler
    expect(await waitFor(() => gone(browserPid), 20000)).toBe(true);
    expect(cdp.methods).toContain('Browser.close');
    expect(stepDetails(sdir)).toContain('PROD_GUARD_DOWN');
  } finally {
    if (!gone(browserPid)) process.kill(browserPid);
    await cdp.close();
  }
}, 60000);

test('I2: a pid with another start time is left alone', async () => {
  const cdp = await fakeCdp();
  const sdir = path.join(work, 'g3');
  fs.mkdirSync(sdir, { recursive: true });
  const other = spawn(process.execPath, IDLE, { stdio: 'ignore' });
  const g = guardCommand();
  const guard = spawn(process.execPath, [...g.args, String(cdp.port), sdir, 'http://127.0.0.1:1', '[]', String(other.pid), 'not-its-start-time'], { cwd: g.cwd, stdio: 'ignore' });
  try {
    expect(await waitFor(() => fs.existsSync(path.join(sdir, 'guard.ready')), 30000)).toBe(true);
    cdp.sockets.forEach((x) => x.destroy());
    expect(await waitFor(() => gone(guard.pid!), 20000)).toBe(true);
    expect(gone(other.pid!)).toBe(false);
  } finally {
    other.kill();
    await cdp.close();
  }
}, 60000);
