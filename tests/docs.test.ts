import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '..');
const EN = path.join(ROOT, 'docs', 'en');
const ZH = path.join(ROOT, 'docs', 'zh-TW');
const list = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md').sort() : []);
const read = (p: string) => fs.readFileSync(p, 'utf8');
const sections = (p: string) => read(p).split(/\r?\n/).filter((l) => l.startsWith('## ')).length;

/** Every public doc: the two READMEs and the guides under docs/en and docs/zh-TW. */
const docs = () => [
  path.join(ROOT, 'README.md'),
  path.join(ZH, 'README.md'),
  ...list(EN).map((f) => path.join(EN, f)),
  ...list(ZH).map((f) => path.join(ZH, f)),
];

test('docs/en and docs/zh-TW hold the same files', () => {
  expect(list(EN).length).toBeGreaterThan(0);
  expect(list(ZH)).toEqual(list(EN));
});

test('each guide has the same number of sections in both languages', () => {
  const diff = list(EN)
    .filter((f) => fs.existsSync(path.join(ZH, f)) && sections(path.join(EN, f)) !== sections(path.join(ZH, f)))
    .map((f) => `${f}: en ${sections(path.join(EN, f))}, zh-TW ${sections(path.join(ZH, f))}`);
  expect(diff).toEqual([]);
});

test('the two READMEs link to each other', () => {
  expect(read(path.join(ROOT, 'README.md'))).toContain('(docs/zh-TW/README.md)');
  expect(read(path.join(ZH, 'README.md'))).toContain('(../../README.md)');
});

test('every relative link in the public docs points to a file that exists', () => {
  const broken: string[] = [];
  for (const doc of docs().filter((d) => fs.existsSync(d))) {
    for (const m of read(doc).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = m[1]!.split('#')[0]!;
      if (target === '' || /^[a-z]+:/i.test(target)) continue;
      if (!fs.existsSync(path.resolve(path.dirname(doc), target))) broken.push(`${path.relative(ROOT, doc)} -> ${m[1]}`);
    }
  }
  expect(broken).toEqual([]);
});

test('the walkthrough opens the browser only on the base_url port, which is the only origin the browser allows', () => {
  for (const dir of [EN, ZH]) {
    const text = read(path.join(dir, 'example-walkthrough.md'));
    const base = text.match(/base_url`[^`]*`http:\/\/localhost:(\d+)\//)![1];
    const ports = [...text.matchAll(/--url http:\/\/localhost:(\d+)\//g)].map((m) => m[1]);
    expect(ports.length).toBeGreaterThan(0);
    expect(ports.filter((p) => p !== base)).toEqual([]);
    expect(text).not.toMatch(/stage-site[^|\n]*--port/);
  }
});

test('no public doc points at the private reference material', () => {
  const hits = docs()
    .filter((d) => fs.existsSync(d) && /legacy\/|MIGRATION\.md|docs\/(specs|plans)\//.test(read(d)))
    .map((d) => path.relative(ROOT, d));
  expect(hits).toEqual([]);
});
