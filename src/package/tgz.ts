import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fail } from '../core/result.js';
import { t } from '../i18n/index.js';

const BLOCK = 512;

interface Entry {
  name: string;
  data: Buffer;
}

const text = (b: Buffer, from: number, len: number): string => {
  const raw = b.subarray(from, from + len);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? len : end).toString('utf8');
};

function octal(b: Buffer, from: number, len: number): number {
  if ((b[from] ?? 0) & 0x80) fail('PACKAGE_ARCHIVE_INVALID', t('package.tgzBase256'));
  const s = text(b, from, len).trim();
  if (!/^[0-7]*$/.test(s)) fail('PACKAGE_ARCHIVE_INVALID', t('package.tgzNotOctal'));
  return s === '' ? 0 : parseInt(s, 8);
}

/** `<len> <key>=<value>\n` records of a pax extended header. */
function paxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let pos = 0;
  while (pos < data.length) {
    const sp = data.indexOf(0x20, pos);
    const len = Number(data.subarray(pos, sp).toString('utf8'));
    if (sp < 0 || !Number.isInteger(len) || len <= 0 || pos + len > data.length) fail('PACKAGE_ARCHIVE_INVALID', t('package.tgzPaxMalformed'));
    const rec = data.subarray(sp + 1, pos + len - 1).toString('utf8');
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  return out;
}

/** Regular files of a (already gunzipped) tar. Links and devices are refused: they could point outside the folder. */
function readTar(buf: Buffer): Entry[] {
  const entries: Entry[] = [];
  let pos = 0;
  let nextName: string | null = null; // from a pax `path` or a GNU long name record
  while (pos + BLOCK <= buf.length) {
    const h = buf.subarray(pos, pos + BLOCK);
    if (h.every((x) => x === 0)) break;
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
    if (sum !== octal(h, 148, 8)) fail('PACKAGE_ARCHIVE_INVALID', t('package.tgzChecksum'));
    const size = octal(h, 124, 12);
    const type = String.fromCharCode(h[156] === 0 ? 0x30 : h[156]!);
    const start = pos + BLOCK;
    if (start + size > buf.length) fail('PACKAGE_ARCHIVE_INVALID', t('package.tgzEndsInFile'));
    const data = buf.subarray(start, start + size);
    pos = start + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'x') {
      const p = paxRecords(data).path;
      if (p !== undefined) nextName = p;
    } else if (type === 'L') {
      nextName = text(data, 0, data.length);
    } else if (type === 'g' || type === 'K') {
      // global pax data and GNU long link targets name nothing this reader keeps
    } else {
      const prefix = text(h, 345, 155);
      const own = text(h, 0, 100);
      const name = nextName ?? (prefix !== '' && text(h, 257, 5) === 'ustar' ? `${prefix}/${own}` : own);
      nextName = null;
      if (type === '0' || type === '7') entries.push({ name, data });
      else if (type !== '5') fail('PACKAGE_ARCHIVE_INVALID', t('package.tgzSpecialEntry', { name }));
      else checkName(name);
    }
  }
  return entries;
}

/** Rejects absolute paths, drive letters and `..` segments; returns the name with `/` separators and no `./` prefix. */
function checkName(name: string): string {
  const n = name.replace(/\\/g, '/');
  if (n.includes('\0') || n.startsWith('/') || /^[A-Za-z]:/.test(n) || n.split('/').includes('..')) fail('UNSAFE_PATH', name);
  return n.replace(/^(\.\/)+/, '');
}

/**
 * Extracts a .tgz into `target` (created if missing). `npm pack` puts everything under `package/`; when every file shares
 * that first folder it is dropped so the tree looks like the repository. Returns the number of files written.
 */
export function extractTgz(file: string, target: string): number {
  let tar: Buffer;
  try {
    tar = zlib.gunzipSync(fs.readFileSync(file));
  } catch {
    fail('PACKAGE_ARCHIVE_INVALID', t('package.tgzNotGzip', { file: path.basename(file) }));
  }
  const entries = readTar(tar).map((e) => ({ name: checkName(e.name), data: e.data })).filter((e) => e.name !== '' && !e.name.endsWith('/'));
  const strip = entries.length > 0 && entries.every((e) => e.name.startsWith('package/'));
  const root = path.resolve(target);
  fs.mkdirSync(root, { recursive: true });
  for (const e of entries) {
    const rel = strip ? e.name.slice('package/'.length) : e.name;
    const out = path.resolve(root, ...rel.split('/'));
    const inside = path.relative(root, out);
    if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) fail('UNSAFE_PATH', e.name);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, e.data);
  }
  return entries.length;
}
