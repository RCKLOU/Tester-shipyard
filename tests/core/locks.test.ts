import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { enterLock, exitLock, lockPath, runLocks } from '../../src/core/locks.js';

let home: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-locks-'));
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});

test('lockPath sanitizes the resource name', () => {
  expect(lockPath('env-a/b c:1')).toBe(path.join(home, 'locks', 'env-a_b_c_1.lock'));
});

test('T13a: a held lock is refused and names the owner', () => {
  expect(enterLock('env-x', 'r1')).toMatchObject({ acquired: true, owner: 'r1', reentrant: false });
  const r = enterLock('env-x', 'r2');
  expect(r.acquired).toBe(false);
  expect(r.owner).toBe('r1');
});

test('lock file body has resource, run_id, created_at, host, pid', () => {
  enterLock('env-x', 'r1');
  const body = JSON.parse(fs.readFileSync(lockPath('env-x'), 'utf8'));
  expect(Object.keys(body)).toEqual(['resource', 'run_id', 'created_at', 'host', 'pid']);
  expect(body.run_id).toBe('r1');
  expect(body.pid).toBe(process.pid);
});

test('same run re-enters', () => {
  enterLock('env-x', 'r1');
  expect(enterLock('env-x', 'r1')).toMatchObject({ acquired: true, owner: 'r1', reentrant: true });
});

test('T13b: only the owner releases', () => {
  expect(exitLock('nothing', 'r1')).toBe(true);
  enterLock('env-x', 'r1');
  expect(exitLock('env-x', 'r2')).toBe(false);
  expect(fs.existsSync(lockPath('env-x'))).toBe(true);
  expect(exitLock('env-x', 'r1')).toBe(true);
  expect(fs.existsSync(lockPath('env-x'))).toBe(false);
});

test('runLocks lists only that run locks', () => {
  enterLock('a', 'r1');
  enterLock('b', 'r2');
  enterLock('c', 'r1');
  expect(runLocks('r1').map((l) => l.resource).sort()).toEqual(['a', 'c']);
});

test('an empty (mid-write) lock file counts as held', () => {
  fs.mkdirSync(path.dirname(lockPath('env-x')), { recursive: true });
  fs.writeFileSync(lockPath('env-x'), '');
  expect(enterLock('env-x', 'r1')).toMatchObject({ acquired: false, owner: 'unknown' });
  expect(fs.existsSync(lockPath('env-x'))).toBe(true);
});

test('Review Focus 4: 8 processes race, exactly one acquires', async () => {
  const startAt = Date.now() + 2500;
  const children = Array.from({ length: 8 }, (_, i) =>
    spawn(process.execPath, ['--import', 'tsx', 'tests/helpers/lock-child.ts', home, 'race', `run-${i}`, String(startAt)], {
      env: { ...process.env, SHIPYARD_HOME: home },
      stdio: ['ignore', 'pipe', 'inherit'],
    }),
  );
  const outs = await Promise.all(
    children.map(
      (c) =>
        new Promise<string>((resolve, reject) => {
          let s = '';
          c.stdout!.on('data', (d) => (s += d));
          c.on('error', reject);
          c.on('close', () => resolve(s));
        }),
    ),
  );
  const results = outs.map((o) => JSON.parse(o.trim()));
  expect(results).toHaveLength(8);
  const winners = results.filter((r) => r.acquired === true);
  expect(winners).toHaveLength(1);
  for (const r of results.filter((x) => !x.acquired)) expect([winners[0].runId, 'unknown']).toContain(r.owner);
}, 20000);

test('a failed write removes the new lock file and rethrows (no empty lock left behind)', () => {
  const spy = vi.spyOn(fs, 'writeSync').mockImplementation(() => {
    throw new Error('disk full');
  });
  expect(() => enterLock('env-w', 'r1')).toThrow('disk full');
  spy.mockRestore();
  expect(fs.existsSync(lockPath('env-w'))).toBe(false);
  expect(enterLock('env-w', 'r2')).toMatchObject({ acquired: true, owner: 'r2' });
});
