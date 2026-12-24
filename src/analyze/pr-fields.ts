import type { PrScope, RuleSet, UnmappedCommit } from '../commands/acquire.js';
import { FIELD_ROLES, type FieldRole, type PrFieldsConfig } from '../project/profile.js';
import { protectText } from '../core/redact.js';
import { reason, t } from '../i18n/index.js';
import { changeKind } from './changes.js';
import { planPr, roleByName, type PlanEntry } from './migration-table.js';

export type { FieldRole, PrFieldsConfig, PlanEntry };

/** The part of an imported PR row this check reads. `pr` is `PR<n>` or a bare number. */
export interface DetailsRowLike {
  pr: string | number;
  body: string;
}

const esc = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const leaf = (p: string): string => p.slice(p.replace(/\\/g, '/').lastIndexOf('/') + 1);

function labelPattern(cfg: PrFieldsConfig, role: FieldRole): string {
  return cfg.labels[role].map(esc).join('|');
}

/** Removes HTML comments (an unterminated one removes the rest) and CRs. */
const cleanBody = (body: string): string => body.replace(/\r/g, '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');

/** The lines of a field value that are real answers: no blank lines, table separators or parenthesised prompts. */
function valueLines(raw: string[]): string[] {
  return raw
    .map((l) => l.trim())
    .filter((l) => l !== '' && !/^\|?\s*:?-{3,}/.test(l) && !/^[（(].*[)）]$/.test(l))
    .map((l) => l.replace(/^[-*]\s+/, ''));
}

const anyToken = (line: string, tokens: string[], loose: boolean): boolean => {
  const l = line.trim().toLowerCase();
  return tokens.some((t) => {
    const x = t.toLowerCase();
    if (l.replace(/[.。]$/, '') === x) return true;
    return loose && l.startsWith(x) && /^[\s.,;。，；（(]/.test(l.slice(x.length));
  });
};

/** True when the value is non-empty and every line says "nothing" (one of `cfg.none`, optionally followed by a remark). */
export function isNone(value: string, cfg: PrFieldsConfig): boolean {
  const lines = valueLines(value.split('\n'));
  return lines.length > 0 && lines.every((l) => anyToken(l, cfg.none, true));
}

const isPlaceholder = (lines: string[], cfg: PrFieldsConfig): boolean => lines.length > 0 && lines.every((l) => anyToken(l, cfg.placeholder, false));

/**
 * Reads the Deployment section of a PR body. Fields are `Label: value` lines or `### Label` headings; a value runs to the next field.
 * `fields` holds each field found (answer text, empty when blank); `issues` are `CODE: <role>` for missing, blank and placeholder fields,
 * or `PR_FIELDS_MISSING` when the body has no section. The text of the body is never copied into an issue.
 */
export function parseDeploymentSection(
  body: string,
  cfg: PrFieldsConfig,
): { fields: Partial<Record<FieldRole, string>>; issues: string[]; raw: Partial<Record<FieldRole, string>> } {
  const lines = cleanBody(body).split('\n');
  const head = new RegExp(`^(#{1,6})\\s*(?:${cfg.section.map(esc).join('|')})\\s*[:：]?\\s*$`, 'i');
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return { fields: {}, issues: ['PR_FIELDS_MISSING'], raw: {} };
  const level = head.exec(lines[start]!)![1]!.length;
  const section: string[] = [];
  for (const l of lines.slice(start + 1)) {
    const h = /^(#{1,6})\s/.exec(l);
    if (h && h[1]!.length <= level) break;
    section.push(l);
  }

  const heading = new Map<FieldRole, RegExp>();
  const inline = new Map<FieldRole, RegExp>();
  for (const role of FIELD_ROLES) {
    const lab = labelPattern(cfg, role);
    heading.set(role, new RegExp(`^\\s*(?:[-*]\\s*)?#{1,6}\\s*(?:\\*\\*)?(?:${lab})(?:\\*\\*)?\\s*(?:[:：]\\s*(.*))?$`, 'i'));
    inline.set(role, new RegExp(`^\\s*(?:[-*]\\s*)?(?:\\*\\*)?(?:${lab})(?:\\*\\*)?\\s*[:：]\\s*(?:\\*\\*)?\\s*(.*)$`, 'i'));
  }
  const starts = (l: string): { role: FieldRole; rest: string } | null => {
    for (const role of FIELD_ROLES) {
      const m = heading.get(role)!.exec(l) ?? inline.get(role)!.exec(l);
      if (m) return { role, rest: m[1] ?? '' };
    }
    return null;
  };

  const raw: Partial<Record<FieldRole, string[]>> = {};
  let current: FieldRole | null = null;
  for (const l of section) {
    const s = starts(l);
    if (s) {
      current = raw[s.role] ? null : s.role;
      if (current) raw[current] = [s.rest];
    } else if (current) {
      raw[current]!.push(l);
    }
  }

  const fields: Partial<Record<FieldRole, string>> = {};
  const issues: string[] = [];
  const rawText: Partial<Record<FieldRole, string>> = {};
  for (const role of FIELD_ROLES) {
    const r = raw[role];
    if (!r) {
      issues.push(`PR_FIELD_MISSING: ${role}`);
      continue;
    }
    rawText[role] = r.join('\n');
    const kept = valueLines(r);
    fields[role] = kept.join('\n');
    if (kept.length === 0) issues.push(`PR_FIELD_BLANK: ${role}`);
    else if (isPlaceholder(kept, cfg)) issues.push(`PR_FIELD_PLACEHOLDER: ${role}`);
  }
  return { fields, issues, raw: rawText };
}

const FILE_EXTENSIONS = new Set(['sql', 'js', 'ts', 'py', 'rb', 'php', 'cs', 'java', 'go', 'sh', 'json', 'yml', 'yaml', 'xml', 'cql', 'ddl', 'kt', 'ex', 'exs']);

/**
 * File names in a value, by lower-cased leaf. A token counts when it has a path separator and an extension, has a known
 * migration extension, or matches a migration rule; prose such as "e.g." or "docs.Then" does not.
 */
function listedFiles(value: string, kinds: RuleSet): string[] {
  const found = value.match(/[\w./\\-]+\.[A-Za-z][A-Za-z0-9]{0,7}/g) ?? [];
  const files = found.filter((t) => {
    const ext = t.slice(t.lastIndexOf('.') + 1).toLowerCase();
    return /[/\\]/.test(t) || FILE_EXTENSIONS.has(ext) || changeKind(t, kinds) === 'migration';
  });
  return [...new Set(files.map((f) => leaf(f).toLowerCase()))];
}

/** True when `text` names `key` as a whole word (word characters are letters, digits, `_` and `.`), ignoring case. */
function namesKey(text: string, key: string): boolean {
  const esc = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_.])${esc}(?![A-Za-z0-9_.])`, 'i').test(text);
}

const prNumber = (pr: string | number): number => Number(String(pr).replace(/^PR/i, ''));

/**
 * The PR deployment-field check (REF2 5.2, by field role). Every issue is `CODE: <PR> <detail>`; details are file paths from git,
 * role names or PR numbers, never text from the PR body. `diffFiles[n]` are the files of PR n that exist at the target.
 */
export function checkPrFields(input: {
  prs: PrScope[];
  details: DetailsRowLike[];
  diffFiles: Record<number, string[]>;
  cfg: PrFieldsConfig;
  kinds: RuleSet;
  deployed?: number[];
  unmapped?: UnmappedCommit[];
  /** New config reads (`configReads`); a key the PR config field does not name is PR_CONFIG_KEY_NOT_LISTED. */
  configReads?: { key: string; files: string[] }[];
}): string[] {
  const { cfg, kinds } = input;
  const issues: string[] = [];
  const inDelivery = new Set(input.prs.map((p) => p.number));
  const deployed = new Set(input.deployed ?? []);
  for (const p of input.prs) {
    const row = input.details.find((d) => prNumber(d.pr) === p.number);
    if (!row) {
      issues.push(reason('PR_DETAILS_MISSING', 'analyze.prDetailsMissing', { pr: p.pr }));
      continue;
    }
    const { fields, issues: parsed, raw } = parseDeploymentSection(row.body, cfg);
    if (parsed[0] === 'PR_FIELDS_MISSING') {
      issues.push(reason('PR_FIELDS_MISSING', 'analyze.prFieldsMissing', { pr: p.pr }));
      continue;
    }
    for (const i of parsed) {
      const [code, role] = i.split(': ');
      issues.push(`${code}: ${p.pr} ${role}`);
    }
    const usable = (role: FieldRole): string | null => {
      const v = fields[role];
      if (v === undefined || v === '' || isPlaceholder(valueLines(v.split('\n')), cfg)) return null;
      return v;
    };

    const migrations = (input.diffFiles[p.number] ?? []).filter((f) => changeKind(f, kinds) === 'migration');
    const mig = usable('migrations');
    if (mig !== null) {
      const none = isNone(mig, cfg);
      const { listed, conflicts, unknownTiming } = planPr({ pr: p.pr, value: mig, raw: raw.migrations ?? null, files: migrations, cfg });
      // A table row is named by the git path of the diff file it matches, else by its row number. Cell text is PR text and stays out.
      const ref = (x: { leaf: string; pos: number }): string =>
        migrations.find((f) => leaf(f).toLowerCase() === leaf(x.leaf).toLowerCase()) ?? t('analyze.prTableRow', { pos: x.pos });
      for (const c of conflicts) {
        issues.push(reason('PR_MIGRATION_ROLE_CONFLICT', 'analyze.prMigrationRoleConflict', { pr: p.pr, ref: ref(c) }));
      }
      for (const u of unknownTiming) {
        issues.push(reason('PR_MIGRATION_TIMING_UNKNOWN', 'analyze.prMigrationTimingUnknown', { pr: p.pr, ref: ref(u) }));
      }
      for (const f of migrations) {
        if (none || !listed.has(f)) issues.push(`PR_MIGRATION_NOT_LISTED: ${p.pr} ${f}`);
      }
      if (!none) {
        const have = new Set(migrations.map((f) => leaf(f).toLowerCase()));
        const ghosts = listedFiles(mig, kinds).filter((f) => !have.has(f));
        if (ghosts.length > 0) issues.push(reason('PR_MIGRATION_NOT_IN_DIFF', 'analyze.prMigrationNotInDiff', { pr: p.pr, count: ghosts.length }));
      }
    }

    const configs = p.files.filter((f) => changeKind(f, kinds) === 'config');
    const conf = usable('config');
    if (conf !== null && isNone(conf, cfg) && configs.length > 0) {
      issues.push(reason('PR_CONFIG_MISMATCH', 'analyze.prConfigMismatch', { pr: p.pr, files: configs.join(', ') }));
    }

    if (conf !== null) {
      const none = isNone(conf, cfg);
      for (const r of input.configReads ?? []) {
        if (!r.files.some((f) => p.files.includes(f))) continue;
        if (none || !namesKey(conf, r.key)) {
          issues.push(reason('PR_CONFIG_KEY_NOT_LISTED', none ? 'analyze.prConfigKeyNone' : 'analyze.prConfigKeyNotNamed', { pr: p.pr, key: protectText(r.key) }));
        }
      }
    }

    const dep = usable('dependencies');
    if (dep !== null) {
      const needed = new Set<number>();
      for (const m of dep.matchAll(/(?:\bPR\s*#?\s*|#|!)(\d+)/gi)) needed.add(Number(m[1]));
      for (const n of [...needed].sort((a, b) => a - b)) {
        if (n === p.number || inDelivery.has(n) || deployed.has(n)) continue;
        issues.push(reason('PR_DEPENDENCY_MISSING', 'analyze.prDependencyMissing', { pr: p.pr, n }));
      }
    }
  }
  for (const u of input.unmapped ?? []) {
    const touched = u.files.filter((f) => ['migration', 'config'].includes(changeKind(f, kinds)));
    if (touched.length > 0) {
      issues.push(reason('UNMAPPED_DEPLOY_CHANGE', 'analyze.unmappedDeployChange', { commit: u.commit.slice(0, 8), files: touched.join(', ') }));
    }
  }
  return issues;
}

export interface MigrationOrderFile {
  seq: number;
  name: string;
  path: string;
  pr: string;
  group: string;
  timing: string;
  role: string;
  order_label: string;
  timing_text: string;
  by_name: boolean;
}

export interface MigrationOrder {
  files: MigrationOrderFile[];
  rollback: MigrationOrderFile[];
  skipped: { path: string; pr: string; role: string; timing_text: string }[];
  by_name: string[];
  collisions: string[];
}

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * The role, timing and order of every migration file (`plan`, by path) and the run order. The PR's Database table decides;
 * the file-name rule is the fallback. Files under `scheduleDirs` are listed with timing `scheduled` and never in the run order.
 * `prs` are newest first, so the oldest PR runs first. `files` are the migration files that exist at the target.
 */
export function planMigrations(input: {
  prs: PrScope[];
  details: DetailsRowLike[];
  diffFiles: Record<number, string[]>;
  files: string[];
  cfg: PrFieldsConfig;
  kinds: RuleSet;
  scheduleDirs: string[];
}): { plan: Record<string, PlanEntry>; order: MigrationOrder } {
  const plan: Record<string, PlanEntry> = {};
  for (const p of input.prs) {
    const row = input.details.find((d) => prNumber(d.pr) === p.number);
    if (!row) continue;
    const { fields, raw } = parseDeploymentSection(row.body, input.cfg);
    const mine = (input.diffFiles[p.number] ?? []).filter((f) => input.files.includes(f));
    const v = fields.migrations;
    const value = v === undefined || v === '' ? null : v;
    for (const [f, e] of Object.entries(planPr({ pr: p.pr, value, raw: raw.migrations ?? null, files: mine, cfg: input.cfg }).entries)) {
      if (e.source === 'file-name' && plan[f] !== undefined) continue;
      plan[f] = e;
    }
  }
  const owner = new Map<string, string>();
  const rank = new Map<string, number>();
  [...input.prs].reverse().forEach((p, i) => {
    rank.set(p.pr, i);
    for (const f of p.files) if (input.files.includes(f) && !owner.has(f)) owner.set(f, p.pr);
  });
  const sched = new Set(input.scheduleDirs.map((d) => d.replace(/^[/\\]+|[/\\]+$/g, '')).filter((d) => d !== ''));
  for (const f of input.files) {
    const name = leaf(f);
    const entry: PlanEntry = plan[f] ?? {
      path: f,
      pr: owner.get(f) ?? '',
      source: 'file-name',
      role: roleByName(name),
      timing: 'unknown',
      order_num: null,
      order_label: '',
      timing_text: '',
    };
    if (entry.role === 'check' && entry.timing === 'unknown') entry.timing = 'check';
    if (f.replace(/\\/g, '/').split('/').slice(0, -1).some((d) => sched.has(d))) {
      entry.role = 'schedule';
      entry.timing = 'scheduled';
    }
    plan[f] = entry;
  }

  const rows = input.files.map((f) => {
    const e = plan[f]!;
    const pr = owner.get(f) ?? '';
    const group =
      e.role === 'rollback'
        ? 'rollback'
        : (e.role !== 'apply' && e.role !== 'check') || (e.source === 'pr-table' && e.timing === 'unknown')
          ? 'skip'
          : e.timing === 'day-before'
            ? 'daybefore'
            : e.timing === 'after'
              ? 'after'
              : e.timing === 'check'
                ? 'check'
                : 'before';
    return { f, e, pr, group, rank: pr === '' ? 999999 : (rank.get(pr) ?? 999999), num: e.order_num ?? 999999, byName: e.order_num === null, leaf: leaf(f) };
  });
  type Row = (typeof rows)[number];
  const byRank = (a: Row, b: Row): number => a.rank - b.rank || a.num - b.num || ordinal(a.leaf, b.leaf);
  const toFile = (r: Row, seq: number, name: string): MigrationOrderFile => ({
    seq,
    name,
    path: r.f,
    pr: r.pr,
    group: r.group,
    timing: r.e.timing,
    role: r.e.role,
    order_label: r.e.order_label,
    timing_text: r.e.timing_text,
    by_name: r.byName,
  });
  const files: MigrationOrderFile[] = [];
  for (const g of ['daybefore', 'before', 'check', 'after']) {
    for (const r of rows.filter((x) => x.group === g).sort(byRank)) files.push(toFile(r, files.length + 1, `${pad2(files.length + 1)}_${r.leaf}`));
  }
  const rollback = rows
    .filter((x) => x.group === 'rollback')
    .sort((a, b) => b.rank - a.rank || a.num - b.num || ordinal(a.leaf, b.leaf))
    .map((r, i) => toFile(r, i + 1, `R${pad2(i + 1)}_${r.leaf}`));
  const skipped = rows.filter((x) => x.group === 'skip').map((r) => ({ path: r.f, pr: r.pr, role: r.e.role, timing_text: r.e.timing_text }));
  const by_name = files.filter((f) => f.by_name && f.group !== 'check').map((f) => `${f.pr} ${f.path}`.trim());
  const keyed = new Map<string, { pr: string; path: string }[]>();
  for (const r of rows) {
    if (!r.byName || r.group === 'skip' || r.group === 'rollback') continue;
    const m = /^(\d+(?:[_-]\d+)?)/.exec(r.leaf);
    if (m) keyed.set(m[1]!, [...(keyed.get(m[1]!) ?? []), { pr: r.pr, path: r.f }]);
  }
  const collisions = [...keyed.entries()]
    .filter(([, g]) => new Set(g.map((x) => x.pr)).size > 1)
    .map(([k, g]) => `${k}: ${g.map((x) => `${x.pr} ${x.path}`).join(', ')}`);
  return { plan, order: { files, rollback, skipped, by_name, collisions } };
}
