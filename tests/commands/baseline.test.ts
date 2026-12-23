import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import * as tty from '../../src/core/tty.js';
import { discover, json, makeNodeRepo, tmp, validDraft, writeDraft } from '../helpers/project.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => false),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));
const promptMock = vi.mocked(tty.prompt);

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(async () => {
  home = tmp('shipyard-bl-home-');
  work = tmp('shipyard-bl-work-');
  process.env.SHIPYARD_HOME = home;
  vi.mocked(tty.isInteractive).mockReturnValue(true);
  promptMock.mockReset();
  const repo = makeNodeRepo(path.join(work, 'repo')).dir;
  await discover('demo', repo);
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(repo))]);
});
afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const SHA1 = 'a'.repeat(40);
const SHA2 = 'b'.repeat(40);
const current = () => path.join(home, 'deployments', 'demo', 'prod-a', 'current.json');

async function approveBaseline(sha: string, name = 'Alice Lee') {
  const req = json((await runMain(['request', 'baseline', '--project-id', 'demo', '--target-id', 'prod-a', '--sha', sha])).stdout);
  expect(req.status).toBe('NEED_USER');
  promptMock.mockResolvedValueOnce(req.fingerprint8).mockResolvedValueOnce(name);
  return json((await runMain(['approve', req.code])).stdout);
}

test('T03e approved baseline writes current.json and a history line', async () => {
  const r = await approveBaseline(SHA1);
  expect(r).toMatchObject({ status: 'DONE', decision: 'baseline', approved_by: 'Alice Lee' });
  const cur = JSON.parse(fs.readFileSync(current(), 'utf8'));
  expect(cur).toMatchObject({
    project_id: 'demo', target_id: 'prod-a', sha: SHA1, package_sha256: null, recorded_by: 'Alice Lee', source: 'manual-initial',
  });
  expect(cur.verified_at).toMatch(/^\d{4}-\d\d-\d\dT.*Z$/);
  expect(cur).not.toHaveProperty('recorded_at');
  const hist = fs.readFileSync(path.join(path.dirname(current()), 'history.jsonl'), 'utf8').trim().split('\n');
  expect(hist).toHaveLength(1);
  expect(JSON.parse(hist[0]!)).toMatchObject({ sha: SHA1 });
});

test('T03f a second baseline is BLOCKED BASELINE_EXISTS and changes nothing', async () => {
  await approveBaseline(SHA1);
  const before = fs.readFileSync(current(), 'utf8');
  const r = await approveBaseline(SHA2);
  expect(r).toMatchObject({ command: 'approve', status: 'BLOCKED', reasons: ['BASELINE_EXISTS'] });
  expect(fs.readFileSync(current(), 'utf8')).toBe(before);
});

test('baseline without a full lowercase 40-character sha is refused at request time and writes nothing', async () => {
  for (const sha of ['abc1234', 'A'.repeat(40)]) {
    const r = json((await runMain(['request', 'baseline', '--project-id', 'demo', '--target-id', 'prod-a', '--sha', sha])).stdout);
    expect(r).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
  }
  expect(fs.existsSync(current())).toBe(false);
  expect(fs.existsSync(path.join(home, 'requests'))).toBe(false);
});

test('baseline for an unregistered project fails PROFILE_NOT_FOUND at request time', async () => {
  const r = json((await runMain(['request', 'baseline', '--project-id', 'ghost', '--target-id', 'prod-a', '--sha', SHA1])).stdout);
  expect(r).toMatchObject({ status: 'ERROR', code: 'PROFILE_NOT_FOUND' });
  expect(fs.existsSync(path.join(home, 'requests'))).toBe(false);
});

test('the direct baseline command still refuses without a terminal', async () => {
  vi.mocked(tty.isInteractive).mockReturnValue(false);
  const r = json((await runMain(['baseline', '--project-id', 'demo', '--target-id', 'prod-a', '--sha', SHA1])).stdout);
  expect(r).toMatchObject({ status: 'BLOCKED', reasons: ['HUMAN_TTY_REQUIRED'] });
  expect(fs.existsSync(current())).toBe(false);
});
