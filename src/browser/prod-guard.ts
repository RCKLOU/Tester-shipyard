// Production navigation guard: a detached process that lives as long as the browser of a prod-readonly session.
// It holds one browser-level CDP connection, so it covers the time between Shipyard commands, which is exactly when the
// person logs in by hand. Every new page is paused before its first request (waitForDebuggerOnStart), and every document
// request and 3xx hop is checked before the browser sends it.
//
// It only appends lines to steps.jsonl: { at, result: 'BLOCKED', detail, origin }. It never writes session.json and never
// reads page content. If its connection drops it appends PROD_GUARD_DOWN and exits; the session code then fails closed.
//
// When the guard dies it takes the headed browser with it: it logs PROD_GUARD_DOWN, asks the browser to close over the
// connection it still holds, and if that fails (or the connection is already gone) ends the browser process, but only
// while that pid still has the start time Shipyard recorded. An unguarded window must not stay open for a login hop.
//
// argv: <cdp port> <session dir> <main origin> <login origins as JSON> <browser pid> <browser start time>
import fs from 'node:fs';
import path from 'node:path';
import { killIfSameProcess } from '../core/exec.js';
import { prodOriginAllowed } from './policy.js';

const [portArg, dir, main, loginArg, browserPidArg, browserStart] = process.argv.slice(2) as [string, string, string, string, string?, string?];
const browserPid = parseInt(browserPidArg ?? '', 10) || 0;
const login = JSON.parse(loginArg ?? '[]') as string[];
const stepsFile = path.join(dir, 'steps.jsonl');
const POPUP_WAIT_MS = 2000;

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
function log(detail: string, origin?: string): void {
  const rec = { at: now(), result: 'BLOCKED', detail, ...(origin === undefined ? {} : { origin }) };
  fs.appendFileSync(stepsFile, `${JSON.stringify(rec)}\n`, 'utf8');
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Browser.close over the open connection first; then the same-process kill for whatever is still running. */
async function closeBrowser(): Promise<void> {
  if (browserPid <= 0) return;
  try {
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ id: ++nextId, method: 'Browser.close' }));
      for (let i = 0; i < 20 && alive(browserPid); i++) await sleep(100);
    }
  } catch {
    /* the kill below still runs */
  }
  try {
    killIfSameProcess(browserPid, browserStart ?? '');
  } catch {
    /* nothing more can be done */
  }
}

let down = false;
function die(): void {
  if (down) return;
  down = true;
  try {
    log('PROD_GUARD_DOWN'); // first: a crash must be on record before anything else can go wrong
  } catch {
    /* nothing more can be done */
  }
  setTimeout(() => process.exit(1), 15000).unref();
  void closeBrowser().finally(() => process.exit(1));
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return 'invalid';
  }
}

/** 'case' once session.ts has written case.phase (run-cases started), else 'login'. Read on every check. */
const phase = (): 'login' | 'case' => (fs.existsSync(path.join(dir, 'case.phase')) ? 'case' : 'login');

/** Login phase: main origin plus the listed login origins. Case phase: the main origin only. about:blank never reaches the network. */
function allowedUrl(url: string): boolean {
  if (url === 'about:blank') return true;
  return prodOriginAllowed(main, login, url, phase());
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let ws: WebSocket;
let nextId = 0;
const pending = new Map<number, { res: (v: Json) => void; rej: (e: Error) => void }>();
const send = (method: string, params: Json = {}, sessionId?: string): Promise<Json> =>
  new Promise((res, rej) => {
    const id = ++nextId;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });

const benign = (e: unknown): boolean => /closed|not found|No target|Cannot find|detached|Invalid session/i.test(String((e as Error)?.message ?? e));

const attached = new Map<string, Promise<void>>(); // targetId -> setup finished
const initialPages = new Set<string>();
interface Popup {
  logged: boolean;
  timer: NodeJS.Timeout | undefined;
  settled: boolean;
}
const popups = new Map<string, Popup>();

function closePopup(targetId: string, origin: string): void {
  const p = popups.get(targetId);
  if (!p || p.logged || p.settled) return;
  p.logged = true;
  if (p.timer) clearTimeout(p.timer);
  log('PROD_NAVIGATION_BLOCKED', origin);
  send('Target.closeTarget', { targetId }).catch(() => undefined);
}

function watchPopup(targetId: string): void {
  const p: Popup = { logged: false, settled: false, timer: undefined };
  p.timer = setTimeout(() => {
    send('Target.getTargetInfo', { targetId })
      .then((r) => {
        const url = String(r.targetInfo?.url ?? '');
        if (url !== 'about:blank' && url !== '' && prodOriginAllowed(main, login, url, phase())) p.settled = true;
        else closePopup(targetId, url && url !== 'about:blank' ? originOf(url) : 'about:blank');
      })
      .catch(() => closePopup(targetId, 'about:blank'));
  }, POPUP_WAIT_MS);
  popups.set(targetId, p);
}

async function setup(sessionId: string, info: Json, waiting: boolean): Promise<void> {
  const type = String(info.type);
  try {
    if (type === 'page' || type === 'iframe') {
      await send(
        'Fetch.enable',
        { patterns: [{ resourceType: 'Document', requestStage: 'Request' }, { resourceType: 'Document', requestStage: 'Response' }] },
        sessionId,
      );
      await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId);
      if (type === 'page' && info.openerId && !initialPages.has(String(info.targetId))) watchPopup(String(info.targetId));
    }
    if (waiting) await send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  } catch (e) {
    if (!benign(e)) die();
  }
}

function onAttached(ev: Json): void {
  const info = ev.targetInfo as Json;
  const id = String(info.targetId);
  if (attached.has(id)) {
    // already set up through another path: the extra session just resumes
    if (ev.waitingForDebugger) send('Runtime.runIfWaitingForDebugger', {}, ev.sessionId).catch(() => undefined);
    return;
  }
  attached.set(id, setup(String(ev.sessionId), info, Boolean(ev.waitingForDebugger)));
}

function onPaused(ev: Json, sessionId: string): void {
  const url = String(ev.request?.url ?? '');
  const status = typeof ev.responseStatusCode === 'number' ? ev.responseStatusCode : 0;
  const fail = (target: string): void => {
    const targetId = [...popups.keys()].find((k) => sessionByTarget.get(k) === sessionId);
    if (targetId) closePopup(targetId, originOf(target));
    else log('PROD_NAVIGATION_BLOCKED', originOf(target));
    send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'Aborted' }, sessionId).catch(() => undefined);
  };
  if (!status && !ev.responseErrorReason) {
    // request stage
    if (!allowedUrl(url)) return fail(url);
    send('Fetch.continueRequest', { requestId: ev.requestId }, sessionId).catch(() => undefined);
    return;
  }
  // response stage: a redirect hop is checked before the browser asks the next origin
  const loc = ((ev.responseHeaders ?? []) as { name: string; value: string }[]).find((h) => h.name.toLowerCase() === 'location')?.value;
  if (status >= 300 && status < 400 && loc) {
    let target = '';
    try {
      target = new URL(loc, url).toString();
    } catch {
      target = 'invalid:';
    }
    if (!allowedUrl(target)) return fail(target);
  }
  send('Fetch.continueResponse', { requestId: ev.requestId }, sessionId).catch(() => undefined);
}

const sessionByTarget = new Map<string, string>();

function onEvent(msg: Json): void {
  switch (msg.method) {
    case 'Target.attachedToTarget':
      sessionByTarget.set(String(msg.params.targetInfo.targetId), String(msg.params.sessionId));
      onAttached(msg.params);
      break;
    case 'Fetch.requestPaused':
      onPaused(msg.params, String(msg.sessionId));
      break;
    case 'Target.targetInfoChanged': {
      const info = msg.params.targetInfo as Json;
      const p = popups.get(String(info.targetId));
      const url = String(info.url ?? '');
      if (p && !p.logged && url && url !== 'about:blank') {
        if (prodOriginAllowed(main, login, url, phase())) {
          p.settled = true;
          if (p.timer) clearTimeout(p.timer);
        } else closePopup(String(info.targetId), originOf(url));
      }
      break;
    }
    default:
  }
}

async function start(): Promise<void> {
  const ver = (await (await fetch(`http://127.0.0.1:${portArg}/json/version`)).json()) as Json;
  ws = new WebSocket(String(ver.webSocketDebuggerUrl));
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error('ws'));
  });
  ws.onmessage = (m) => {
    const msg = JSON.parse(String(m.data)) as Json;
    if (typeof msg.id === 'number') {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (p) msg.error ? p.rej(new Error(String(msg.error.message))) : p.res(msg.result ?? {});
    } else onEvent(msg);
  };
  ws.onclose = () => die();
  ws.onerror = () => die();

  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  const { targetInfos } = await send('Target.getTargets');
  for (const t of targetInfos as Json[]) {
    if (t.type !== 'page') continue;
    initialPages.add(String(t.targetId));
    if (!attached.has(String(t.targetId))) await send('Target.attachToTarget', { targetId: t.targetId, flatten: true });
  }
  // wait for every page we attached to have its Fetch patterns in place before saying ready
  await new Promise((r) => setTimeout(r, 50));
  await Promise.all([...attached.values()]);
  fs.writeFileSync(path.join(dir, 'guard.ready'), '');
}

process.on('uncaughtException', () => die());
process.on('unhandledRejection', () => die());
start().catch(() => die());
