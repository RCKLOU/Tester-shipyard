import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { appendHistoryOnce, lastHistoryEvent, readPending, removePending, writeCurrent, writePending, type PendingRecord } from '../../src/deploy/records.js';
import { pendingReason, readReservation, releaseTarget, reserveTarget, targetDir } from '../../src/deploy/reservation.js';

let home: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-rec-'));
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});

const rec = (runId = 'run-1'): PendingRecord => ({
  run_id: runId, target_id: 'prod', sha: 'abc', package_sha256: 'def', result: 'success',
  reported_by: 'tester', reported_at: '2026-12-17T00:00:00Z', note: '',
});
const history = (): string[] =>
  fs.readFileSync(path.join(targetDir('p', 'prod'), 'history.jsonl'), 'utf8').split('\n').filter(Boolean);

test('pending round trip and removal by the owning run', () => {
  expect(readPending('p', 'prod')).toBeNull();
  writePending('p', 'prod', rec());
  expect(readPending('p', 'prod')?.run_id).toBe('run-1');
  expect(removePending('p', 'prod', 'run-1')).toBe(true);
  expect(readPending('p', 'prod')).toBeNull();
  expect(removePending('p', 'prod', 'run-1')).toBe(false);
});

test('removePending by another run keeps the file', () => {
  writePending('p', 'prod', rec());
  expect(removePending('p', 'prod', 'run-2')).toBe(false);
  expect(fs.existsSync(path.join(targetDir('p', 'prod'), 'pending.json'))).toBe(true);
});

test('appendHistoryOnce writes one line per (event, run_id)', () => {
  expect(appendHistoryOnce('p', 'prod', 'verified', { run_id: 'run-1', sha: 'abc' })).toBe(true);
  expect(appendHistoryOnce('p', 'prod', 'verified', { run_id: 'run-1', sha: 'abc' })).toBe(false);
  expect(history()).toHaveLength(1);
  const line = JSON.parse(history()[0]!);
  expect(line.event).toBe('verified');
  expect(line.run_id).toBe('run-1');
  expect(typeof line.at).toBe('string');
  expect(appendHistoryOnce('p', 'prod', 'verified', { run_id: 'run-2' })).toBe(true);
  expect(appendHistoryOnce('p', 'prod', 'superseded', { run_id: 'run-1' })).toBe(true);
  expect(history()).toHaveLength(3);
});

test('writeCurrent writes current.json', () => {
  writeCurrent('p', 'prod', {
    project_id: 'p', target_id: 'prod', sha: 'abc', package_sha256: 'def', source: 'm3b', recorded_by: 't', verified_at: 'x',
  });
  const cur = JSON.parse(fs.readFileSync(path.join(targetDir('p', 'prod'), 'current.json'), 'utf8'));
  expect(cur.sha).toBe('abc');
});

test('releaseTarget only releases the holder and logs history', () => {
  reserveTarget('p', 'prod', 'run-1', 'fp');
  expect(releaseTarget('p', 'prod', 'run-2', 'x')).toBe(false);
  expect(readReservation('p', 'prod')?.run_id).toBe('run-1');
  expect(releaseTarget('p', 'prod', 'run-1', 'finalize')).toBe(true);
  expect(readReservation('p', 'prod')).toBeNull();
  const line = JSON.parse(history()[0]!);
  expect(line).toMatchObject({ event: 'reservation-released', run_id: 'run-1', why: 'finalize' });
  expect(releaseTarget('p', 'prod', 'run-1', 'finalize')).toBe(false);
});

test('a corrupt pending.json reads as null but still blocks the target', () => {
  fs.mkdirSync(targetDir('p', 'prod'), { recursive: true });
  fs.writeFileSync(path.join(targetDir('p', 'prod'), 'pending.json'), '[1,2]');
  expect(readPending('p', 'prod')).toBeNull();
  expect(pendingReason('p', 'prod')).toContain('DEPLOYMENT_UNVERIFIED');
  fs.writeFileSync(path.join(targetDir('p', 'prod'), 'pending.json'), '{not json');
  expect(readPending('p', 'prod')).toBeNull();
});

test('releaseTarget logs history before removing the file, so a failed removal can be retried', () => {
  reserveTarget('p', 'prod', 'run-1', 'fp');
  const spy = vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
    throw new Error('disk');
  });
  expect(() => releaseTarget('p', 'prod', 'run-1', 'finalize')).toThrow('disk');
  spy.mockRestore();
  expect(history().filter((l) => JSON.parse(l).event === 'reservation-released')).toHaveLength(1);
  expect(readReservation('p', 'prod')?.run_id).toBe('run-1');
  expect(releaseTarget('p', 'prod', 'run-1', 'finalize')).toBe(true);
  expect(readReservation('p', 'prod')).toBeNull();
  expect(history().filter((l) => JSON.parse(l).event === 'reservation-released')).toHaveLength(1);
});

test('A2 lastHistoryEvent: missing file null; last event wins; a damaged last line is skipped', () => {
  expect(lastHistoryEvent('p', 'prod')).toBeNull();
  appendHistoryOnce('p', 'prod', 'verified', { run_id: 'r1' });
  appendHistoryOnce('p', 'prod', 'superseded', { run_id: 'r2' });
  expect(lastHistoryEvent('p', 'prod')).toBe('superseded');
  fs.appendFileSync(path.join(targetDir('p', 'prod'), 'history.jsonl'), '{not json\n\n');
  expect(lastHistoryEvent('p', 'prod')).toBe('superseded');
});

test('Final: lastHistoryEvent returns null when history.jsonl cannot be read', () => {
  fs.mkdirSync(path.join(targetDir('p', 'prod'), 'history.jsonl'), { recursive: true });
  expect(lastHistoryEvent('p', 'prod')).toBeNull();
});
