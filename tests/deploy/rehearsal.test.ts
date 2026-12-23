import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { sha256File } from '../../src/core/hash.js';
import { loadRun } from '../../src/core/run.js';
import { writeJsonAtomic } from '../../src/core/store.js';
import { runbookDir, runbookState } from '../../src/deploy/runbook.js';
import { readManifest } from '../../src/package/verify.js';
import { verifiedRun } from '../helpers/delivery.js';
import { json, tmp } from '../helpers/project.js';

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
const stopRuns: string[] = [];
const sy = async (...args: string[]) => json((await runMain(args)).stdout);

beforeEach(() => {
  home = tmp('shipyard-reh-home-');
  work = tmp('shipyard-reh-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(async () => {
  await Promise.all(stopRuns.splice(0).map((id) => sy('stop-site', '--run-id', id)));
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });

const step = (id: string) => ({ id, action: `do ${id}`, run: 'echo ok', expected: 'ok', stop_if: 'error' });
const runbook = (rehearsal: string[]) => ({
  schema_version: '1.0',
  project_id: 'demo',
  target_id: 'prod',
  os: 'linux',
  status: 'CONFIRMED',
  backup_items: ['program'],
  migration_command: null,
  sections: { backup: [step('b1')], deploy: [step('d1')], verify: [step('v1')], rollback: [step('r1')] },
  rehearsal,
});
const rbFile = () => path.join(runbookDir('demo'), 'prod.json');
const rehFile = () => path.join(runbookDir('demo'), 'prod.rehearsal.json');
/** Writes the runbook; `confirm` also writes the confirm file with the current hash. */
function putRunbook(rehearsal: string[], confirm = true): void {
  fs.mkdirSync(runbookDir('demo'), { recursive: true });
  fs.writeFileSync(rbFile(), JSON.stringify(runbook(rehearsal), null, 2));
  if (confirm) writeJsonAtomic(path.join(runbookDir('demo'), 'prod.confirm.json'), { runbook_sha256: sha256File(rbFile()) });
}

/** A run with a verified package (G3 PASS, built, verified), ready for `stage-site`. */
async function ready(target: boolean): Promise<{ id: string; dir: string }> {
  const { id, dir } = await verifiedRun({ home, work, target: target ? 'prod' : null });
  stopRuns.push(id);
  return { id, dir };
}

const stage = async (id: string) => sy('stage-site', '--run-id', id, '--port', String(await freePort()));
const OK = 'node -e "process.exit(0)" {{site_url}} {{package_path}}';

test('a run without a deployment target skips the rehearsal and writes no record', async () => {
  const { id } = await ready(false);
  putRunbook([OK]);
  const r = await stage(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(r.rehearsal).toBe('SKIPPED');
  expect(fs.existsSync(rehFile())).toBe(false);
});

test('a target with an unconfirmed runbook skips the rehearsal', async () => {
  const { id } = await ready(true);
  putRunbook([OK], false);
  const r = await stage(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(r.rehearsal).toBe('SKIPPED');
  expect(fs.existsSync(rehFile())).toBe(false);
});

test('a confirmed runbook is rehearsed on the staged site and the record binds hash and package fingerprint', async () => {
  const { id, dir } = await ready(true);
  putRunbook([OK]);
  const sha = runbookState('demo', 'prod').sha256;
  const r = await stage(id);
  expect(r.status, JSON.stringify(r)).toBe('PASS');
  expect(r.rehearsal).toBe('PASS');
  const rec = JSON.parse(fs.readFileSync(rehFile(), 'utf8'));
  expect(rec.runbook_sha256).toBe(sha);
  expect(rec.package_fingerprint).toBe(readManifest(loadRun(id))?.fingerprint);
  expect(rec.run_id).toBe(id);
  expect(typeof rec.at).toBe('string');
  expect(runbookState('demo', 'prod').rehearsed).toBe(true);
  expect(fs.existsSync(path.join(dir, 'artifacts', 'rehearsal-1.log'))).toBe(true);
});

test('a rehearsal line that exits 1 is BLOCKED RUNBOOK_REHEARSAL_FAILED, leaves no record and stops the site', async () => {
  const { id, dir } = await ready(true);
  putRunbook([OK, 'node -e "process.exit(1)"']);
  const port = await freePort();
  const out = await runMain(['stage-site', '--run-id', id, '--port', String(port)]);
  const r = json(out.stdout);
  expect(out.code).toBe(3);
  expect(r.status).toBe('BLOCKED');
  expect((r.reasons as string[]).join('\n')).toContain('RUNBOOK_REHEARSAL_FAILED');
  expect(fs.existsSync(rehFile())).toBe(false);
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site.json'))).toBe(false);
  await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
});

test('editing the runbook after the rehearsal and confirming again makes it not rehearsed', async () => {
  const { id } = await ready(true);
  putRunbook([OK]);
  expect((await stage(id)).rehearsal).toBe('PASS');
  expect(runbookState('demo', 'prod').rehearsed).toBe(true);
  putRunbook([OK, 'node -e "process.exit(0)"']);
  const s = runbookState('demo', 'prod');
  expect(s.confirmed).toBe(true);
  expect(s.rehearsed).toBe(false);
});

test('{{package_path}} is the staged copy (artifacts/site), not the package tree', async () => {
  const { id, dir } = await ready(true);
  putRunbook([
    `node -e "require('fs').writeFileSync('marker.txt','x')"`,
    `node -e "process.exit(require('fs').existsSync(process.argv[1]+'/marker.txt')?0:1)" {{package_path}}`,
  ]);
  const r = await stage(id);
  expect(r.rehearsal, JSON.stringify(r)).toBe('PASS');
  expect(fs.existsSync(path.join(dir, 'artifacts', 'site', 'marker.txt'))).toBe(true);
  expect(fs.existsSync(path.join(dir, 'artifacts', 'package-tree', 'marker.txt'))).toBe(false);
});

test('a failing rehearsal after an earlier pass on the same runbook leaves no record', async () => {
  const { id } = await ready(true);
  putRunbook([OK]);
  expect((await stage(id)).rehearsal).toBe('PASS');
  expect(runbookState('demo', 'prod').rehearsed).toBe(true);
  await sy('stop-site', '--run-id', id);
  // same runbook hash: the old record stays valid until the next rehearsal runs, then the failing line must remove it
  const rec = fs.readFileSync(rehFile(), 'utf8');
  putRunbook(['node -e "process.exit(1)"']);
  fs.writeFileSync(rehFile(), rec.replace(/"runbook_sha256": ?"[0-9a-f]+"/, `"runbook_sha256": "${runbookState('demo', 'prod').sha256}"`));
  expect(runbookState('demo', 'prod').rehearsed).toBe(true);
  const out = await runMain(['stage-site', '--run-id', id, '--port', String(await freePort())]);
  expect(out.code).toBe(3);
  expect(fs.existsSync(rehFile())).toBe(false);
  expect(runbookState('demo', 'prod').rehearsed).toBe(false);
});

test('a confirmed runbook with no rehearsal lines is SKIPPED with RUNBOOK_REHEARSAL_EMPTY and no record', async () => {
  const { id } = await ready(true);
  putRunbook([]);
  const r = await stage(id);
  expect(r.rehearsal).toBe('SKIPPED');
  expect((r.warnings as string[]).join('\n')).toContain('RUNBOOK_REHEARSAL_EMPTY');
  expect(fs.existsSync(rehFile())).toBe(false);
});
