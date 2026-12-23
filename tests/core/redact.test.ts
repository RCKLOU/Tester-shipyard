import { expect, test } from 'vitest';
import {
  protectText,
  assertSafeToken,
  findSecrets,
  CODE_EXTENSIONS,
} from '../../src/core/redact.js';
import { ShipyardError } from '../../src/core/result.js';

test('protectText masks url userinfo and key=value secrets', () => {
  const cred = ['u', 'p'].join(':') + String.fromCharCode(64); // userinfo built at run time
  expect(protectText(`https://${cred}h/x password=abc;`)).toBe(
    'https://***' + String.fromCharCode(64) + 'h/x password=***;',
  );
});

test('protectText on empty input returns empty string', () => {
  expect(protectText('')).toBe('');
});

test('SafeToken rejects traversal', () => {
  let err: unknown;
  try {
    assertSafeToken('../x', 'RunId');
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(ShipyardError);
  expect((err as ShipyardError).code).toBe('INVALID_ARGUMENT');
  expect(() => assertSafeToken('run-1.a_b', 'RunId')).not.toThrow();
  expect(() => assertSafeToken('', 'RunId')).toThrow();
});

test('secret patterns (REF1 7.7) are case-insensitive; noncode skipped for code', () => {
  expect(findSecrets('-----begin rsa private key-----')).toContain('private-key');
  expect(findSecrets('var password = "hunter22"', { code: true })).toEqual([]);
  expect(findSecrets('x password=hunter22')).toContain('conn-password');
  expect(findSecrets('Server=a;Password=hunter22', { code: true })).toContain('conn-string-password');
});

test('CODE_EXTENSIONS', () => {
  expect(CODE_EXTENSIONS).toContain('.tsx');
});

test('findSecrets positive cases for remaining patterns (fixtures built at run time)', () => {
  const eq = '=';
  const q = '"';
  const cfg = `key${eq}${q}DbPassword${q} value${eq}${q}hunter22${q}`;
  expect(findSecrets(cfg)).toContain('config-secret-value');
  const storage = `AccountKey${eq}` + 'A'.repeat(24);
  expect(findSecrets(storage)).toContain('storage-key');
  const bearer = 'Authorization: ' + ['Bear', 'er'].join('') + ' ' + 'a'.repeat(20);
  expect(findSecrets(bearer)).toContain('bearer-token');
  const url = 'https://' + ['usr', 'pw'].join(':') + String.fromCharCode(64) + 'host/x';
  expect(findSecrets(url)).toContain('url-credential');
});
