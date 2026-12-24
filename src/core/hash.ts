import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function sha256Text(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Lowercase hex SHA-256 of the file bytes; '' if the file is missing. */
export function sha256File(p: string): string {
  try {
    if (!fs.statSync(p).isFile()) return '';
    return createHash('sha256').update(fs.readFileSync(p)).digest('hex');
  } catch {
    return '';
  }
}

/** Per relative path under runDir: file hash or the literal `missing`, joined with `|`. */
export function filesHash(runDir: string, rel: string[]): string {
  return rel
    .map((r) => {
      const p = path.join(runDir, ...r.split('/'));
      return fs.existsSync(p) && fs.statSync(p).isFile() ? sha256File(p) : 'missing';
    })
    .join('|');
}

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function walk(dir: string, rel: string, out: string[]): void {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) walk(dir, r, out);
    else if (e.isFile() || e.isSymbolicLink()) out.push(r);
  }
}

export interface TreeFile {
  path: string;
  sha256: string;
  size: number;
  /** Set for a symbolic link: `sha256` then covers the link target text, not the bytes behind it. */
  link?: true;
}

export function treeFingerprint(
  dir: string,
  exclude: string[] = ['delivery-manifest.json'],
): { files: TreeFile[]; fingerprint: string } {
  const rels: string[] = [];
  walk(dir, '', rels);
  const files = rels
    .filter((r) => !exclude.includes(r))
    .sort(ordinal)
    .map((r) => {
      const p = path.join(dir, ...r.split('/'));
      // A link is fingerprinted by where it points, never followed, so adding or retargeting one changes the fingerprint.
      if (fs.lstatSync(p).isSymbolicLink()) return { path: r, sha256: sha256Text(`symlink:${fs.readlinkSync(p)}`), size: 0, link: true as const };
      return { path: r, sha256: sha256File(p), size: fs.statSync(p).size };
    });
  const fingerprint = sha256Text(files.map((f) => `${f.path}\t${f.sha256}`).join('\n'));
  return { files, fingerprint };
}

export function scopeHash(files: string[], baseline: string, target: string): string {
  return sha256Text([...files].sort(ordinal).join('\n') + `|${baseline}|${target}`);
}
