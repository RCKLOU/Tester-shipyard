import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { sha256File } from '../../src/core/hash.js';
import { bindingFingerprint, DECISIONS, executeDecision, printable, registerExecutor } from '../../src/core/human.js';
import { enterLock, lockPath } from '../../src/core/locks.js';
import * as tty from '../../src/core/tty.js';
import { writeJsonAtomic } from '../../src/core/store.js';
import { profilePath } from '../../src/project/profile.js';
import { runCli } from '../helpers/cli.js';
import { validDraft } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => false),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));

const isInteractive = vi.mocked(tty.isInteractive);
const promptMock = vi.mocked(tty.prompt);

let home: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-human-'));
  process.env.SHIPYARD_HOME = home;
  isInteractive.mockReturnValue(false);
  promptMock.mockReset();
  vi.mocked(tty.say).mockClear();
  // baseline requests are checked against a registered project
  const repo = path.join(home, 'repo-placeholder');
  writeJsonAtomic(profilePath('demo'), validDraft(repo));
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
});

const json = (s: string) => JSON.parse(s);

const SHA = 'a'.repeat(40);

async function makeRequest(decision = 'baseline', extra: string[] = ['--project-id', 'demo', '--target-id', 't1', '--sha', SHA]) {
  const r = await runMain(['request', decision, ...extra]);
  return { r, out: json(r.stdout) };
}

test('DECISIONS matches spec 5.1a exactly', () => {
  const general = [
    'confirm-scope', 'confirm-analysis', 'confirm-test-plan', 'knowledge-confirm', 'confirm-visible',
    'record-approval:test-env-update', 'record-approval:standalone-override', 'record-review',
  ];
  const formal = [
    'approve-profile', 'runbook-confirm', 'baseline', 'record-approval:deploy', 'record-approval:sql-timing', 'record-approval:sql-order', 'record-approval:unrehearsed',
    'record-backup', 'report-deploy', 'report-verify', 'report-recovery', 'confirm-prod-verify', 'finalize', 'lock-break',
  ];
  expect(Object.keys(DECISIONS).sort()).toEqual([...general, ...formal].sort());
  for (const g of general) expect(DECISIONS[g]).toEqual({ tier: 'general' });
  for (const f of formal) expect(DECISIONS[f]).toEqual({ tier: 'formal' });
});

test('request writes a bound request file and returns NEED_USER', async () => {
  const { r, out } = await makeRequest();
  expect(r.code).toBe(2);
  expect(out.status).toBe('NEED_USER');
  expect(out.code).toMatch(/^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{8}$/);
  expect(out.fingerprint8).toMatch(/^[0-9a-f]{8}$/);
  expect(out.needs).toEqual([`Run in your own terminal: shipyard-oss approve ${out.code}`]);
  const file = JSON.parse(fs.readFileSync(path.join(home, 'requests', `${out.code}.json`), 'utf8'));
  expect(file.decision).toBe('baseline');
  expect(file.binding_fingerprint.slice(0, 8)).toBe(out.fingerprint8);
  expect(Date.parse(file.expires_at) - Date.parse(file.created_at)).toBe(24 * 3600 * 1000);
});

test('request rejects missing, unknown and general decisions', async () => {
  const none = json((await runMain(['request'])).stdout);
  expect(none).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  const unknown = json((await runMain(['request', 'no-such'])).stdout);
  expect(unknown).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  const general = json((await runMain(['request', 'confirm-scope'])).stdout);
  expect(general).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(general.error).toContain('NOT_FORMAL_DECISION');
});

test('approve refuses without a TTY (real piped subprocess)', async () => {
  const r = await runCli(['approve', 'ABCDEFGH'], { env: { SHIPYARD_HOME: home } });
  expect(r.code).toBe(3);
  expect(json(r.stdout)).toMatchObject({ status: 'BLOCKED', reasons: ['HUMAN_TTY_REQUIRED'] });
});

test('SHIPYARD_ALLOW_NON_TTY and similar env cannot bypass the TTY check', async () => {
  const r = await runCli(['approve', 'ABCDEFGH'], {
    env: { SHIPYARD_HOME: home, SHIPYARD_ALLOW_NON_TTY: '1', CI: '1', FORCE_TTY: '1' },
  });
  expect(r.code).toBe(3);
  expect(json(r.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
});

test('approve refuses non-TTY for a real request and keeps the request file', async () => {
  const { out } = await makeRequest();
  const r = await runCli(['approve', out.code], { env: { SHIPYARD_HOME: home } });
  expect(json(r.stdout).reasons).toEqual(['HUMAN_TTY_REQUIRED']);
  expect(fs.existsSync(path.join(home, 'requests', `${out.code}.json`))).toBe(true);
});

test.each(['baseline', 'approve-profile', 'lock-break', 'finalize', 'report-deploy', 'runbook-confirm'])(
  'formal command %s invoked directly is BLOCKED HUMAN_TTY_REQUIRED',
  async (name) => {
    const r = await runCli([name, '--run-id', 'r1', '--unknown-flag', 'x'], { env: { SHIPYARD_HOME: home } });
    expect(r.code).toBe(3);
    const o = json(r.stdout);
    expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['HUMAN_TTY_REQUIRED'] });
    expect(o.needs[0]).toContain(`shipyard-oss request ${name}`);
  },
);

test('formal command invoked directly is blocked even when a TTY is present', async () => {
  isInteractive.mockReturnValue(true);
  const o = json((await runMain(['baseline', '--target-id', 't1'])).stdout);
  expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['HUMAN_TTY_REQUIRED'] });
});

test('interactive approve with correct fingerprint executes and deletes the request', async () => {
  const exec = vi.fn(async () => ({ done: true }));
  registerExecutor('baseline', exec);
  const { out } = await makeRequest();
  isInteractive.mockReturnValue(true);
  promptMock.mockResolvedValueOnce(out.fingerprint8).mockResolvedValueOnce('Alice Lee');
  const r = await runMain(['approve', out.code]);
  expect(r.code).toBe(0);
  expect(json(r.stdout)).toMatchObject({ status: 'DONE', decision: 'baseline', approved_by: 'Alice Lee' });
  expect(exec).toHaveBeenCalledWith('baseline', expect.objectContaining({ 'target-id': 't1' }), 'Alice Lee', expect.stringMatching(/^[0-9a-f]{64}$/));
  expect(fs.existsSync(path.join(home, 'requests', `${out.code}.json`))).toBe(false);
});

test('wrong fingerprint gives CONFIRMATION_MISMATCH and does not execute', async () => {
  const exec = vi.fn(async () => ({}));
  registerExecutor('baseline', exec);
  const { out } = await makeRequest();
  isInteractive.mockReturnValue(true);
  promptMock.mockResolvedValueOnce('00000000').mockResolvedValueOnce('Alice');
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['CONFIRMATION_MISMATCH'] });
  expect(exec).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(home, 'requests', `${out.code}.json`))).toBe(true);
});

test('empty or unsafe approver name is rejected', async () => {
  const exec = vi.fn(async () => ({}));
  registerExecutor('baseline', exec);
  const { out } = await makeRequest();
  isInteractive.mockReturnValue(true);
  promptMock.mockResolvedValueOnce(out.fingerprint8).mockResolvedValueOnce('   ');
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(exec).not.toHaveBeenCalled();
});

test('expired request gives REQUEST_EXPIRED', async () => {
  const { out } = await makeRequest();
  const p = path.join(home, 'requests', `${out.code}.json`);
  const f = JSON.parse(fs.readFileSync(p, 'utf8'));
  f.expires_at = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(p, JSON.stringify(f));
  isInteractive.mockReturnValue(true);
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_EXPIRED'] });
  expect(promptMock).not.toHaveBeenCalled();
});

test('changed binding gives REQUEST_STALE (lock-break after the lock changed)', async () => {
  enterLock('site-a', 'r1');
  const { out } = await makeRequest('lock-break', ['--resource', 'site-a']);
  expect(out.status).toBe('NEED_USER');
  fs.rmSync(lockPath('site-a'));
  enterLock('site-a', 'r2');
  isInteractive.mockReturnValue(true);
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(promptMock).not.toHaveBeenCalled();
});

test('unknown code gives REQUEST_NOT_FOUND; traversal-shaped code is rejected before any path is built', async () => {
  isInteractive.mockReturnValue(true);
  const nf = json((await runMain(['approve', 'ABCDEFGH'])).stdout);
  expect(nf).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_NOT_FOUND'] });
  for (const bad of ['../../etc/x', 'abc', 'ABCDEFG0', 'ABCDEFGHJ']) {
    const o = json((await runMain(['approve', bad])).stdout);
    expect(o).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  }
});

test('decision without an executor is BLOCKED NOT_IN_M1 at approve time', async () => {
  DECISIONS['test-no-executor'] = { tier: 'formal' };
  try {
    const { out } = await makeRequest('test-no-executor', ['--run-id', 'r1']);
    isInteractive.mockReturnValue(true);
    const o = json((await runMain(['approve', out.code])).stdout);
    expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['NOT_IN_M1'] });
  } finally {
    delete DECISIONS['test-no-executor'];
  }
});

test('lock-break executor removes the lock after approval', async () => {
  enterLock('site-a', 'r1');
  const { out } = await makeRequest('lock-break', ['--resource', 'site-a']);
  isInteractive.mockReturnValue(true);
  promptMock.mockResolvedValueOnce(out.fingerprint8).mockResolvedValueOnce('Bob');
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o.status).toBe('DONE');
  expect(fs.existsSync(lockPath('site-a'))).toBe(false);
});

test('executeDecision itself refuses without a TTY', async () => {
  registerExecutor('baseline', async () => ({}));
  await expect(executeDecision('baseline', { _: [] }, 'x', 'fp')).rejects.toMatchObject({ code: 'HUMAN_TTY_REQUIRED' });
});

test('bindingFingerprint is deterministic per decision inputs', () => {
  const a = bindingFingerprint('baseline', { _: [], 'target-id': 't1', sha: 'abc1234' });
  expect(a).toBe(bindingFingerprint('baseline', { _: [], 'target-id': 't1', sha: 'abc1234' }));
  expect(a).not.toBe(bindingFingerprint('baseline', { _: [], 'target-id': 't1', sha: 'abc1235' }));
  enterLock('r', 'x');
  expect(bindingFingerprint('lock-break', { _: [], resource: 'r' })).toMatch(/^[0-9a-f]{64}$/);
  expect(sha256File(lockPath('r'))).not.toBe('');
});

test('lock changed while the person is typing: REQUEST_STALE and the new lock survives', async () => {
  enterLock('site-a', 'r1');
  const { out } = await makeRequest('lock-break', ['--resource', 'site-a']);
  isInteractive.mockReturnValue(true);
  promptMock.mockResolvedValueOnce(out.fingerprint8).mockImplementationOnce(async () => {
    fs.rmSync(lockPath('site-a'));
    enterLock('site-a', 'r2');
    return 'Bob';
  });
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(fs.existsSync(lockPath('site-a'))).toBe(true);
});

test('executeDecision refuses when the binding no longer matches', async () => {
  isInteractive.mockReturnValue(true);
  enterLock('site-b', 'r1');
  await expect(executeDecision('lock-break', { _: [], resource: 'site-b' }, 'x', 'deadbeef')).rejects.toMatchObject({
    code: 'REQUEST_STALE',
  });
  expect(fs.existsSync(lockPath('site-b'))).toBe(true);
});

test('request rejects control characters in --note', async () => {
  for (const bad of ['a\x1b[2Kb', 'a\rb', 'a\nb', 'a\x85b']) {
    const o = json((await runMain(['request', 'baseline', '--project-id', 'demo', '--target-id', 't1', '--sha', SHA, '--note', bad])).stdout);
    expect(o).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  }
});

test('an edited request file with control characters is rejected before anything is printed', async () => {
  registerExecutor('baseline', async () => ({}));
  const { out } = await makeRequest();
  const p = path.join(home, 'requests', `${out.code}.json`);
  const f = JSON.parse(fs.readFileSync(p, 'utf8'));
  f.args.note = 'x\x1b[2K\rFingerprint: 00000000';
  fs.writeFileSync(p, JSON.stringify(f));
  isInteractive.mockReturnValue(true);
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(promptMock).not.toHaveBeenCalled();
  expect(vi.mocked(tty.say)).not.toHaveBeenCalled();
});

test('printable strips control characters from displayed values', () => {
  expect(printable('a\x1b[2K\rb\x85c')).toBe('a?[2K?b?c');
});

test('bad run-id in an edited request file is rejected before any prompt or execution', async () => {
  const exec = vi.fn(async () => ({}));
  registerExecutor('baseline', exec);
  const { out } = await makeRequest();
  const p = path.join(home, 'requests', `${out.code}.json`);
  const f = JSON.parse(fs.readFileSync(p, 'utf8'));
  f.args['run-id'] = '../evil';
  fs.writeFileSync(p, JSON.stringify(f));
  isInteractive.mockReturnValue(true);
  const o = json((await runMain(['approve', out.code])).stdout);
  expect(o).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  expect(promptMock).not.toHaveBeenCalled();
  expect(exec).not.toHaveBeenCalled();
  expect(fs.existsSync(p)).toBe(true);
});

test('baseline request is validated before any prompt: short or uppercase sha, missing or unknown project', async () => {
  for (const sha of ['abc1234', 'A'.repeat(40)]) {
    const o = json((await runMain(['request', 'baseline', '--project-id', 'demo', '--target-id', 't1', '--sha', sha])).stdout);
    expect(o).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  }
  const noProject = json((await runMain(['request', 'baseline', '--target-id', 't1', '--sha', SHA])).stdout);
  expect(noProject).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  const ghost = json((await runMain(['request', 'baseline', '--project-id', 'ghost', '--target-id', 't1', '--sha', SHA])).stdout);
  expect(ghost).toMatchObject({ status: 'ERROR', code: 'PROFILE_NOT_FOUND' });
  expect(fs.existsSync(path.join(home, 'requests'))).toBe(false);
});

test('approve with --run-id appends decision-approved to the run under runs/<project>/<run>', async () => {
  registerExecutor('baseline', async () => ({}));
  const runDir = path.join(home, 'runs', 'demo', 'run-1');
  writeJsonAtomic(path.join(runDir, 'state.json'), {
    run_id: 'run-1', project_id: 'demo', status: 'RUNNING', current_phase: '01_acquire', updated_at: '2026-01-01T00:00:00Z',
  });
  const { out } = await makeRequest('baseline', ['--project-id', 'demo', '--target-id', 't1', '--sha', SHA, '--run-id', 'run-1']);
  isInteractive.mockReturnValue(true);
  promptMock.mockResolvedValueOnce(out.fingerprint8).mockResolvedValueOnce('Alice');
  expect(json((await runMain(['approve', out.code])).stdout).status).toBe('DONE');
  const events = fs.readFileSync(path.join(runDir, 'events.jsonl'), 'utf8');
  expect(events).toContain('"type":"decision-approved"');
  expect(fs.existsSync(path.join(home, 'runs', 'run-1'))).toBe(false);
});

test('terminal prompt texts exist in en and zh-TW', async () => {
  const { PROMPT_FINGERPRINT, PROMPT_NAME } = await import('../../src/commands/human.js');
  const { t } = await import('../../src/i18n/index.js');
  expect(t(PROMPT_FINGERPRINT, undefined, 'en')).toBe('Type the first 8 characters of the fingerprint: ');
  expect(t(PROMPT_NAME, undefined, 'en')).toBe('Your name: ');
  expect(t(PROMPT_FINGERPRINT, undefined, 'zh-TW')).toMatch(/[一-鿿]/);
  expect(t(PROMPT_NAME, undefined, 'zh-TW')).toMatch(/[一-鿿]/);
});
