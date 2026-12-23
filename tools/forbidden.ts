// The names this tool must never ship with live outside the repository, so the list itself is never published.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function forbiddenFile(): string {
  return process.env.SHIPYARD_OSS_FORBIDDEN_FILE || path.join(os.homedir(), '.config', 'shipyard-oss', 'forbidden.txt');
}

/** One regular expression per line; `#` lines and blank lines are skipped. Null when the file does not exist. */
export function loadForbidden(file = forbiddenFile()): RegExp | null {
  if (!fs.existsSync(file)) return null;
  const lines = fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '' && !l.startsWith('#'));
  if (lines.length === 0) throw new Error(`forbidden list is empty: ${file}`);
  return new RegExp(lines.join('|'), 'i');
}
