import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256File } from '../core/hash.js';
import { t } from '../i18n/index.js';
import { readJson, writeJsonAtomic } from '../core/store.js';
import { ENGINE_VERSION, type CommandDef } from '../core/result.js';

const NAME = 'shipyard-oss';
const COVERED = ['dist', 'skill', 'roles', 'templates', 'presets'];
const MANIFEST_REL = 'dist/manifest.json';

/** The package root: two levels above this file, both as `src/commands/` and as `dist/commands/`. */
export const packageRoot = (): string => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

function walk(root: string, rel: string, out: string[]): void {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) walk(root, r, out);
    else if (e.isFile() && r !== MANIFEST_REL) out.push(r);
  }
}

/** Every file under the covered folders, relative with `/`, sorted ordinally. Dot paths, node_modules and the manifest are left out. */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  for (const top of COVERED) if (fs.existsSync(path.join(root, top))) walk(root, top, out);
  return out.sort(ordinal);
}

interface Manifest {
  name: string;
  version: string;
  generated_at: string;
  files: Record<string, string>;
}

/** Writes the manifest for the files as they are now; returns how many files it lists. */
export function writeManifest(root: string): number {
  const files: Record<string, string> = {};
  for (const f of listFiles(root)) files[f] = sha256File(path.join(root, ...f.split('/')));
  const m: Manifest = { name: NAME, version: ENGINE_VERSION, generated_at: now(), files };
  writeJsonAtomic(path.join(root, ...MANIFEST_REL.split('/')), m);
  return Object.keys(files).length;
}

export function checkIntegrity(root: string): { ok: boolean; checked: number; problems: string[] } {
  const m = readJson<Manifest>(path.join(root, ...MANIFEST_REL.split('/')));
  if (!m) return { ok: false, checked: 0, problems: [t('core.integrityManifestMissing')] };
  const problems: string[] = [];
  if (m.version !== ENGINE_VERSION) problems.push(t('core.integrityVersion', { manifest: m.version, script: ENGINE_VERSION }));
  const listed = Object.keys(m.files ?? {}).sort(ordinal);
  const present = new Set(listFiles(root));
  for (const f of listed) {
    if (!present.has(f)) problems.push(t('core.integrityMissing', { file: f }));
    else if (sha256File(path.join(root, ...f.split('/'))) !== m.files[f]) problems.push(t('core.integrityModified', { file: f }));
  }
  const known = new Set(listed);
  for (const f of present) if (!known.has(f)) problems.push(t('core.integrityUnlisted', { file: f }));
  return { ok: problems.length === 0, checked: listed.length, problems };
}

export const integrityCommand: CommandDef = {
  name: 'integrity',
  tier: 'system',
  options: { 'write-manifest': { type: 'boolean' } },
  run: async (a) => {
    const root = packageRoot();
    if (a['write-manifest'] === true) return { command: 'integrity', status: 'DONE', written: writeManifest(root) };
    const r = checkIntegrity(root);
    return { command: 'integrity', status: r.ok ? 'PASS' : 'BLOCKED', checked: r.checked, problems: r.problems };
  },
};
