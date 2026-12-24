import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locksDir, readJson } from './store.js';

export interface LockInfo {
  resource: string;
  run_id: string;
  created_at: string;
  host: string;
  pid: number;
}

export interface EnterResult {
  acquired: boolean;
  owner: string;
  reentrant?: boolean;
  since?: string;
}

export function lockPath(resource: string): string {
  return path.join(locksDir(), `${resource.replace(/[^A-Za-z0-9._-]/g, '_')}.lock`);
}

/** Existing lock content; null when missing, empty, partial or unparseable (never treated as free). */
function readLock(p: string): LockInfo | null {
  try {
    return readJson<LockInfo>(p);
  } catch {
    return null;
  }
}

export function enterLock(resource: string, runId: string): EnterResult {
  const p = lockPath(resource);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const existing = readLock(p);
  if (existing) {
    if (existing.run_id === runId) return { acquired: true, owner: existing.run_id, reentrant: true };
    return { acquired: false, owner: existing.run_id, since: existing.created_at };
  }
  const body: LockInfo = {
    resource,
    run_id: runId,
    created_at: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    host: os.hostname(),
    pid: process.pid,
  };
  let fd: number;
  try {
    fd = fs.openSync(p, 'wx');
  } catch {
    return { acquired: false, owner: readLock(p)?.run_id ?? 'unknown' };
  }
  try {
    fs.writeSync(fd, JSON.stringify(body));
  } catch (e) {
    // An empty lock file would block everyone forever; remove it and surface the failure.
    try {
      fs.closeSync(fd);
    } catch {
      /* ignore */
    }
    fs.rmSync(p, { force: true });
    throw e;
  }
  fs.closeSync(fd);
  return { acquired: true, owner: runId, reentrant: false };
}

export function exitLock(resource: string, runId: string): boolean {
  const p = lockPath(resource);
  if (!fs.existsSync(p)) return true;
  const existing = readLock(p);
  if (!existing || existing.run_id !== runId) return false;
  fs.rmSync(p, { force: true });
  return true;
}

export function listLocks(): LockInfo[] {
  let names: string[];
  try {
    names = fs.readdirSync(locksDir()).filter((n) => n.endsWith('.lock')).sort();
  } catch {
    return [];
  }
  const out: LockInfo[] = [];
  for (const n of names) {
    const l = readLock(path.join(locksDir(), n));
    if (l) out.push(l);
  }
  return out;
}

export function runLocks(runId: string): LockInfo[] {
  return listLocks().filter((l) => l.run_id === runId);
}
