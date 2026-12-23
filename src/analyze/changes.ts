import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { sha256Text } from '../core/hash.js';

/** First rule whose regex matches the path wins; no match is `code`. Regexes are validated to compile with flag `i`. */
export function changeKind(path: string, rules: { kind: string; regex: string }[]): string {
  for (const r of rules) if (new RegExp(r.regex, 'i').test(path)) return r.kind;
  return 'code';
}

/** Glob to regex source: `**` crosses `/`, `*` and `?` stay inside one path segment. Anchored; matched with flag `i` like every rule. */
export function globToRegex(glob: string): string {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') {
        i++;
        out += '(?:.*/)?';
      } else out += '.*';
    } else if (c === '*') out += '[^/]*';
    else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return `^${out}$`;
}

/**
 * The ordered kind rules of a repo config: `migrations.glob` first (kind `migration`), then `config_files` globs (kind `config`),
 * then `change_kinds`. The first match wins; no match is `code`.
 */
export function kindRules(c: {
  change_kinds?: { kind: string; regex: string }[];
  migrations?: { glob?: string };
  config_files?: string[];
}): { kind: string; regex: string }[] {
  return [
    ...(c.migrations?.glob ? [{ kind: 'migration', regex: globToRegex(c.migrations.glob) }] : []),
    ...(c.config_files ?? []).map((g) => ({ kind: 'config', regex: globToRegex(g) })),
    ...(c.change_kinds ?? []),
  ];
}

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const leaf = (p: string): string => p.slice(p.lastIndexOf('/') + 1);
const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Key name -> hash of its value. The hash lets callers see "changed"; the value itself never leaves this module. */
export type ConfigEntries = Map<string, string>;

const hash = (v: unknown): string => sha256Text(typeof v === 'string' ? v : JSON.stringify(v) ?? '');

function jsonEntries(text: string): ConfigEntries | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text.replace(/^﻿/, ''));
  } catch {
    return null;
  }
  const out: ConfigEntries = new Map();
  const walk = (v: unknown, prefix: string): void => {
    if (isPlain(v) && Object.keys(v).length > 0) {
      for (const [k, x] of Object.entries(v)) walk(x, prefix === '' ? k : `${prefix}.${k}`);
    } else if (prefix !== '') {
      out.set(prefix, hash(v));
    }
  };
  walk(doc, '');
  return out;
}

function envEntries(text: string): ConfigEntries {
  const out: ConfigEntries = new Map();
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=(.*)$/.exec(line);
    if (m) out.set(m[1]!, hash(m[2]!.trim()));
  }
  return out;
}

/** Line-based: a key is a leaf when the next key line is not indented deeper. List items and comments are skipped. */
function yamlEntries(text: string): ConfigEntries {
  const rows: { indent: number; key: string; value: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(#|-|$)/.test(line)) continue;
    const m = /^(\s*)([^\s#:][^:#]*?)\s*:(?:\s+(.*)|\s*)$/.exec(line);
    if (m) rows.push({ indent: m[1]!.length, key: m[2]!, value: (m[3] ?? '').replace(/\s+#.*$/, '').trim() });
  }
  const out: ConfigEntries = new Map();
  const stack: { indent: number; key: string }[] = [];
  rows.forEach((r, i) => {
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= r.indent) stack.pop();
    stack.push({ indent: r.indent, key: r.key });
    const next = rows[i + 1];
    const isParent = next !== undefined && next.indent > r.indent;
    if (!isParent || r.value !== '') out.set(stack.map((s) => s.key).join('.'), hash(r.value));
  });
  return out;
}

function xmlEntries(text: string): ConfigEntries | null {
  if (text.trim() === '') return new Map();
  if (XMLValidator.validate(text) !== true) return null;
  const doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' }).parse(text) as Record<string, unknown>;
  const root = doc.configuration;
  const out: ConfigEntries = new Map();
  if (!isPlain(root)) return out;
  const adds = (section: unknown, nameAttr: string, valueAttr: string, label: string): void => {
    if (!isPlain(section)) return;
    const list = Array.isArray(section.add) ? section.add : section.add === undefined ? [] : [section.add];
    for (const a of list) {
      if (isPlain(a) && typeof a[`@_${nameAttr}`] === 'string') out.set(`${label}/${a[`@_${nameAttr}`] as string}`, hash(a[`@_${valueAttr}`] ?? ''));
    }
  };
  adds(root.appSettings, 'key', 'value', 'appSettings');
  adds(root.connectionStrings, 'name', 'connectionString', 'connectionStrings');
  return out;
}

/**
 * Key names (with a hash of each value) of a config file, by file type; null when the type is unknown or the text does not parse.
 * Empty text is an empty set, so a file missing on one side reads as all keys added or removed.
 */
export function configEntries(path: string, text: string): ConfigEntries | null {
  const name = leaf(path).toLowerCase();
  if (text.trim() === '') return new Map();
  if (name.endsWith('.json')) return jsonEntries(text);
  if (name === '.env' || name.startsWith('.env.') || name.endsWith('.env')) return envEntries(text);
  if (name.endsWith('.yml') || name.endsWith('.yaml')) return yamlEntries(text);
  if (name.endsWith('.xml') || name.endsWith('.config')) return xmlEntries(text);
  return null;
}

/** Names only, sorted; a value is never returned. A file that does not parse gives no names. */
export function configKeys(path: string, text: string): string[] {
  return [...(configEntries(path, text)?.keys() ?? [])].sort(ordinal);
}

const readKeys = (text: string, regexes: RegExp[]): Set<string> => {
  const out = new Set<string>();
  for (const re of regexes) for (const m of text.matchAll(re)) if (m[1]) out.add(m[1]);
  return out;
};

/**
 * Config keys the target text reads and the base text does not (new reads only), by the profile's read patterns.
 * Each pattern has one capture group, the key name. Only key names and file paths are returned, never a value or a line of code.
 */
export function configReads(input: { files: { path: string; before: string; after: string }[]; patterns: string[] }): { key: string; files: string[] }[] {
  const regexes = input.patterns.map((p) => new RegExp(p, 'gi'));
  const found = new Map<string, string[]>();
  for (const f of input.files) {
    const old = readKeys(f.before, regexes);
    for (const k of readKeys(f.after, regexes)) {
      if (old.has(k)) continue;
      found.set(k, [...(found.get(k) ?? []), f.path]);
    }
  }
  return [...found.entries()].sort((a, b) => ordinal(a[0], b[0])).map(([key, files]) => ({ key, files: [...new Set(files)].sort(ordinal) }));
}
