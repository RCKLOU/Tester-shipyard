import { expect, test } from 'vitest';
import { runCli } from '../helpers/cli.js';
import { runMain } from '../../src/cli.js';
import { exitCodeFor, ShipyardError, ENGINE_VERSION, type Status } from '../../src/core/result.js';

test('exit codes cover all 7 statuses', () => {
  const all: Status[] = ['PASS', 'OK', 'DONE', 'NEED_USER', 'BLOCKED', 'FAIL', 'ERROR'];
  expect(all.map(exitCodeFor)).toEqual([0, 0, 0, 2, 3, 3, 1]);
});

test('unknown command is ERROR exit 1 with code', async () => {
  const r = await runCli(['nope']);
  expect(r.code).toBe(1);
  expect(JSON.parse(r.stdout)).toMatchObject({ status: 'ERROR', code: 'UNKNOWN_COMMAND' });
});

test('unknown option is ERROR INVALID_ARGUMENT', async () => {
  const r = await runMain(['version', '--bogus']);
  expect(r.code).toBe(1);
  expect(JSON.parse(r.stdout)).toMatchObject({ status: 'ERROR', code: 'INVALID_ARGUMENT' });
});

test('version uses ENGINE_VERSION', async () => {
  const r = await runMain(['version']);
  expect(JSON.parse(r.stdout).version).toBe(ENGINE_VERSION);
});

test('ShipyardError carries code', () => {
  expect(new ShipyardError('X', 'm').code).toBe('X');
});
