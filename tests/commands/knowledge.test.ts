import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { git } from '../../src/core/git.js';
import { isConfirmed, loadKnowledge } from '../../src/project/knowledge.js';
import { discover, json, tmp, validDraft, writeDraft } from '../helpers/project.js';
import { makeOrigin } from '../helpers/repo.js';

let home: string;
let work: string;
let origin: string;
let shas: string[];
const saved = process.env.SHIPYARD_HOME;

beforeEach(() => {
  home = tmp('shipyard-kc-home-');
  work = tmp('shipyard-kc-work-');
  process.env.SHIPYARD_HOME = home;
  ({ origin, shas } = makeOrigin(work, [
    { pr: 101, style: 'merge', files: { 'package.json': '{"name":"a"}', 'src/a.js': 'a\n' } },
    { pr: 102, style: 'merge', files: { 'src/b.js': 'b\n' } },
  ]));
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const kFile = () => path.join(home, 'projects', 'demo', 'knowledge.json');
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));

async function register() {
  await discover('demo', origin);
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(origin))]);
  const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
  fs.writeFileSync(pf, JSON.stringify({ ...readJ(pf), status: 'APPROVED', approved_by: 'Alice', repo_config_sha256: 'absent' }, null, 2));
}

/** A run acquired on main with the baseline at the first commit. */
async function acquiredRun(): Promise<{ id: string; dir: string }> {
  const c0 = git(['rev-list', '--max-parents=0', 'main'], origin).out[0]!;
  const d = path.join(home, 'deployments', 'demo', 'prod-a');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'current.json'), JSON.stringify({ project_id: 'demo', target_id: 'prod-a', sha: c0, package_sha256: null, source: 'manual-initial' }));
  const r = await sy('new', '--project-id', 'demo', '--mode', 'prepare', '--target-id', 'prod-a');
  const id = r.run_id as string;
  expect((await sy('preflight', '--run-id', id)).status).toBe('PASS');
  expect((await sy('acquire', '--run-id', id)).status).toBe('PASS');
  return { id, dir: path.join(home, 'runs', 'demo', id) };
}

test('discover writes a DISCOVERED knowledge file and asks for knowledge-confirm', async () => {
  const d = await discover('demo', origin);
  expect(d.knowledge_files).toBe(1);
  expect(d.needs.join(' ')).toMatch(/knowledge-confirm --project-id demo/);
  const k = readJ(kFile());
  expect(k).toMatchObject({ status: 'DISCOVERED', head: shas[1], source: 'discover', previous_confirmed_head: null });
  expect(k.files['package.json'].category).toBe('build');
  expect(k.confirmation).toBeUndefined();
});

test('knowledge-confirm without discovery is BLOCKED NO_DISCOVERY', async () => {
  const o = await sy('knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice');
  expect(o.status).toBe('BLOCKED');
  expect(o.reasons[0]).toMatch(/^NO_DISCOVERY: /);
});

test('knowledge-confirm binds the fingerprint and writes history; a hand edit breaks the binding', async () => {
  await discover('demo', origin);
  const o = await sy('knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice', '--reason', 'reviewed');
  expect(o).toMatchObject({ status: 'DONE', head: shas[1], files: 1, categories: ['build'] });
  const k = readJ(kFile());
  expect(k.status).toBe('CONFIRMED');
  expect(k.confirmation).toMatchObject({ approved_by: 'Alice', fingerprint: k.fingerprint, note: 'reviewed' });
  expect(o.fingerprint8).toBe(k.fingerprint.slice(0, 8));
  expect(isConfirmed(loadKnowledge('demo'))).toBe(true);
  const hist = fs.readFileSync(path.join(home, 'projects', 'demo', 'knowledge-history.jsonl'), 'utf8').trim().split('\n');
  expect(hist).toHaveLength(1);

  k.files['package.json'].hash = 'edited';
  fs.writeFileSync(kFile(), JSON.stringify(k));
  expect(isConfirmed(loadKnowledge('demo'))).toBe(false);
  const again = await sy('knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice');
  expect(again).toMatchObject({ status: 'ERROR', code: 'KNOWLEDGE_INVALID' });
});

test('knowledge-confirm needs --approved-by', async () => {
  await discover('demo', origin);
  expect(await sy('knowledge-confirm', '--project-id', 'demo')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

test('re-discover resets the confirmation and carries the last confirmed head', async () => {
  await discover('demo', origin);
  await sy('knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice');
  await discover('demo', origin);
  expect(readJ(kFile())).toMatchObject({ status: 'DISCOVERED', previous_confirmed_head: shas[1] });
  await discover('demo', origin);
  expect(readJ(kFile()).previous_confirmed_head).toBe(shas[1]);
});

test('discover with an invalid shipyard.config.json still writes knowledge with built-in rules', async () => {
  const bad = makeOrigin(path.join(work, 'bad'), [{ pr: 1, style: 'merge', files: { 'shipyard.config.json': '{ nope', 'a.sln': 'x' } }]);
  await discover('demo', bad.origin);
  expect(readJ(kFile()).files['a.sln'].category).toBe('build');
});

test('knowledge-confirm --run-id confirms the fingerprint at the locked sha', async () => {
  await register();
  await sy('knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice');
  // An older confirmed set: a consistent file whose package.json hash differs from the run's.
  const { fingerprintHash } = await import('../../src/project/knowledge.js');
  const k0 = readJ(kFile());
  k0.files['package.json'].hash = 'older';
  k0.fingerprint = fingerprintHash(k0.files);
  k0.confirmation.fingerprint = k0.fingerprint;
  fs.writeFileSync(kFile(), JSON.stringify(k0));
  const { id, dir } = await acquiredRun();
  expect(readJ(path.join(dir, 'scope', 'knowledge.json'))).toMatchObject({ status: 'DRIFT', categories: ['build'] });

  const o = await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Bob');
  expect(o).toMatchObject({ status: 'DONE', run_id: id, head: shas[1] });
  expect(o.accepted_changes).toEqual([{ path: 'package.json', category: 'build', change: 'modified' }]);
  const k = readJ(kFile());
  expect(k).toMatchObject({ status: 'CONFIRMED', head: shas[1], source: `run:${id}`, previous_confirmed_head: shas[1] });
  expect(isConfirmed(loadKnowledge('demo'))).toBe(true);
  expect(readJ(path.join(dir, 'scope', 'knowledge.json'))).toMatchObject({ status: 'IN_SYNC', changes: [], knowledge_fingerprint: k.fingerprint });
});

test('knowledge-confirm --run-id refuses another project, a missing check and a stale check', async () => {
  await register();
  const { id, dir } = await acquiredRun();
  const other = await sy('knowledge-confirm', '--project-id', 'other', '--run-id', id, '--approved-by', 'Bob');
  expect(other).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });

  const rkPath = path.join(dir, 'scope', 'knowledge.json');
  const rk = readJ(rkPath);
  fs.writeFileSync(rkPath, JSON.stringify({ ...rk, target_sha: 'f'.repeat(40) }));
  const stale = await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Bob');
  expect(stale.status).toBe('BLOCKED');
  expect(stale.reasons[0]).toMatch(/^KNOWLEDGE_NOT_CHECKED: /);

  fs.rmSync(rkPath);
  const missing = await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Bob');
  expect(missing.reasons[0]).toMatch(/^KNOWLEDGE_NOT_CHECKED: /);
});

test('knowledge-confirm --run-id on a closed run is RUN_CLOSED', async () => {
  await register();
  const { id } = await acquiredRun();
  expect((await sy('cancel', '--run-id', id)).status).toBe('DONE');
  expect(await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Bob')).toMatchObject({ status: 'ERROR', code: 'RUN_CLOSED' });
});

test('knowledge-confirm --run-id refuses a hand-edited run file and a pre-merge run', async () => {
  await register();
  const { id, dir } = await acquiredRun();
  const rkPath = path.join(dir, 'scope', 'knowledge.json');
  const rk = readJ(rkPath);
  fs.writeFileSync(rkPath, JSON.stringify({ ...rk, files: { 'package.json': { category: 'build', hash: 'forged' } } }));
  const forged = await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Bob');
  expect(forged.reasons[0]).toMatch(/^KNOWLEDGE_NOT_CHECKED: /);
  expect(fs.existsSync(kFile()) && readJ(kFile()).status).toBe('DISCOVERED');

  fs.writeFileSync(rkPath, JSON.stringify(rk));
  const srcPath = path.join(dir, 'scope', 'source.json');
  const src = readJ(srcPath);
  fs.writeFileSync(srcPath, JSON.stringify({ ...src, selection: { ...(src.selection ?? {}), pre_merge: { merge_ref: 'refs/pull/7/merge' } } }));
  const pre = await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Bob');
  expect(pre.status).toBe('BLOCKED');
  expect(pre.reasons[0]).toMatch(/^KNOWLEDGE_PRE_MERGE: /);
});

test('knowledge-confirm --run-id on an UNKNOWN run reports a new baseline with its categories', async () => {
  await register();
  const { id } = await acquiredRun();
  const o = await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Bob');
  expect(o).toMatchObject({ status: 'DONE', new_baseline: true, accepted_changes: [], categories: ['build'], files: 1 });
});

test('a git failure while fingerprinting records UNKNOWN KNOWLEDGE_UNREADABLE instead of throwing', async () => {
  await register();
  const { id, dir } = await acquiredRun();
  const { loadRun } = await import('../../src/core/run.js');
  const { syncRun } = await import('../../src/project/knowledge.js');
  const run = loadRun(id);
  run.task.target_sha = 'd'.repeat(40); // not in the clone
  const rec = syncRun(run, { commands: { test: 'npm test' } });
  expect(rec).toMatchObject({ status: 'UNKNOWN', unknown_reason: 'KNOWLEDGE_UNREADABLE' });
  expect(readJ(path.join(dir, 'scope', 'knowledge.json')).unknown_reason).toBe('KNOWLEDGE_UNREADABLE');
});