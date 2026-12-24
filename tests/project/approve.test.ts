import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runMain } from '../../src/cli.js';
import { git } from '../../src/core/git.js';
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
let repo: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-ap-home-');
  work = tmp('shipyard-ap-work-');
  process.env.SHIPYARD_HOME = home;
  vi.mocked(tty.isInteractive).mockReturnValue(true);
  promptMock.mockReset();
  repo = makeNodeRepo(path.join(work, 'repo')).dir;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
});

const profileFile = () => path.join(home, 'projects', 'demo', 'project-profile.json');
const readProfile = () => JSON.parse(fs.readFileSync(profileFile(), 'utf8'));

async function setup(repoDir = repo) {
  await discover('demo', repoDir);
  await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(repoDir))]);
}
const requestIt = async (extra: string[] = []) =>
  json((await runMain(['request', 'approve-profile', '--project-id', 'demo', ...extra])).stdout);
const answer = (fp8: string, name = 'Alice Lee') =>
  promptMock.mockResolvedValueOnce(fp8).mockResolvedValueOnce(name);

test('request approve-profile without a profile fails PROFILE_NOT_FOUND', async () => {
  expect(await requestIt()).toMatchObject({ status: 'ERROR', code: 'PROFILE_NOT_FOUND' });
});

test('T01h request then approve (mocked tty) sets APPROVED with the repo config sha', async () => {
  await setup();
  const req = await requestIt();
  expect(req.status).toBe('NEED_USER');
  answer(req.fingerprint8);
  const r = await runMain(['approve', req.code]);
  expect(json(r.stdout)).toMatchObject({ status: 'DONE', decision: 'approve-profile', approved_by: 'Alice Lee' });
  expect(readProfile()).toMatchObject({ status: 'APPROVED', approved_by: 'Alice Lee', repo_config_sha256: 'absent' });
  expect(readProfile().approved_at).toMatch(/^\d{4}-\d\d-\d\dT/);
  const ready = json((await runMain(['readiness', '--project-id', 'demo', '--mode', 'test'])).stdout);
  expect(ready.status).toBe('PASS');
});

test('approval records the sha of shipyard.config.json at the discovery HEAD', async () => {
  const withCfg = makeNodeRepo(path.join(work, 'cfg'), {
    'shipyard.config.json': JSON.stringify({ preset: 'node', commands: { test: 'npm test' } }),
  });
  await setup(withCfg.dir);
  const req = await requestIt();
  answer(req.fingerprint8);
  await runMain(['approve', req.code]);
  expect(readProfile().repo_config_sha256).toMatch(/^[0-9a-f]{64}$/);
});

test('editing the profile after the request makes approve BLOCKED REQUEST_STALE', async () => {
  await setup();
  const req = await requestIt();
  const p = readProfile();
  p.platform.branch = 'other';
  fs.writeFileSync(profileFile(), JSON.stringify(p));
  const o = json((await runMain(['approve', req.code])).stdout);
  expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_STALE'] });
  expect(readProfile().status).toBe('DRAFT');
});

const cfgFile = () => path.join(home, 'projects', 'demo', 'discovery-src', 'shipyard.config.json');
const cfgText = JSON.stringify({ preset: 'node', commands: { test: 'npm test' } });

test('a committed repo config differs from an absent one in the fingerprint', async () => {
  await setup();
  const a = await requestIt();
  const src = path.join(home, 'projects', 'demo', 'discovery-src');
  fs.writeFileSync(cfgFile(), cfgText);
  git(['add', 'shipyard.config.json'], src);
  expect(git(['-c', 'user.name=Fixture User', '-c', ['user.email=fixture', 'example.invalid'].join('@'), 'commit', '-q', '-m', 'cfg'], src).code).toBe(0);
  const b = await requestIt();
  expect(b.fingerprint8).not.toBe(a.fingerprint8);
});

test('an uncommitted shipyard.config.json in the clone does not change the fingerprint or the recorded sha', async () => {
  await setup();
  const a = await requestIt();
  fs.writeFileSync(cfgFile(), cfgText);
  const b = await requestIt();
  expect(b.fingerprint8).toBe(a.fingerprint8);
  answer(b.fingerprint8);
  await runMain(['approve', b.code]);
  expect(readProfile().repo_config_sha256).toBe('absent');
});

test('request approve-profile on an already APPROVED profile fails PROFILE_NOT_DRAFT', async () => {
  await setup();
  const req = await requestIt();
  answer(req.fingerprint8);
  await runMain(['approve', req.code]);
  expect(await requestIt()).toMatchObject({ status: 'ERROR', code: 'PROFILE_NOT_DRAFT' });
});

test('a rename error other than ENOENT is not reported as already used', async () => {
  await setup();
  const req = await requestIt();
  const file = path.join(home, 'requests', `${req.code}.json`);
  answer(req.fingerprint8);
  const orig = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(from) === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    return orig(from, to);
  });
  const o = json((await runMain(['approve', req.code])).stdout);
  expect(o.status).toBe('ERROR');
  expect(JSON.stringify(o)).not.toContain('REQUEST_ALREADY_USED');
  expect(readProfile().status).toBe('DRAFT');
});

test('a request already claimed by another approver is BLOCKED REQUEST_ALREADY_USED', async () => {
  await setup();
  const req = await requestIt();
  const file = path.join(home, 'requests', `${req.code}.json`);
  answer(req.fingerprint8);
  const orig = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(from) === file) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return orig(from, to);
  });
  const o = json((await runMain(['approve', req.code])).stdout);
  expect(o).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_ALREADY_USED'] });
  expect(readProfile().status).toBe('DRAFT');
});

test('after success the request is .used and cannot be replayed', async () => {
  await setup();
  const req = await requestIt();
  answer(req.fingerprint8);
  await runMain(['approve', req.code]);
  expect(fs.existsSync(path.join(home, 'requests', `${req.code}.json`))).toBe(false);
  expect(fs.existsSync(path.join(home, 'requests', `${req.code}.used`))).toBe(true);
  const again = json((await runMain(['approve', req.code])).stdout);
  expect(again).toMatchObject({ status: 'BLOCKED', reasons: ['REQUEST_NOT_FOUND'] });
});

test('a note containing a secret passes request then approve (protectText is idempotent)', async () => {
  await setup();
  const secretNote = ['pass', 'word'].join('') + '=' + 'hunter22x';
  const req = await requestIt(['--note', secretNote]);
  expect(req.status).toBe('NEED_USER');
  const stored = fs.readFileSync(path.join(home, 'requests', `${req.code}.json`), 'utf8');
  expect(stored).not.toContain('hunter22x');
  answer(req.fingerprint8);
  expect(json((await runMain(['approve', req.code])).stdout).status).toBe('DONE');
});
