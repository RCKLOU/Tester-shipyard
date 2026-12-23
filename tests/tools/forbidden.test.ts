import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from 'vitest';
import { loadForbidden } from '../../tools/forbidden.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'forbidden-'));

test('a missing list gives null', () => {
  expect(loadForbidden(path.join(tmp(), 'none.txt'))).toBeNull();
});

test('one pattern per line, comments and blank lines ignored, case-insensitive', () => {
  const f = path.join(tmp(), 'list.txt');
  fs.writeFileSync(f, '# c\n\nfoo\r\nba\\.r\n');
  const re = loadForbidden(f)!;
  expect(re.test('FOO')).toBe(true);
  expect(re.test('ba.r')).toBe(true);
  expect(re.test('bar')).toBe(false);
});

test('a list with no patterns is an error', () => {
  const f = path.join(tmp(), 'list.txt');
  fs.writeFileSync(f, '# only a comment\n\n');
  expect(() => loadForbidden(f)).toThrow(/forbidden list is empty/);
});
