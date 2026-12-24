import { expect, test } from 'vitest';
import { register } from '../src/commands/index.js';
import { runCli } from './helpers/cli.js';
import { runMain } from '../src/cli.js';

const expected = { command: 'version', status: 'OK', version: 'shipyard-oss/0.1.0' };

test('version prints one JSON object and exits 0', async () => {
  const r = await runCli(['version']);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual(expected);
});

test('runMain version returns the same JSON in-process', async () => {
  const r = await runMain(['version']);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual(expected);
});

test('plain Error from a command becomes INTERNAL with masked text', async () => {
  register({
    name: 'boom-test',
    tier: 'readonly',
    run: async () => {
      throw new Error('failed with password=xyz inside');
    },
  });
  const r = await runMain(['boom-test']);
  expect(r.code).toBe(1);
  const out = JSON.parse(r.stdout);
  expect(out).toMatchObject({ status: 'ERROR', code: 'INTERNAL' });
  expect(out.error).toContain('password=***');
  expect(out.error).not.toContain('xyz');
});

test('register throws on duplicate name', () => {
  const def = {
    name: 'dup-test',
    tier: 'readonly' as const,
    run: async () => ({ command: 'dup-test', status: 'OK' as const }),
  };
  register(def);
  expect(() => register(def)).toThrow(/dup-test/);
});

test('I1 every string of a command result is protected before it is printed', async () => {
  register({
    name: 'leak-test',
    tier: 'readonly',
    run: async () => ({ command: 'leak-test', status: 'OK' as const, nested: { list: ['value password=xyz here'] } }),
  });
  const r = await runMain(['leak-test']);
  const out = JSON.parse(r.stdout);
  expect(out.nested.list[0]).toBe('value password=*** here');
  expect(r.stdout).not.toContain('xyz');
});
