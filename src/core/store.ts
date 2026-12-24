import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { t } from '../i18n/index.js';
import { protectText } from './redact.js';
import { fail } from './result.js';

export function shipyardHome(): string {
  return process.env.SHIPYARD_HOME || path.join(os.homedir(), '.shipyard');
}
export const runsDir = (): string => path.join(shipyardHome(), 'runs');
export const projectDir = (id: string): string => path.join(shipyardHome(), 'projects', id);
export const locksDir = (): string => path.join(shipyardHome(), 'locks');
export const deliveriesDir = (): string => path.join(shipyardHome(), 'deliveries');
export const deploymentsDir = (): string => path.join(shipyardHome(), 'deployments');

/** Missing/empty file gives null; invalid JSON gives JSON_INVALID. BOM tolerated. */
export function readJson<T>(p: string): T | null {
  let text: string;
  try {
    if (!fs.statSync(p).isFile()) return null;
    text = fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
  text = text.replace(/^\ufeff/, '');
  if (text.trim() === '') return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    fail('JSON_INVALID', t('core.jsonInvalid', { path: p }));
  }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY']);
const ATTEMPTS = 5;

export function writeJsonAtomic(p: string, obj: unknown): void {
  const dir = path.dirname(p);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(p)}.${randomBytes(16).toString('hex')}.tmp`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
  } catch {
    fs.rmSync(tmp, { force: true });
    fail('WRITE_FAILED', t('core.writeFailed', { path: p }));
  }
  for (let i = 1; i <= ATTEMPTS; i++) {
    try {
      fs.renameSync(tmp, p);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? '';
      if (!RETRY_CODES.has(code) || i === ATTEMPTS) {
        fs.rmSync(tmp, { force: true });
        fail('WRITE_FAILED', t('core.writeFailed', { path: p }));
      }
      sleepSync(50);
    }
  }
}

export function appendEvent(runDir: string, type: string, data: Record<string, unknown> = {}): void {
  const at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const ev: Record<string, string> = { at, type };
  for (const [k, v] of Object.entries(data)) {
    if (k !== 'at' && k !== 'type') ev[k] = protectText(String(v));
  }
  fs.mkdirSync(runDir, { recursive: true });
  fs.appendFileSync(path.join(runDir, 'events.jsonl'), JSON.stringify(ev) + '\n', 'utf8');
}

/** Local time `yyyyMMdd-HHmmss` + `-` + 6 hex chars. */
export function newRunId(now: Date = new Date()): string {
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const d = `${now.getFullYear()}${p2(now.getMonth() + 1)}${p2(now.getDate())}`;
  const t = `${p2(now.getHours())}${p2(now.getMinutes())}${p2(now.getSeconds())}`;
  return `${d}-${t}-${randomBytes(3).toString('hex')}`;
}
