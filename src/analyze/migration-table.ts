import type { PrFieldsConfig } from '../project/profile.js';

/** One data row of the Markdown table in a PR's Database field. Cells are trimmed and lose backticks. */
export interface TableRow {
  pos: number;
  file: string;
  order: string;
  timing: string;
  rollback: string;
  check: string;
}

export type Timing = 'day-before' | 'before' | 'after' | 'rollback-only' | 'optional' | 'unknown';
export type MigrationRole = 'apply' | 'check' | 'rollback' | 'optional' | 'schedule' | 'conflict';

/** What the plan says about one migration file. `source` tells which rule decided it. */
export interface PlanEntry {
  path: string;
  pr: string;
  source: 'pr-table' | 'rollback-ref' | 'check-ref' | 'file-name';
  role: MigrationRole;
  timing: Timing | 'check' | 'scheduled';
  order_num: number | null;
  order_label: string;
  timing_text: string;
}

const SEPARATOR = /^\|?\s*:?-{3,}/;
const clean = (s: string): string => s.trim().replace(/^`+|`+$/g, '').trim();
const leaf = (p: string): string => p.slice(p.replace(/\\/g, '/').lastIndexOf('/') + 1);
const has = (text: string, names: string[]): boolean => names.some((n) => text.toLowerCase().includes(n.toLowerCase()));
const starts = (text: string, names: string[]): boolean => names.some((n) => text.trim().toLowerCase().startsWith(n.toLowerCase()));

/**
 * The table rows of a field value, columns found by header name (a header cell contains one of the configured names).
 * A table without a header row uses the template columns: order, file, timing, rerun, rollback, check.
 */
export function parseMigrationTable(raw: string, cfg: PrFieldsConfig): TableRow[] {
  const lines = raw
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim());
  const cells = (l: string): string[] => l.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => clean(c));
  let header: string[] | null = null;
  const out: TableRow[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.startsWith('|') || SEPARATOR.test(l)) continue;
    const c = cells(l);
    if (SEPARATOR.test(lines[i + 1] ?? '')) {
      header = c;
      continue;
    }
    if (c.every((x) => x === '')) continue;
    const index = (names: string[], fallback: number): number => {
      if (header === null) return fallback;
      return header.findIndex((h) => has(h, names));
    };
    const at = (names: string[], fallback: number): string => {
      const k = index(names, fallback);
      return k >= 0 ? (c[k] ?? '') : '';
    };
    out.push({
      pos: out.length + 1,
      order: at(cfg.table.order, 0),
      file: at(cfg.table.file, 1),
      timing: at(cfg.table.timing, 2),
      rollback: at(cfg.table.rollback, 4),
      check: at(cfg.table.check, 5),
    });
  }
  return out;
}

/** Maps the words of a timing cell to a timing value (en and zh-TW words from the config); anything else is `unknown`. */
export function timingKind(text: string, cfg: PrFieldsConfig): Timing {
  const w = cfg.timing_words;
  if (has(text, w.rollback_only)) return 'rollback-only';
  if (starts(text, w.optional)) return 'optional';
  if (has(text, w.day_before)) return 'day-before';
  if (starts(text, w.before)) return 'before';
  if (starts(text, w.after)) return 'after';
  return 'unknown';
}

/** `20261114_Combo_9_x.sql` -> prefix `20261114_Combo_`, step `9`, key `20261114_combo_9`. Names without the date rule have no key. */
export function fileKey(name: string): { prefix: string; key: string } | null {
  const m = /^(\d{8}_(?:[A-Za-z][A-Za-z0-9]*_)?)(\d+[a-z]?)(?=_|\.\w+$)/.exec(name);
  return m ? { prefix: m[1]!, key: `${m[1]!}${m[2]!}`.toLowerCase() } : null;
}

/** Files a rollback or check cell refers to: file names, full keys (`20261020_2`), or `_9` with the row's own prefix. */
function refs(cell: string, rowLeaf: string): string[] {
  const out: string[] = [];
  if (cell === '') return out;
  for (const m of cell.matchAll(/([^\s|、,，;；()（）`]+\.[A-Za-z][A-Za-z0-9]{0,7})\b/g)) out.push(leaf(m[1]!).toLowerCase());
  for (const m of cell.matchAll(/(?<![A-Za-z0-9])(\d{8}_(?:[A-Za-z][A-Za-z0-9]*_)?\d+[a-z]?)(?![A-Za-z0-9])/g)) out.push(m[1]!.toLowerCase());
  const own = fileKey(rowLeaf);
  if (own) for (const m of cell.matchAll(/(?<![A-Za-z0-9_])_(\d+[a-z]?)(?![A-Za-z0-9])/g)) out.push(`${own.prefix}${m[1]!}`.toLowerCase());
  return [...new Set(out)];
}

/** The file-name fallback role: `_9_` or "rollback" is a rollback, `_8_` or "post-check" is a check. */
export function roleByName(name: string): 'rollback' | 'check' | 'apply' {
  if (/(^|_)9_|rollback|回滾/i.test(name)) return 'rollback';
  if (/(^|_)8_|post-?check|部署後檢查/i.test(name)) return 'check';
  return 'apply';
}

/**
 * The plan of one PR's migration files from its Database field. The table decides role, timing and order; the file-name rule
 * is the fallback. `listed` holds the files the field names: in a table row or text, or (rollback, check) only in a cell.
 */
export function planPr(input: {
  pr: string;
  value: string | null;
  raw: string | null;
  files: string[];
  cfg: PrFieldsConfig;
}): {
  entries: Record<string, PlanEntry>;
  listed: Set<string>;
  /** Rollback-named files whose row says another timing: `{ leaf, pos }` (leaf is the file cell, pos the 1-based table row). */
  conflicts: { leaf: string; pos: number }[];
  /** Rows whose timing cell is not a known timing: `{ leaf, pos }`. */
  unknownTiming: { leaf: string; pos: number }[];
} {
  const { cfg } = input;
  const text = (input.value ?? '').toLowerCase();
  const rows = input.raw === null ? [] : parseMigrationTable(input.raw, cfg);
  const byLeaf = new Map<string, PlanEntry>();
  const rbRefs = new Map<string, number | null>();
  const chkRefs = new Set<string>();
  const conflicts: { leaf: string; pos: number }[] = [];
  const unknownTiming: { leaf: string; pos: number }[] = [];
  for (const r of rows) {
    if (r.file === '') continue;
    const name = leaf(r.file);
    let timing = timingKind(r.timing, cfg);
    if (/^(回|rollback)/i.test(r.order)) timing = 'rollback-only';
    const m = /^\s*(\d+(?:\.\d+)?)/.exec(r.order);
    const num = m ? Number(m[1]) : null;
    const shown = r.timing.length > 20 ? `${r.timing.slice(0, 20)}…` : r.timing;
    const byName = roleByName(name);
    if (timing === 'unknown') unknownTiming.push({ leaf: name, pos: r.pos });
    const conflict = byName === 'rollback' && timing !== 'rollback-only' && timing !== 'optional';
    if (conflict) conflicts.push({ leaf: name, pos: r.pos });
    const role: MigrationRole = conflict ? 'conflict' : timing === 'rollback-only' ? 'rollback' : timing === 'optional' ? 'optional' : byName === 'check' ? 'check' : 'apply';
    byLeaf.set(name.toLowerCase(), {
      path: '',
      pr: input.pr,
      source: 'pr-table',
      role,
      timing,
      order_num: timing === 'rollback-only' ? 1000 + r.pos : num,
      order_label: r.order,
      timing_text: shown,
    });
    for (const ref of refs(r.rollback, name)) if (!rbRefs.has(ref)) rbRefs.set(ref, num);
    for (const ref of refs(r.check, name)) chkRefs.add(ref);
  }
  const entries: Record<string, PlanEntry> = {};
  const listed = new Set<string>();
  for (const f of input.files) {
    const name = leaf(f);
    const lk = name.toLowerCase();
    const key = fileKey(name)?.key;
    const base = { path: f, pr: input.pr, order_label: '', timing_text: '' };
    const row = byLeaf.get(lk);
    const inText = text.includes(lk);
    const byName = roleByName(name);
    if (row) {
      entries[f] = { ...row, path: f };
      listed.add(f);
      continue;
    }
    if (inText) listed.add(f);
    const rbKey = rbRefs.has(lk) ? lk : key !== undefined && rbRefs.has(key) ? key : null;
    if (rbKey !== null && byName !== 'apply') {
      const k = rbRefs.get(rbKey) ?? null;
      entries[f] = { ...base, source: 'rollback-ref', role: 'rollback', timing: 'rollback-only', order_num: k === null ? 10000 : 10000 - k, order_label: 'rollback' };
      listed.add(f);
      continue;
    }
    if (byName === 'check' && (chkRefs.has(lk) || (key !== undefined && chkRefs.has(key)))) {
      entries[f] = { ...base, source: 'check-ref', role: 'check', timing: 'check', order_num: null };
      listed.add(f);
      continue;
    }
    entries[f] = { ...base, source: 'file-name', role: byName, timing: byName === 'check' ? 'check' : 'unknown', order_num: null };
  }
  return { entries, listed, conflicts, unknownTiming };
}
