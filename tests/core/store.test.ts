import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  appendEvent,
  deploymentsDir,
  locksDir,
  newRunId,
  projectDir,
  readJson,
  runsDir,
  shipyardHome,
  writeJsonAtomic,
} from '../../src/core/store.js';
import { filesHash, sha256File, sha256Text } from '../../src/core/hash.js';
import { ShipyardError } from '../../src/core/result.js';

let tmp: string;
const savedHome = process.env.SHIPYARD_HOME;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-store-'));
  process.env.SHIPYARD_HOME = tmp;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedHome === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = savedHome;
  fs.rmSync(tmp, { recursive: true, force: true });
});

function epermError(): NodeJS.ErrnoException {
  return Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
}

test('directory helpers follow SHIPYARD_HOME at call time', () => {
  expect(shipyardHome()).toBe(tmp);
  expect(runsDir()).toBe(path.join(tmp, 'runs'));
  expect(projectDir('p1')).toBe(path.join(tmp, 'projects', 'p1'));
  expect(locksDir()).toBe(path.join(tmp, 'locks'));
  expect(deploymentsDir()).toBe(path.join(tmp, 'deployments'));
});

test('shipyardHome falls back to ~/.shipyard', () => {
  delete process.env.SHIPYARD_HOME;
  expect(shipyardHome()).toBe(path.join(os.homedir(), '.shipyard'));
});

test('write/read round trip creates parent dirs and leaves no temp file', () => {
  const p = path.join(tmp, 'a', 'b', 'x.json');
  writeJsonAtomic(p, { n: 1, s: 'héllo' });
  expect(readJson(p)).toEqual({ n: 1, s: 'héllo' });
  expect(fs.readdirSync(path.dirname(p))).toEqual(['x.json']);
  expect(fs.readFileSync(p)[0]).not.toBe(0xef); // no BOM
});

test('readJson: missing and empty give null, tolerates BOM, invalid throws JSON_INVALID', () => {
  expect(readJson(path.join(tmp, 'none.json'))).toBeNull();
  const empty = path.join(tmp, 'e.json');
  fs.writeFileSync(empty, '  \n');
  expect(readJson(empty)).toBeNull();
  const bom = path.join(tmp, 'bom.json');
  fs.writeFileSync(bom, '﻿{"a":1}');
  expect(readJson(bom)).toEqual({ a: 1 });
  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(bad, '{nope');
  let err: unknown;
  try {
    readJson(bad);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ShipyardError);
  expect((err as ShipyardError).code).toBe('JSON_INVALID');
});

test('newRunId format', () => {
  expect(newRunId(new Date('2026-12-08T01:02:03Z'))).toMatch(/^\d{8}-\d{6}-[0-9a-f]{6}$/);
  expect(newRunId()).toMatch(/^\d{8}-\d{6}-[0-9a-f]{6}$/);
});

test('appendEvent writes compact JSONL with protected strings', () => {
  const run = path.join(tmp, 'run');
  fs.mkdirSync(run);
  appendEvent(run, 'created', { mode: 'a', note: 'password=xyz here', n: 3 });
  appendEvent(run, 'state');
  const lines = fs.readFileSync(path.join(run, 'events.jsonl'), 'utf8').split('\n');
  expect(lines.at(-1)).toBe('');
  const e1 = JSON.parse(lines[0]!);
  expect(e1.type).toBe('created');
  expect(e1.at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  expect(e1.note).toBe('password=*** here');
  expect(e1.n).toBe('3');
  expect(JSON.parse(lines[1]!).type).toBe('state');
});

test('sha256Text / sha256File', () => {
  expect(sha256Text('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  const f = path.join(tmp, 'f.txt');
  fs.writeFileSync(f, 'abc');
  expect(sha256File(f)).toBe(sha256Text('abc'));
  expect(sha256File(path.join(tmp, 'nope'))).toBe('');
});

test('filesHash joins file hashes with | and marks missing', () => {
  fs.mkdirSync(path.join(tmp, 'd'));
  fs.writeFileSync(path.join(tmp, 'd', 'a.txt'), 'abc');
  const h = filesHash(tmp, ['d/a.txt', 'gone.txt']);
  expect(h).toBe(`${sha256Text('abc')}|missing`);
  expect(filesHash(tmp, [])).toBe('');
});

test('rename retried on EPERM: two failures then success', () => {
  const p = path.join(tmp, 'r.json');
  writeJsonAtomic(p, { v: 'old' });
  const real = fs.renameSync.bind(fs);
  let calls = 0;
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation((a, b) => {
    if (++calls <= 2) throw epermError();
    real(a, b);
  });
  writeJsonAtomic(p, { v: 'new' });
  expect(spy).toHaveBeenCalledTimes(3);
  expect(readJson(p)).toEqual({ v: 'new' });
  expect(fs.readdirSync(tmp).filter((n) => n.endsWith('.tmp'))).toEqual([]);
});

test('always EPERM: WRITE_FAILED, old file unchanged, no temp left', () => {
  const p = path.join(tmp, 'r.json');
  writeJsonAtomic(p, { v: 'old' });
  const spy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
    throw epermError();
  });
  let err: unknown;
  try {
    writeJsonAtomic(p, { v: 'new' });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ShipyardError);
  expect((err as ShipyardError).code).toBe('WRITE_FAILED');
  expect(spy).toHaveBeenCalledTimes(5);
  vi.restoreAllMocks();
  expect(readJson(p)).toEqual({ v: 'old' });
  expect(fs.readdirSync(tmp).filter((n) => n.endsWith('.tmp'))).toEqual([]);
});

test('appendEvent: data keys at/type cannot overwrite reserved fields', () => {
  const dir = path.join(tmp, 'evrun');
  appendEvent(dir, 'real', { at: 'fake', type: 'fake', x: 1 });
  const ev = JSON.parse(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').trim());
  expect(ev.type).toBe('real');
  expect(ev.at).not.toBe('fake');
  expect(ev.x).toBe('1');
});

test('writeJsonAtomic: unserializable value gives WRITE_FAILED and leaves no temp file', () => {
  const p = path.join(tmp, 'w', 'a.json');
  let err: unknown;
  try {
    writeJsonAtomic(p, undefined);
  } catch (e) {
    err = e;
  }
  expect((err as ShipyardError).code).toBe('WRITE_FAILED');
  expect(fs.readdirSync(path.dirname(p))).toEqual([]);
});
