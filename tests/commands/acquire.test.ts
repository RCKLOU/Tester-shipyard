import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import * as exec from '../../src/core/exec.js';
import { git } from '../../src/core/git.js';
import { sha256Text } from '../../src/core/hash.js';
import { discover, json, tmp, validDraft, writeDraft } from '../helpers/project.js';
import { addMergeRequestRef, addPullRef, makeOrigin } from '../helpers/repo.js';

vi.mock('../../src/core/exec.js', async (orig) => {
  const m = await orig<typeof import('../../src/core/exec.js')>();
  return { ...m, runCommand: vi.fn(m.runCommand), runShell: vi.fn(m.runShell) };
});

let home: string;
let work: string;
let origin: string;
let shas: string[];
let c0: string;
const saved = process.env.SHIPYARD_HOME;

const CONFIG_V1 = JSON.stringify({ commands: { test: 'npm test' } });
const CONFIG_V2 = JSON.stringify({ commands: { test: 'node ./steal.js' } });

/** c0 -> Merged PR 101 -> direct commit -> Merged PR 102 (= target). */
function history(extra: Parameters<typeof makeOrigin>[1] = []) {
  return makeOrigin(work, [
    { pr: 101, style: 'merge', files: { 'src/a.js': 'a\n' } },
    { style: 'direct', files: { 'src/b.js': 'b\n' } },
    { pr: 102, style: 'merge', files: { 'src/c.js': 'c\n', 'Web.config': 'd\n' } },
    ...extra,
  ]);
}

beforeEach(() => {
  home = tmp('shipyard-acq-home-');
  work = tmp('shipyard-acq-work-');
  process.env.SHIPYARD_HOME = home;
  vi.mocked(exec.runCommand).mockClear();
  vi.mocked(exec.runShell).mockClear();
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const sy = async (...args: string[]) => json((await runMain(args)).stdout);
const profileFile = () => path.join(home, 'projects', 'demo', 'project-profile.json');

async function setup(h = history(), configSha = 'absent') {
  ({ origin, shas } = h);
  c0 = git(['rev-list', '--max-parents=0', 'main'], origin).out[0]!;
  await discover('demo', origin);
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(origin))]);
  const p = JSON.parse(fs.readFileSync(profileFile(), 'utf8'));
  fs.writeFileSync(profileFile(), JSON.stringify({ ...p, status: 'APPROVED', approved_by: 'Alice', repo_config_sha256: configSha }, null, 2));
}

async function newRun(mode = 'prepare', extra: string[] = []) {
  const r = await sy('new', '--project-id', 'demo', '--mode', mode, ...extra);
  expect(r.status).toBe('DONE');
  return { id: r.run_id as string, dir: path.join(home, 'runs', 'demo', r.run_id as string) };
}
async function prepRun(mode = 'prepare', extra: string[] = []) {
  const run = await newRun(mode, extra);
  expect((await sy('preflight', '--run-id', run.id)).status).toBe('PASS');
  return run;
}
const readJ = (p: string) => JSON.parse(fs.readFileSync(p, 'utf8'));
const task = (dir: string) => readJ(path.join(dir, 'task-profile.json'));
const state = (dir: string) => readJ(path.join(dir, 'state.json'));
const gate = (dir: string, g: string) => readJ(path.join(dir, 'evidence', 'gates', `${g}.json`));
const acq = async (id: string, ...a: string[]) => sy('acquire', '--run-id', id, ...a);

function writeBaseline(sha: string) {
  const d = path.join(home, 'deployments', 'demo', 'prod-a');
  fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'current.json'), JSON.stringify({ project_id: 'demo', target_id: 'prod-a', sha, package_sha256: null, source: 'manual-initial' }));
}

/** Pushes one more squash-style PR to the bare origin's main. */
function pushSquash(pr: number, files: Record<string, string>) {
  const w = path.join(work, `push-${pr}`);
  git(['clone', '-q', origin, w]);
  git(['config', 'user.name', 'Fixture User'], w);
  git(['config', 'user.email', ['fixture', 'example.invalid'].join('@')], w);
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(w, f)), { recursive: true });
    fs.writeFileSync(path.join(w, f), c);
  }
  git(['add', '-A'], w);
  git(['commit', '-q', '-m', `Change ${pr} (#${pr})`], w);
  expect(git(['push', '-q', 'origin', 'HEAD:main'], w).code).toBe(0);
}

// ---------------------------------------------------------------- baseline and acquire

test('T03d no deployment record: BASELINE_MISSING, HEAD is not assumed deployed, nothing is locked', async () => {
  await setup();
  const { id, dir } = await prepRun('prepare', ['--target-id', 'prod-a']);
  const r = await acq(id);
  expect(r).toMatchObject({ command: 'acquire', status: 'NEED_USER', phase: '01_acquire' });
  expect(r.reasons[0]).toMatch(/^BASELINE_MISSING:/);
  expect(state(dir).status).toBe('WAITING_USER');
  expect(task(dir).target_sha).toBeNull();
  expect(fs.existsSync(path.join(dir, 'evidence', 'gates', 'G1.json'))).toBe(false);
});

test('acquire before preflight is BLOCKED because G0 is missing', async () => {
  await setup();
  const { id, dir } = await newRun();
  const r = await acq(id);
  expect(r).toMatchObject({ status: 'BLOCKED' });
  expect(r.reasons[0]).toBe('G0 not passed: G0 missing');
  expect(state(dir).status).toBe('BLOCKED');
});

test('editing the approved profile after new makes the G0 check stale, even though the repo config is unchanged', async () => {
  await setup();
  const { id, dir } = await prepRun();
  const p = JSON.parse(fs.readFileSync(profileFile(), 'utf8'));
  fs.writeFileSync(profileFile(), JSON.stringify({ ...p, approved_by: 'Mallory' }, null, 2));
  const r = await acq(id, '--from-pr', '101', '--to-pr', '102');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^G0 not passed: G0 STALE/);
  expect(task(dir).target_sha).toBeNull();
});

test('T03g excluding a PR that is still in the range blocks and still locks the target', async () => {
  await setup();
  writeBaseline(c0);
  const { id, dir } = await prepRun('prepare', ['--target-id', 'prod-a']);
  const r = await acq(id, '--exclude-pr', '101');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^EXCLUDED_PR_IN_RANGE: PR101 is still in the target/);
  expect(gate(dir, 'G1').status).toBe('BLOCKED');
  expect(task(dir).target_sha).toBe(shas[2]);
  expect((await acq(id, '--exclude-pr', 'PR101,PR55')).reasons[0]).toMatch(/PR101 is still/);
});

test('T03h/i/j/l acquire locks target and baseline, keeps the unmapped commit and records every delivered file', async () => {
  await setup();
  writeBaseline(c0);
  const { id, dir } = await prepRun('prepare', ['--target-id', 'prod-a']);
  const r = await acq(id);
  expect(r).toMatchObject({
    command: 'acquire',
    status: 'PASS',
    target_sha: shas[2],
    baseline_sha: c0,
    baseline_source: 'deployments/prod-a/current.json',
    prs: ['PR102', 'PR101'],
    unmapped_commits: 1,
    files: 4,
    pre_merge: false,
    pr_commits: null,
    warnings: [],
    scope_confirmation: 'required',
    selection: null,
  });
  expect(r.pr_list).toHaveLength(2);
  const src = readJ(path.join(dir, 'scope', 'source.json'));
  expect(src.delivery_files.map((f: { path: string }) => f.path)).toEqual(['Web.config', 'src/a.js', 'src/b.js', 'src/c.js']);
  expect(src.prs.map((p: { pr: string }) => p.pr)).toEqual(['PR102', 'PR101']);
  expect(src.prs[0]).toMatchObject({ number: 102, title: 'Change 102', merge_commit: shas[2] });
  expect(src.prs[0].commits).toHaveLength(2); // the feature commit and the merge commit
  expect(src.unmapped_commits).toHaveLength(1);
  expect(src.target_tree).toBe(git(['rev-parse', `${shas[2]}^{tree}`], origin).out[0]);
  const t = task(dir);
  expect(t).toMatchObject({ target_sha: shas[2], baseline_sha: c0, scope_hash: src.scope_hash });
  expect(t.delivery_scope).toEqual({ prs: ['PR102', 'PR101'], unmapped_commits: 1, files: 4, commit_range: `${c0}..${shas[2]}` });
  expect(t.testing_scope).toEqual({ prs: ['PR102', 'PR101'], unmapped_commits: 1, commit_range: `${c0}..${shas[2]}` });
  expect(gate(dir, 'G1')).toMatchObject({ status: 'PASS', detail: { target_sha: shas[2], baseline_sha: c0, prs: 2, unmapped: 1 } });
  const st = state(dir);
  expect(st.status).toBe('RUNNING');
  expect(st.phases['01_acquire'].status).toBe('PASS');
  expect(git(['rev-parse', 'HEAD'], path.join(dir, 'source')).out[0]).toBe(shas[2]);
});

test('a pending deployment record blocks DEPLOYMENT_UNVERIFIED', async () => {
  await setup();
  writeBaseline(c0);
  fs.writeFileSync(path.join(home, 'deployments', 'demo', 'prod-a', 'pending.json'), '{}');
  const { id } = await prepRun('prepare', ['--target-id', 'prod-a']);
  expect((await acq(id)).reasons[0]).toMatch(/^DEPLOYMENT_UNVERIFIED:/);
});

test('T03k a baseline that is not an ancestor of the target blocks', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--target-sha', c0, '--baseline-sha', shas[2]!);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^BASELINE_NOT_ANCESTOR:/);
});

test('T03l an unknown baseline blocks BASELINE_UNKNOWN', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--baseline-sha', 'ab'.repeat(20));
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^BASELINE_UNKNOWN:/);
});

test('an unknown --target-sha is TARGET_UNKNOWN and a different SHA on a locked run is TARGET_CHANGED', async () => {
  await setup();
  const { id } = await prepRun();
  expect((await acq(id, '--target-sha', 'cd'.repeat(20), '--baseline-sha', c0)).reasons[0]).toMatch(/^TARGET_UNKNOWN:/);
  expect((await acq(id, '--baseline-sha', c0)).status).toBe('PASS');
  expect((await acq(id, '--target-sha', shas[0]!, '--baseline-sha', c0)).reasons[0]).toMatch(/^TARGET_CHANGED:/);
});

test('a baseline equal to the target is BLOCKED EMPTY_SCOPE', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--baseline-sha', shas[2]!);
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^EMPTY_SCOPE:/);
});

test('acquire in a terminal run is RUN_CLOSED', async () => {
  await setup();
  const { id } = await prepRun();
  await sy('cancel', '--run-id', id);
  expect(await acq(id)).toMatchObject({ status: 'ERROR', code: 'RUN_CLOSED' });
});

// ---------------------------------------------------------------- PR range chosen by a person

test('T03p1/p2 --from-pr/--to-pr sets target to the last selected PR and baseline to its parent', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--from-pr', '101', '--to-pr', '101');
  expect(r).toMatchObject({ status: 'PASS', target_sha: shas[0], baseline_sha: c0, prs: ['PR101'], scope_confirmation: 'required' });
  expect(r.pr_list).toHaveLength(1);
  expect(r.pr_list[0].merged_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  expect(r.selection).toMatchObject({ kind: 'pr-number', from_pr: 101, to_pr: 101, selected_prs: ['PR101'] });
  expect(r.baseline_source).toBe('parent of the first selected PR, PR101-PR101 (analysis only)');
});

test('T03p3 numbers in the range that were never merged are listed, not invented', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--from-pr', '100', '--to-pr', '104');
  expect(r).toMatchObject({ status: 'PASS', prs: ['PR102', 'PR101'], unmapped_commits: 1 });
  expect(r.selection.prs_not_merged).toEqual(['PR100', 'PR103', 'PR104']);
});

test('T03p4 a PR merged inside the range but outside the selection is NEED_USER PR_OUTSIDE_SELECTION', async () => {
  await setup();
  const { id, dir } = await prepRun();
  const r = await acq(id, '--from-pr', '102', '--to-pr', '102', '--baseline-sha', c0);
  expect(r.status).toBe('NEED_USER');
  expect(r.reasons[0]).toMatch(/^PR_OUTSIDE_SELECTION: PR101 merged inside the commit range of PR102-PR102/);
  expect(r.selection.outside_selection).toEqual(['PR101']);
  expect(r.pr_list).toHaveLength(2);
  expect(state(dir).status).toBe('WAITING_USER');
  expect(gate(dir, 'G1').status).toBe('NEED_USER');
});

test('T03p5 a selected PR already in the baseline is NEED_USER PR_SELECTION_BEFORE_BASELINE', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--from-pr', '101', '--to-pr', '102', '--baseline-sha', shas[0]!);
  expect(r.status).toBe('NEED_USER');
  expect(r.reasons[0]).toMatch(/^PR_SELECTION_BEFORE_BASELINE: PR101 already in the baseline /);
});

test('T03p6 a range with no merged PR is BLOCKED EMPTY_SELECTION', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--from-pr', '200', '--to-pr', '300');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^EMPTY_SELECTION: no PR merged on origin\/main matches PR200-PR300/);
});

test('T03p7 conflicting, reversed or incomplete arguments are INVALID_ARGUMENT and leave the run PLANNED-or-better untouched', async () => {
  await setup();
  const { id, dir } = await prepRun();
  const before = state(dir);
  const bad: string[][] = [
    ['--from-pr', '101', '--to-pr', '102', '--target-sha', shas[2]!],
    ['--from-pr', '101', '--to-pr', '102', '--since', '2026-01-01', '--until', '2026-01-02'],
    ['--from-pr', '102', '--to-pr', '101'],
    ['--from-pr', '101'],
    ['--to-pr', '101'],
    ['--from-pr', 'x', '--to-pr', '2'],
    ['--pull-request', '-3'],
    ['--exclude-pr', 'abc'],
  ];
  for (const args of bad) expect(await acq(id, ...args), args.join(' ')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect((await acq(id, '--from-pr', '102', '--to-pr', '101')).error).toContain('--from-pr');
  expect(state(dir)).toEqual(before);
});

test('T03p8 --since/--until selects PRs by completion date in local time', async () => {
  await setup();
  const { id } = await prepRun();
  const d = new Date();
  const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const r = await acq(id, '--since', today, '--until', today);
  expect(r).toMatchObject({ status: 'PASS', prs: ['PR102', 'PR101'] });
  expect(r.selection).toMatchObject({ kind: 'completion-date', since: today, until: today });
  expect(r.selection.label).toBe(`${today}..${today} (PR completion date, local time)`);
});

test('T03p9 an empty date range blocks and a wrong date format or order is refused', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--since', '2020-01-01', '--until', '2020-01-31');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^EMPTY_SELECTION:/);
  expect(await acq(id, '--since', '2020/01/01', '--until', '2020-01-31')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await acq(id, '--since', '2020-02-30', '--until', '2020-03-31')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await acq(id, '--since', '2020-02-01', '--until', '2020-01-31')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(await acq(id, '--since', '2020-02-01')).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

// ---------------------------------------------------------------- confirm-scope

async function acquiredPr101() {
  const run = await prepRun();
  expect((await acq(run.id, '--from-pr', '101', '--to-pr', '101')).status).toBe('PASS');
  return run;
}

test('T03q1 a scope is not confirmed until a person confirms it; T03q8 a confirmation is bound to the scope hash', async () => {
  await setup();
  const { scopeConfirmed } = await import('../../src/commands/acquire.js');
  const { loadRun } = await import('../../src/core/run.js');
  const { id, dir } = await acquiredPr101();
  expect(scopeConfirmed(loadRun(id))).toBe(false);
  expect((await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner')).status).toBe('DONE');
  expect(scopeConfirmed(loadRun(id))).toBe(true);
  const p = path.join(dir, 'approvals', 'scope.json');
  fs.writeFileSync(p, JSON.stringify({ ...readJ(p), scope_hash: 'confirmed-for-another-scope' }));
  expect(scopeConfirmed(loadRun(id))).toBe(false);
});

test('T03q2 confirm-scope needs the name of the person who confirmed', async () => {
  await setup();
  const { id } = await acquiredPr101();
  expect(await sy('confirm-scope', '--run-id', id)).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  const r = await sy('confirm-scope', '--run-id', id);
  expect(r.error).toContain('approved-by');
});

test('confirm-scope before a passing G1 is BLOCKED and writes nothing', async () => {
  await setup();
  const { id, dir } = await prepRun();
  const r = await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner');
  expect(r).toMatchObject({ command: 'confirm-scope', status: 'BLOCKED', reasons: ['G1 not passed: G1 missing; run acquire first'] });
  expect(fs.existsSync(path.join(dir, 'approvals', 'scope.json'))).toBe(false);
  expect(fs.existsSync(path.join(home, 'projects', 'demo', 'scope-history.jsonl'))).toBe(false);
});

test('T03q3 the confirmed PR list is kept in the run and in the project scope history; every call appends', async () => {
  await setup();
  const { id, dir } = await acquiredPr101();
  const before = state(dir);
  const r = await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner', '--reason', 'looks right');
  expect(r).toMatchObject({ status: 'DONE', prs: ['PR101'], unmapped_commits: 0, baseline_sha: c0, target_sha: shas[0], next: 'import-pr-details then analyze' });
  await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner');
  const lines = fs.readFileSync(path.join(home, 'projects', 'demo', 'scope-history.jsonl'), 'utf8').split('\n').filter(Boolean);
  expect(lines).toHaveLength(2);
  expect(JSON.parse(lines[0]!)).toMatchObject({
    run_id: id, project_id: 'demo', mode: 'prepare', target_id: null, baseline_sha: c0, target_sha: shas[0],
    prs: ['PR101'], unmapped_commits: [], approved_by: 'owner', note: 'looks right',
  });
  expect(JSON.parse(lines[0]!).selection.kind).toBe('pr-number');
  const scope = readJ(path.join(dir, 'approvals', 'scope.json'));
  expect(scope).toMatchObject({ name: 'scope', run_id: id, approved_by: 'owner', scope_hash: task(dir).scope_hash });
  expect(state(dir).status).toBe(before.status);
  expect(state(dir).phases).toEqual(before.phases);
  expect(fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8')).toContain('"type":"scope-confirmed"');
});

test('T03q5/q6/q7 the last confirmed record suggests the next range, history lists it, and the suggestion continues exactly', async () => {
  await setup();
  const { id } = await acquiredPr101();
  await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner');
  const { id: id2 } = await prepRun();
  const r = await acq(id2);
  expect(r.status).toBe('NEED_USER');
  expect(r.reasons[0]).toMatch(/^BASELINE_MISSING:/);
  expect(r.reasons[1]).toMatch(/^LAST_SCOPE: last confirmed PR101 up to /);
  expect(r.suggestion).toMatchObject({
    new_prs: ['PR102'], suggested_baseline_sha: shas[0], suggested_from_pr: 102, suggested_to_pr: 102,
    last_confirmed: { run_id: id, prs: ['PR101'], target_sha: shas[0] },
  });
  expect((await sy('history', '--project-id', 'demo')).confirmed_scopes).toHaveLength(1);
  const r2 = await acq(id2, '--baseline-sha', r.suggestion.suggested_baseline_sha, '--from-pr', '102', '--to-pr', '102');
  expect(r2).toMatchObject({ status: 'PASS', prs: ['PR102'], unmapped_commits: 1 });
});

test('a last confirmed target that left the branch gives a LAST_SCOPE suggestion without a range', async () => {
  await setup();
  const { id } = await acquiredPr101();
  await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner');
  const file = path.join(home, 'projects', 'demo', 'scope-history.jsonl');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(file, JSON.stringify({ ...rec, target_sha: 'ee'.repeat(20) }) + '\n');
  const { id: id2 } = await prepRun();
  const r = await acq(id2);
  expect(r.suggestion).toMatchObject({ new_prs: [], suggested_baseline_sha: null });
  expect(r.reasons[1]).toMatch(/^LAST_SCOPE: the last confirmed target eeeeeeee is not on origin\/main; a person chooses the range$/);
});

// ---------------------------------------------------------------- one PR before it is merged

test('T03r1/r2 --pull-request tests the merge preview against the current branch head', async () => {
  await setup();
  addPullRef(origin, 109, { 'src/p9.js': 'p9\n' });
  const { id, dir } = await prepRun();
  const r = await acq(id, '--pull-request', '109');
  const preview = git(['rev-parse', 'refs/pull/109/merge'], origin).out[0];
  const head = git(['rev-parse', 'refs/pull/109/head'], origin).out[0];
  expect(r).toMatchObject({
    status: 'PASS', target_sha: preview, baseline_sha: shas[2], prs: ['PR109'], pre_merge: true, files: 1, pr_commits: 1, warnings: [],
  });
  expect(r.selection).toMatchObject({ kind: 'pull-request' });
  expect(r.next).toContain('After PR109 is merged');
  const src = readJ(path.join(dir, 'scope', 'source.json'));
  expect(src.target_tree).toBe(git(['rev-parse', `${preview}^{tree}`], origin).out[0]);
  expect(src.selection.pre_merge).toMatchObject({ pr_head: head, merge_ref: 'refs/pull/109/merge', merge_preview: preview, branch_moved: false });
  expect(src.prs[0]).toMatchObject({ pr: 'PR109', merged_at: null, pre_merge: true });
});

test('T03r3 a PR without a merge preview is BLOCKED PR_REF_UNAVAILABLE', async () => {
  await setup();
  const { id } = await prepRun();
  const r = await acq(id, '--pull-request', '404');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^PR_REF_UNAVAILABLE:/);
});

test('T03r4 a PR into another branch is BLOCKED PR_TARGETS_OTHER_BRANCH', async () => {
  await setup();
  const w = path.join(work, 'other');
  git(['clone', '-q', origin, w]);
  git(['config', 'user.name', 'Fixture User'], w);
  git(['config', 'user.email', ['fixture', 'example.invalid'].join('@')], w);
  git(['checkout', '-q', '-b', 'develop'], w);
  fs.writeFileSync(path.join(w, 'dev.txt'), 'd\n');
  git(['add', '-A'], w);
  git(['commit', '-q', '-m', 'develop only'], w);
  const dev = git(['rev-parse', 'HEAD'], w).out[0]!;
  git(['checkout', '-q', '-b', 'feat', 'main'], w);
  fs.writeFileSync(path.join(w, 'f.txt'), 'f\n');
  git(['add', '-A'], w);
  git(['commit', '-q', '-m', 'feat'], w);
  const feat = git(['rev-parse', 'HEAD'], w).out[0]!;
  git(['checkout', '-q', '--detach', dev], w);
  expect(git(['merge', '-q', '--no-ff', '-m', 'Preview of PR 111', feat], w).code).toBe(0);
  const merge = git(['rev-parse', 'HEAD'], w).out[0]!;
  expect(git(['push', '-q', origin, `${feat}:refs/pull/111/head`, `${merge}:refs/pull/111/merge`], w).code).toBe(0);
  const { id } = await prepRun();
  const r = await acq(id, '--pull-request', '111');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^PR_TARGETS_OTHER_BRANCH:/);
});

test('T03r5 a preview built on an older branch head passes with TARGET_BRANCH_MOVED', async () => {
  await setup();
  addPullRef(origin, 110, { 'src/p10.js': 'p10\n' }, 0);
  const { id } = await prepRun();
  const r = await acq(id, '--pull-request', '110');
  expect(r).toMatchObject({ status: 'PASS', baseline_sha: shas[0] });
  expect(r.warnings).toHaveLength(1);
  expect(r.warnings[0]).toMatch(/^TARGET_BRANCH_MOVED: origin\/main moved after the host built refs\/pull\/110\/merge/);
});

test('T03r6 --pull-request is not combined with another range or baseline', async () => {
  await setup();
  addPullRef(origin, 109, { 'src/p9.js': 'p9\n' });
  const { id } = await prepRun();
  const r1 = await acq(id, '--pull-request', '109', '--from-pr', '101', '--to-pr', '101');
  const r2 = await acq(id, '--pull-request', '109', '--baseline-sha', c0);
  expect(r1).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(r2).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(r1.error).toContain('--pull-request');
});

test('T03r7 an unmerged PR is never packaged: PRE_MERGE_NOT_DELIVERABLE in mode package', async () => {
  await setup();
  addPullRef(origin, 109, { 'src/p9.js': 'p9\n' });
  const { id } = await prepRun('package');
  const r = await acq(id, '--pull-request', '109');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^PRE_MERGE_NOT_DELIVERABLE:/);
});

test('T03r8/r9 a pre-merge scope is confirmed like any other and never becomes a continuation point', async () => {
  await setup();
  addPullRef(origin, 109, { 'src/p9.js': 'p9\n' });
  const first = await acquiredPr101();
  await sy('confirm-scope', '--run-id', first.id, '--approved-by', 'owner');
  const { id } = await prepRun();
  expect((await acq(id, '--pull-request', '109')).status).toBe('PASS');
  expect((await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner')).status).toBe('DONE');
  const lines = fs.readFileSync(path.join(home, 'projects', 'demo', 'scope-history.jsonl'), 'utf8').split('\n').filter(Boolean);
  expect(lines).toHaveLength(2);
  const { id: id3 } = await prepRun();
  const r = await acq(id3);
  expect(r.status).toBe('NEED_USER');
  expect(r.suggestion.last_confirmed.target_sha).toBe(shas[0]);
});

test('a GitLab profile tests a merge request preview built locally, like the GitHub pre-merge case', async () => {
  await setup();
  const p = JSON.parse(fs.readFileSync(profileFile(), 'utf8'));
  fs.writeFileSync(profileFile(), JSON.stringify({ ...p, platform: { ...p.platform, kind: 'gitlab' } }, null, 2));
  addMergeRequestRef(origin, 3, { 'src/p9.js': 'p9\n' });
  const { id, dir } = await prepRun();
  const r = await acq(id, '--pull-request', '3');
  const head = git(['rev-parse', 'refs/merge-requests/3/head'], origin).out[0];
  expect(r).toMatchObject({ status: 'PASS', baseline_sha: shas[2], prs: ['PR3'], pre_merge: true, files: 1, pr_commits: 1, warnings: [] });
  expect(git(['rev-list', '--parents', '-n', '1', r.target_sha], path.join(dir, 'source')).out[0]).toBe(`${r.target_sha} ${shas[2]} ${head}`);
  expect((await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner')).status).toBe('DONE');
});

// ---------------------------------------------------------------- the two decided quirks

test('re-acquire fetches origin/<branch> again, so a PR merged after the first acquire is seen', async () => {
  await setup();
  const { id } = await prepRun();
  expect((await acq(id)).status).toBe('NEED_USER'); // clone made, nothing locked
  pushSquash(103, { 'src/d.js': 'd\n' });
  const r = await acq(id, '--from-pr', '103', '--to-pr', '103');
  expect(r).toMatchObject({ status: 'PASS', prs: ['PR103'] });
});

test('testing_scope follows the latest successful mapping on a re-acquire', async () => {
  await setup();
  const { id, dir } = await prepRun();
  expect((await acq(id, '--from-pr', '102', '--to-pr', '102', '--baseline-sha', shas[0]!)).status).toBe('PASS');
  expect(task(dir).testing_scope.prs).toEqual(['PR102']);
  expect((await acq(id, '--baseline-sha', c0)).status).toBe('PASS');
  expect(task(dir).testing_scope).toEqual({ prs: ['PR102', 'PR101'], unmapped_commits: 1, commit_range: `${c0}..${shas[2]}` });
  expect(task(dir).delivery_scope.prs).toEqual(['PR102', 'PR101']);
});

// ---------------------------------------------------------------- repo config gate (Review Focus 1)

test('PR #3 changes commands.test in shipyard.config.json: G1 NEED_USER PROJECT_CONFIG_CHANGED and no project command ran', async () => {
  const h = makeOrigin(work, [
    { pr: 1, style: 'merge', files: { 'shipyard.config.json': CONFIG_V1 } },
    { pr: 2, style: 'merge', files: { 'src/x.js': 'x\n' } },
    { pr: 3, style: 'merge', files: { 'shipyard.config.json': CONFIG_V2 } },
  ]);
  await setup(h, sha256Text(CONFIG_V1));
  const ok = await prepRun();
  expect((await acq(ok.id, '--from-pr', '2', '--to-pr', '2')).status).toBe('PASS');
  expect(task(ok.dir).repo_config_sha256).toBe(sha256Text(CONFIG_V1));

  const { id, dir } = await prepRun();
  const r = await acq(id, '--from-pr', '3', '--to-pr', '3');
  expect(r.status).toBe('NEED_USER');
  expect(r.reasons).toContain('PROJECT_CONFIG_CHANGED: shipyard.config.json differs from the approved profile; re-approve before any command runs');
  expect(gate(dir, 'G1').status).toBe('NEED_USER');
  expect(task(dir).repo_config_sha256).toBe(sha256Text(CONFIG_V2));
  expect(state(dir).status).toBe('WAITING_USER');
  expect(vi.mocked(exec.runCommand)).toHaveBeenCalledTimes(0);
  expect(vi.mocked(exec.runShell)).toHaveBeenCalledTimes(0);
  expect((await sy('confirm-scope', '--run-id', id, '--approved-by', 'owner')).status).toBe('BLOCKED');
});

test('P7 an absent config is valid, but absent versus present against the profile blocks in both directions', async () => {
  await setup(makeOrigin(work, [{ pr: 1, style: 'merge', files: { 'shipyard.config.json': CONFIG_V1 } }]), 'absent');
  const a = await prepRun();
  const r = await acq(a.id, '--from-pr', '1', '--to-pr', '1');
  expect(r.status).toBe('NEED_USER');
  expect(r.reasons[0]).toMatch(/^PROJECT_CONFIG_CHANGED:/);
});

test('an invalid committed shipyard.config.json is BLOCKED with its code, not an ERROR', async () => {
  await setup(makeOrigin(work, [{ pr: 1, style: 'merge', files: { 'shipyard.config.json': '{ nope' } }]));
  const { id, dir } = await prepRun();
  const r = await acq(id, '--from-pr', '1', '--to-pr', '1');
  expect(r.status).toBe('BLOCKED');
  expect(r.reasons[0]).toMatch(/^REPO_CONFIG_INVALID:/);
  expect(gate(dir, 'G1').status).toBe('BLOCKED');
});

test('delivery_files kinds come from the repo config change_kinds, default code', async () => {
  await setup(
    makeOrigin(work, [
      { pr: 1, style: 'merge', files: { 'shipyard.config.json': CONFIG_V1, 'package.json': '{}', 'src/a.js': 'a', 'tests/a.test.js': 't' } },
    ]),
    sha256Text(CONFIG_V1),
  );
  const { id, dir } = await prepRun();
  expect((await acq(id, '--from-pr', '1', '--to-pr', '1')).status).toBe('PASS');
  const kinds = Object.fromEntries(readJ(path.join(dir, 'scope', 'source.json')).delivery_files.map((f: { path: string; kind: string }) => [f.path, f.kind]));
  expect(kinds).toEqual({ 'package.json': 'dependency', 'shipyard.config.json': 'code', 'src/a.js': 'code', 'tests/a.test.js': 'test' });
});

// ---------------------------------------------------------------- knowledge sync (M2b)

const knowledgeOf = (dir: string) => readJ(path.join(dir, 'scope', 'knowledge.json'));

test('acquire records IN_SYNC when the confirmed knowledge matches the locked sha', async () => {
  await setup();
  expect((await sy('knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice')).status).toBe('DONE');
  writeBaseline(c0);
  const { id, dir } = await prepRun('prepare', ['--target-id', 'prod-a']);
  const r = await acq(id);
  expect(r.status).toBe('PASS');
  expect(r.knowledge).toEqual({ status: 'IN_SYNC', categories: [] });
  expect(knowledgeOf(dir)).toMatchObject({ status: 'IN_SYNC', target_sha: shas[2], unknown_reason: null });
});

test('a build file changed after the confirmation is DRIFT build with a warning; acquire still passes', async () => {
  await setup();
  await sy('knowledge-confirm', '--project-id', 'demo', '--approved-by', 'Alice');
  pushSquash(103, { 'package.json': '{"name":"x"}' });
  writeBaseline(c0);
  const { id, dir } = await prepRun('prepare', ['--target-id', 'prod-a']);
  const r = await acq(id);
  expect(r.status).toBe('PASS');
  expect(r.knowledge).toEqual({ status: 'DRIFT', categories: ['build'] });
  expect(r.warnings.join(' ')).toMatch(/^KNOWLEDGE_DRIFT: .*package\.json/);
  expect(knowledgeOf(dir).changes).toEqual([{ path: 'package.json', category: 'build', change: 'added' }]);
});

test('without a confirmed project file the run layer is UNKNOWN', async () => {
  await setup();
  writeBaseline(c0);
  const { id, dir } = await prepRun('prepare', ['--target-id', 'prod-a']);
  expect((await acq(id)).knowledge).toEqual({ status: 'UNKNOWN', categories: [] });
  expect(knowledgeOf(dir).unknown_reason).toBe('KNOWLEDGE_NOT_CONFIRMED');
  fs.rmSync(path.join(home, 'projects', 'demo', 'knowledge.json'));
  await acq(id);
  expect(knowledgeOf(dir).unknown_reason).toBe('KNOWLEDGE_MISSING');
});

test('knowledge file does not change the run fingerprint or scope confirmation', async () => {
  await setup();
  writeBaseline(c0);
  const { id, dir } = await prepRun('prepare', ['--target-id', 'prod-a']);
  await acq(id);
  expect((await sy('confirm-scope', '--run-id', id, '--approved-by', 'Alice')).status).toBe('DONE');
  const g1 = gate(dir, 'G1');
  const approval = readJ(path.join(dir, 'approvals', 'scope.json'));
  expect((await sy('knowledge-confirm', '--project-id', 'demo', '--run-id', id, '--approved-by', 'Alice')).status).toBe('DONE');
  expect(knowledgeOf(dir).status).toBe('IN_SYNC');
  const { loadRun } = await import('../../src/core/run.js');
  const { gateValid } = await import('../../src/core/gates.js');
  const { scopeConfirmed } = await import('../../src/commands/acquire.js');
  const run = loadRun(id);
  expect(gateValid(run, 'G1').valid).toBe(true);
  expect(scopeConfirmed(run)).toBe(true);
  expect(gate(dir, 'G1').fingerprint).toBe(g1.fingerprint);
  expect(approval.fingerprint).toBe(g1.fingerprint);
});
test('A2: acquire warns when the last deployment on the target was superseded, and still uses current.json', async () => {
  await setup();
  writeBaseline(c0);
  const hist = path.join(home, 'deployments', 'demo', 'prod-a', 'history.jsonl');
  fs.writeFileSync(hist, `${JSON.stringify({ event: 'verified', run_id: 'old-1' })}\n${JSON.stringify({ event: 'superseded', run_id: 'old-2' })}\n`);
  const { id } = await prepRun('prepare', ['--target-id', 'prod-a']);
  const r = await acq(id);
  expect(r.status).toBe('PASS');
  expect(r.baseline_sha).toBe(c0);
  expect((r.warnings as string[]).filter((w) => w.startsWith('BASELINE_AFTER_SUPERSEDED:'))).toHaveLength(1);
});

test('A2: no superseded warning when the last event is verified', async () => {
  await setup();
  writeBaseline(c0);
  const hist = path.join(home, 'deployments', 'demo', 'prod-a', 'history.jsonl');
  fs.writeFileSync(hist, `${JSON.stringify({ event: 'superseded', run_id: 'old-1' })}\n${JSON.stringify({ event: 'verified', run_id: 'old-2' })}\n`);
  const { id } = await prepRun('prepare', ['--target-id', 'prod-a']);
  const r = await acq(id);
  expect(r.status).toBe('PASS');
  expect(JSON.stringify(r.warnings)).not.toContain('BASELINE_AFTER_SUPERSEDED');
});
