import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import {
  confirmationValid,
  gateValid,
  recordConfirmation,
  runFingerprint,
  saveGate,
  scopeHash,
  treeFingerprint,
} from '../../src/core/gates.js';
import { sha256File, sha256Text } from '../../src/core/hash.js';
import { ENGINE_VERSION } from '../../src/core/result.js';
import { git } from '../../src/core/git.js';
import { readJson } from '../../src/core/store.js';
import type { Run, TaskProfile } from '../../src/core/run.js';
import { makeRepo } from '../helpers/repo.js';

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-gates-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function mkRun(): Run {
  const dir = path.join(tmp, 'run');
  fs.mkdirSync(dir, { recursive: true });
  const profile = path.join(tmp, 'project-profile.json');
  fs.writeFileSync(profile, '{"status":"APPROVED"}');
  const task = {
    run_id: 'r1',
    target_sha: 'T',
    baseline_sha: 'B',
    scope_hash: 'S',
    environment_name: 'test',
    project_profile_ref: profile,
    project_profile_sha256: sha256File(profile),
    repo_config_sha256: 'RC',
  } as unknown as TaskProfile;
  return { dir, task, state: {} as Run['state'], project: {} as Run['project'] };
}

test('runFingerprint joins 7 parts with | and treats null as empty', () => {
  const run = mkRun();
  expect(runFingerprint(run.task)).toBe(sha256Text(['T', 'B', 'S', 'test', run.task.project_profile_sha256, ENGINE_VERSION, 'RC'].join('|')));
  const t = { ...run.task, target_sha: null, scope_hash: null, repo_config_sha256: null } as TaskProfile;
  expect(runFingerprint(t)).toBe(sha256Text(['', 'B', '', 'test', run.task.project_profile_sha256, ENGINE_VERSION, ''].join('|')));
});

test('saved PASS gate is valid; scope change makes it STALE (T07)', () => {
  const run = mkRun();
  expect(gateValid(run, 'G2')).toEqual({ valid: false, reason: 'G2 missing' });
  const rec = saveGate(run, 'G2', 'PASS', [], { k: 1 });
  expect(rec).toMatchObject({ gate: 'G2', run_id: 'r1', status: 'PASS', reasons: [], detail: { k: 1 } });
  expect(readJson(path.join(run.dir, 'evidence', 'gates', 'G2.json'))).toMatchObject({ gate: 'G2' });
  expect(fs.readFileSync(path.join(run.dir, 'events.jsonl'), 'utf8')).toContain('"type":"gate"');
  expect(gateValid(run, 'G2')).toEqual({ valid: true, reason: '' });
  run.task.scope_hash = 'other';
  expect(gateValid(run, 'G2')).toEqual({
    valid: false,
    reason: 'G2 STALE (SHA, scope, environment, profile or version changed)',
  });
});

test('editing the profile file after the run was created makes a saved PASS gate STALE', () => {
  const run = mkRun();
  saveGate(run, 'G0', 'PASS');
  expect(gateValid(run, 'G0').valid).toBe(true);
  fs.writeFileSync(run.task.project_profile_ref, '{"status":"APPROVED","approved_by":"someone else"}');
  expect(gateValid(run, 'G0')).toEqual({
    valid: false,
    reason: 'G0 STALE (project profile file changed since the run was created)',
  });
});

test('non-PASS gate is invalid with its status; detail omitted when not given', () => {
  const run = mkRun();
  const rec = saveGate(run, 'G0', 'NEED_USER', ['need x']);
  expect('detail' in rec).toBe(false);
  expect(gateValid(run, 'G0')).toEqual({ valid: false, reason: 'G0 status NEED_USER' });
});

test('scopeHash is order-insensitive and ordinal', () => {
  expect(scopeHash(['B', 'a'], 'x', 'y')).toBe(scopeHash(['a', 'B'], 'x', 'y'));
  expect(scopeHash(['B', 'a'], 'x', 'y')).toBe(sha256Text('B\na|x|y'));
});

test('person confirmation binds to fingerprint and file hashes', () => {
  const run = mkRun();
  fs.mkdirSync(path.join(run.dir, 'scope'), { recursive: true });
  const f = path.join(run.dir, 'scope', 'change-analysis.json');
  fs.writeFileSync(f, 'v1');
  const files = ['scope/change-analysis.json'];
  expect(confirmationValid(run, 'analysis', files)).toBeNull();
  recordConfirmation(run, 'analysis', files, 'alice', { note: 'n' });
  const rec = confirmationValid(run, 'analysis', files) as Record<string, unknown>;
  expect(rec).toMatchObject({ approved_by: 'alice', note: 'n' });
  fs.writeFileSync(f, 'v2');
  expect(confirmationValid(run, 'analysis', files)).toBeNull();
  fs.writeFileSync(f, 'v1');
  expect(confirmationValid(run, 'analysis', files)).not.toBeNull();
  run.task.target_sha = 'moved';
  expect(confirmationValid(run, 'analysis', files)).toBeNull();
});

test('treeFingerprint: ordinal sort, default exclude, hidden files, exclude list', () => {
  const d = path.join(tmp, 'tree');
  fs.mkdirSync(path.join(d, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), 'b');
  fs.writeFileSync(path.join(d, 'Z.txt'), 'BB');
  fs.writeFileSync(path.join(d, '.hidden'), 'h');
  fs.writeFileSync(path.join(d, 'sub', 'c.txt'), 'c');
  fs.writeFileSync(path.join(d, 'delivery-manifest.json'), '{}');
  const t = treeFingerprint(d);
  expect(t.files.map((f) => f.path)).toEqual(['.hidden', 'Z.txt', 'a.txt', 'sub/c.txt']);
  expect(t.files[1]).toEqual({ path: 'Z.txt', sha256: sha256Text('BB'), size: 2 });
  const lines = t.files.map((f) => `${f.path}\t${f.sha256}`).join('\n');
  expect(t.fingerprint).toBe(sha256Text(lines));
  const t2 = treeFingerprint(d, ['delivery-manifest.json', 'sub/c.txt']);
  expect(t2.files.map((f) => f.path)).toEqual(['.hidden', 'Z.txt', 'a.txt']);
});

test('scopeHash and name-only diff are identical across autocrlf checkouts (Review Focus 3)', () => {
  const src = path.join(tmp, 'src');
  const { sha: base } = makeRepo(src, { 'a.txt': 'one\r\ntwo\r\n', 'keep.txt': 'k\n' });
  fs.writeFileSync(path.join(src, 'a.txt'), 'one\r\ntwo\r\nthree\r\n');
  fs.writeFileSync(path.join(src, 'new.txt'), 'n\r\n');
  expect(git(['add', '-A'], src).code).toBe(0);
  expect(git(['commit', '-q', '-m', 'change'], src).code).toBe(0);
  const head = git(['rev-parse', 'HEAD'], src).out[0]!;
  const results = ['true', 'false'].map((mode) => {
    const c = path.join(tmp, `clone-${mode}`);
    const r = git(['clone', '-q', '-c', `core.autocrlf=${mode}`, src, c]);
    expect(r.code, r.err).toBe(0);
    const d = git(['diff', '--name-only', base, head], c);
    expect(d.code, d.err).toBe(0);
    return { names: d.out, hash: scopeHash(d.out, base, head) };
  });
  expect(results[0]!.names).toEqual(['a.txt', 'new.txt']);
  expect(results[0]).toEqual(results[1]);
});

test('saveGate and recordConfirmation mask secrets in nested strings', () => {
  const run = mkRun();
  const secret = ['pass', 'word=hunter2'].join('');
  saveGate(run, 'G1', 'PASS', [], { a: [secret, { b: secret }], n: 5 });
  const g = readJson<{ detail: { a: [string, { b: string }]; n: number } }>(
    path.join(run.dir, 'evidence', 'gates', 'G1.json'),
  );
  expect(JSON.stringify(g!.detail)).not.toContain('hunter2');
  expect(g!.detail.n).toBe(5);
  fs.writeFileSync(path.join(run.dir, 'f.txt'), 'x');
  recordConfirmation(run, 'scope', ['f.txt'], 'me', { note: secret });
  const a = readJson<{ note: string }>(path.join(run.dir, 'approvals', 'scope.json'));
  expect(a!.note).not.toContain('hunter2');
});

test('empty files list is rejected', () => {
  const run = mkRun();
  expect(() => recordConfirmation(run, 'scope', [], 'me')).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  expect(() => confirmationValid(run, 'scope', [])).toThrow(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
});

/** A link to a folder: a junction, which a Windows account without the symlink right may still create. */
function linkTo(target: string, at: string): void {
  fs.symlinkSync(target, at, 'junction');
}

test('I5 treeFingerprint counts a symbolic link: adding one or retargeting it changes the fingerprint', () => {
  const d = path.join(tmp, 'linked');
  fs.mkdirSync(path.join(d, 'one'), { recursive: true });
  fs.mkdirSync(path.join(d, 'two'), { recursive: true });
  fs.writeFileSync(path.join(d, 'a.txt'), 'a');
  const plain = treeFingerprint(d, []).fingerprint;
  linkTo(path.join(d, 'one'), path.join(d, 'ln'));
  const withLink = treeFingerprint(d, []);
  expect(withLink.files.find((f) => f.path === 'ln')).toMatchObject({ link: true, size: 0 });
  expect(withLink.fingerprint).not.toBe(plain);
  fs.rmSync(path.join(d, 'ln'), { recursive: true, force: true });
  linkTo(path.join(d, 'two'), path.join(d, 'ln'));
  expect(treeFingerprint(d, []).fingerprint).not.toBe(withLink.fingerprint);
});
