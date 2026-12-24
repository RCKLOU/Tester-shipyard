import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { loadRun } from '../../src/core/run.js';
import { reserveTarget } from '../../src/deploy/reservation.js';
import { sy } from '../helpers/after-deploy.js';
import { runAtG4 } from '../helpers/delivery.js';
import { tmp } from '../helpers/project.js';

// Only releaseTarget fails; the rest of the module is real.
vi.mock('../../src/deploy/reservation.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/deploy/reservation.js')>();
  return {
    ...real,
    releaseTarget: vi.fn(() => {
      throw Object.assign(new Error('EPERM: operation not permitted, unlink reservation.json'), { code: 'EPERM' });
    }),
  };
});

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-cr-home-');
  work = tmp('shipyard-cr-work-');
  process.env.SHIPYARD_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test('A4: cancel reaches CANCELLED when the target reservation cannot be released', async () => {
  const s = await runAtG4({ home, work });
  reserveTarget('demo', 'prod', s.id, 'f'.repeat(64));
  const r = await sy('cancel', '--run-id', s.id);
  expect(r, JSON.stringify(r)).toMatchObject({ command: 'cancel', status: 'DONE' });
  expect(r.released).not.toContain('target-reservation');
  expect(loadRun(s.id).state.status).toBe('CANCELLED');
  expect((r.warnings as string[])[0]).toMatch(/^TARGET_RELEASE_FAILED:/);
  const events = fs.readFileSync(path.join(s.dir, 'events.jsonl'), 'utf8');
  expect(events).toContain('target-release-failed');
  expect(events).toContain('EPERM');
});
