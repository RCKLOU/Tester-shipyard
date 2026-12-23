import fs from 'node:fs';
import path from 'node:path';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { z } from 'zod';
import { configEntries, kindRules } from '../analyze/changes.js';
import { gitBytes } from '../core/git.js';
import { sha256Text } from '../core/hash.js';
import { fail, ShipyardError } from '../core/result.js';
import type { Run } from '../core/run.js';
import { appendEvent, projectDir, readJson, writeJsonAtomic } from '../core/store.js';
import { t } from '../i18n/index.js';
import { loadRepoConfig, type RepoConfig } from './profile.js';

export const KNOWLEDGE_CATEGORIES = ['build', 'ci', 'deploy-doc', 'config', 'db-migration'] as const;
export type KnowledgeCategory = (typeof KNOWLEDGE_CATEGORIES)[number];

export interface KnowledgeEntry {
  category: KnowledgeCategory;
  hash: string;
}
/** Path -> entry, keys sorted ordinally. */
export type KnowledgeFiles = Record<string, KnowledgeEntry>;

export interface KnowledgeRules {
  exclude: RegExp[];
  kinds: { kind: string; regex: RegExp }[];
}

export interface KnowledgeChange {
  path: string;
  category: KnowledgeCategory;
  change: 'added' | 'modified' | 'removed';
}

// The 1.3.0 category regexes (REF1 7.4).
const BUILT_IN: { category: KnowledgeCategory; regex: RegExp }[] = [
  {
    category: 'build',
    regex: /(\.sln|\.(cs|vb|fs)proj|(^|\/)packages\.config|(^|\/)nuget\.config|\.pubxml|(^|\/)Directory\.Build\.(props|targets)|(^|\/)global\.json|(^|\/)package\.json|(^|\/)pom\.xml|(^|\/)build\.gradle)$/i,
  },
  { category: 'ci', regex: /((^|\/)azure-pipelines[^/]*\.ya?ml|^\.github\/workflows\/.+\.ya?ml|(^|\/)Jenkinsfile)$/i },
  { category: 'deploy-doc', regex: /(deploy|release|runbook|sop|部署|發佈|發布|上線|安裝)[^/]*\.(md|txt|docx?|pdf)$/i },
];
const CONFIG_RE = /(^|\/)web\.config$/i;
const MIGRATION_RE = /(^|\/)migrations?\//i;

type RulesSource = Partial<Pick<RepoConfig, 'knowledge' | 'change_kinds' | 'migrations' | 'config_files'>>;

/** Rules from a repo config; null (config unreadable) gives the built-in rules only. */
export function knowledgeRules(config: RulesSource | null): KnowledgeRules {
  return {
    exclude: (config?.knowledge?.exclude_regex ?? []).map((s) => new RegExp(s, 'i')),
    kinds: config ? kindRules(config).map((k) => ({ kind: k.kind, regex: new RegExp(k.regex, 'i') })) : [],
  };
}

export function knowledgeCategory(path: string, rules: KnowledgeRules): KnowledgeCategory | null {
  if (rules.exclude.some((re) => re.test(path))) return null;
  for (const b of BUILT_IN) if (b.regex.test(path)) return b.category;
  const kind = rules.kinds.find((k) => k.regex.test(path))?.kind;
  if (kind === 'config' || CONFIG_RE.test(path)) return 'config';
  if (kind === 'migration' || MIGRATION_RE.test(path)) return 'db-migration';
  return null;
}

function gitRaw(dir: string, args: string[]): Buffer {
  const bytes = gitBytes(dir, args);
  if (bytes === null) fail('KNOWLEDGE_UNREADABLE', t('project.knowledgeGitFailed', { command: args[0] ?? '' }));
  return bytes;
}

const ordinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const PROJECT_FILE = /\.(cs|vb|fs)proj$/i;
// ItemGroup children that list files: a PR adds them with every page, so they are not build settings (D5).
const FILE_LIST_ITEMS = new Set(['Compile', 'Content', 'None', 'EmbeddedResource', 'Folder', 'TypeScriptCompile', 'Page', 'Resource']);

type XmlNode = Record<string, unknown>;

function stripFileLists(nodes: XmlNode[], inItemGroup: boolean): XmlNode[] {
  const out: XmlNode[] = [];
  for (const node of nodes) {
    const name = Object.keys(node).find((k) => k !== ':@');
    if (name === undefined || name === '#comment') continue;
    if (inItemGroup && FILE_LIST_ITEMS.has(name)) continue;
    const children = node[name];
    if (!Array.isArray(children)) {
      out.push(node);
      continue;
    }
    const kept = stripFileLists(children as XmlNode[], name === 'ItemGroup');
    if (name === 'ItemGroup' && kept.length === 0) continue;
    out.push({ ...node, [name]: kept });
  }
  return out;
}

/** `settings:<sha256>` of a project file without its file lists and comments; null when the text is not XML. */
export function projectSettingsHash(xml: string): string | null {
  if (XMLValidator.validate(xml) !== true) return null;
  const tree = new XMLParser({ preserveOrder: true, ignoreAttributes: false, attributeNamePrefix: '@_', commentPropName: '#comment', trimValues: true }).parse(xml) as XmlNode[];
  return `settings:${sha256Text(JSON.stringify(stripFileLists(tree, false)))}`;
}

/** Fingerprint of the knowledge files committed at `sha`: config files by key names, project files by build settings, others by blob id. */
export function fingerprintAt(dir: string, sha: string, rules: KnowledgeRules): KnowledgeFiles {
  const rows = gitRaw(dir, ['ls-tree', '-r', '-z', sha]).toString('utf8').split('\0').filter((r) => r !== '');
  const found: [string, KnowledgeEntry][] = [];
  for (const row of rows) {
    const tab = row.indexOf('\t');
    const [, type, oid] = row.slice(0, tab).split(' ');
    const path = row.slice(tab + 1);
    if (type !== 'blob' || !oid) continue;
    const category = knowledgeCategory(path, rules);
    if (category === null) continue;
    let hash = oid;
    if (category === 'config') {
      const entries = configEntries(path, gitRaw(dir, ['cat-file', 'blob', oid]).toString('utf8'));
      hash = entries === null ? `unparsed:${oid}` : sha256Text([...entries.keys()].sort(ordinal).join('\n'));
    } else if (PROJECT_FILE.test(path)) {
      hash = projectSettingsHash(gitRaw(dir, ['cat-file', 'blob', oid]).toString('utf8').replace(/^﻿/, '')) ?? `unparsed:${oid}`;
    }
    found.push([path, { category, hash }]);
  }
  found.sort((a, b) => ordinal(a[0], b[0]));
  return Object.fromEntries(found);
}

export function fingerprintHash(files: KnowledgeFiles): string {
  const rows = Object.entries(files)
    .sort((a, b) => ordinal(a[0], b[0]))
    .map(([p, e]) => [p, e.category, e.hash]);
  return sha256Text(JSON.stringify(rows));
}

/**
 * Changes from `base` to `current`. A file only in `base` counts as removed only when the current rules still
 * categorize its path (1.4.0 D6), so newly excluded files do not show up as deletions.
 */
export function compareKnowledge(
  base: KnowledgeFiles,
  current: KnowledgeFiles,
  rules: KnowledgeRules,
): { changes: KnowledgeChange[]; categories: KnowledgeCategory[] } {
  const changes: KnowledgeChange[] = [];
  for (const [p, e] of Object.entries(current)) {
    const b = base[p];
    if (!b) changes.push({ path: p, category: e.category, change: 'added' });
    else if (b.hash !== e.hash || b.category !== e.category) changes.push({ path: p, category: e.category, change: 'modified' });
  }
  for (const [p, e] of Object.entries(base)) {
    if (!(p in current) && knowledgeCategory(p, rules) !== null) changes.push({ path: p, category: e.category, change: 'removed' });
  }
  changes.sort((a, b) => ordinal(a.path, b.path));
  const seen = new Set(changes.map((c) => c.category));
  return { changes, categories: KNOWLEDGE_CATEGORIES.filter((c) => seen.has(c)) };
}

// ---------------------------------------------------------------- project layer

const Entry = z.object({ category: z.enum(KNOWLEDGE_CATEGORIES), hash: z.string() });

export const ProjectKnowledge = z.object({
  schema_version: z.literal('1.0'),
  project_id: z.string(),
  status: z.enum(['DISCOVERED', 'CONFIRMED']),
  head: z.string(),
  source: z.string(),
  discovered_at: z.string(),
  previous_confirmed_head: z.string().nullable(),
  files: z.record(z.string(), Entry),
  fingerprint: z.string(),
  confirmation: z
    .object({ approved_by: z.string(), confirmed_at: z.string(), fingerprint: z.string(), note: z.string() })
    .optional(),
});
export type ProjectKnowledge = z.infer<typeof ProjectKnowledge>;

export const knowledgePath = (id: string): string => path.join(projectDir(id), 'knowledge.json');
export const knowledgeHistoryPath = (id: string): string => path.join(projectDir(id), 'knowledge-history.jsonl');

export function loadKnowledge(id: string): ProjectKnowledge | null {
  const raw = readJson<unknown>(knowledgePath(id));
  if (raw === null) return null;
  const r = ProjectKnowledge.safeParse(raw);
  if (!r.success) fail('KNOWLEDGE_INVALID', t('project.knowledgeInvalid'));
  return r.data;
}

/** The file still holds the fingerprint it claims (nobody edited `files` by hand). */
export const fingerprintIntact = (k: ProjectKnowledge): boolean => k.fingerprint === fingerprintHash(k.files);

/** Confirmed only when the person's confirmation is bound to the exact files in the file (ADR 11). */
export function isConfirmed(k: ProjectKnowledge | null): k is ProjectKnowledge & { confirmation: NonNullable<ProjectKnowledge['confirmation']> } {
  return k !== null && k.status === 'CONFIRMED' && fingerprintIntact(k) && k.confirmation?.fingerprint === k.fingerprint;
}

/** The head of the last confirmed file, carried through re-discovers that were never confirmed. */
function lastConfirmedHead(prev: ProjectKnowledge | null): string | null {
  if (prev === null) return null;
  return isConfirmed(prev) ? prev.head : prev.previous_confirmed_head;
}

function readPrevious(id: string): ProjectKnowledge | null {
  try {
    return loadKnowledge(id);
  } catch {
    return null; // a broken file is replaced
  }
}

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

/** Writes a fresh DISCOVERED file; any earlier confirmation is dropped. */
export function saveDiscovered(id: string, head: string, files: KnowledgeFiles): ProjectKnowledge {
  const k: ProjectKnowledge = {
    schema_version: '1.0',
    project_id: id,
    status: 'DISCOVERED',
    head,
    source: 'discover',
    discovered_at: now(),
    previous_confirmed_head: lastConfirmedHead(readPrevious(id)),
    files,
    fingerprint: fingerprintHash(files),
  };
  writeJsonAtomic(knowledgePath(id), k);
  return k;
}

// ---------------------------------------------------------------- confirmation

function confirmed(k: ProjectKnowledge, approvedBy: string, note: string): ProjectKnowledge {
  return {
    ...k,
    status: 'CONFIRMED',
    confirmation: { approved_by: approvedBy, confirmed_at: now(), fingerprint: k.fingerprint, note },
  };
}

function appendHistory(k: ProjectKnowledge): void {
  const line = { head: k.head, fingerprint: k.fingerprint, source: k.source, ...k.confirmation };
  fs.appendFileSync(knowledgeHistoryPath(k.project_id), JSON.stringify(line) + '\n', 'utf8');
}

/** Confirms the file `discover` wrote. Null when there is no file; KNOWLEDGE_INVALID when it was edited by hand. */
export function confirmProject(id: string, approvedBy: string, note: string): ProjectKnowledge | null {
  const k = loadKnowledge(id);
  if (k === null) return null;
  if (!fingerprintIntact(k)) fail('KNOWLEDGE_INVALID', t('project.knowledgeInvalid'));
  const out = confirmed(k, approvedBy, note);
  writeJsonAtomic(knowledgePath(id), out);
  appendHistory(out);
  return out;
}

// ---------------------------------------------------------------- run layer

export const RUN_KNOWLEDGE_REL = 'scope/knowledge.json';

export const RunKnowledge = z.object({
  schema_version: z.literal('1.0'),
  run_id: z.string(),
  status: z.enum(['IN_SYNC', 'DRIFT', 'UNKNOWN']),
  unknown_reason: z.enum(['KNOWLEDGE_MISSING', 'KNOWLEDGE_NOT_CONFIRMED', 'REPO_CONFIG_INVALID', 'KNOWLEDGE_UNREADABLE']).nullable(),
  target_sha: z.string(),
  knowledge_head: z.string().nullable(),
  knowledge_fingerprint: z.string().nullable(),
  files: z.record(z.string(), Entry),
  categories: z.array(z.enum(KNOWLEDGE_CATEGORIES)),
  changes: z.array(
    z.object({ path: z.string(), category: z.enum(KNOWLEDGE_CATEGORIES), change: z.enum(['added', 'modified', 'removed']) }),
  ),
  checked_at: z.string(),
});
export type RunKnowledge = z.infer<typeof RunKnowledge>;

const runKnowledgePath = (run: Run): string => path.join(run.dir, ...RUN_KNOWLEDGE_REL.split('/'));

/** The run layer, or null when this run has none (acquired by an older build, or not acquired yet). */
export function loadRunKnowledge(run: Run): RunKnowledge | null {
  const raw = readJson<unknown>(runKnowledgePath(run));
  if (raw === null) return null;
  const r = RunKnowledge.safeParse(raw);
  if (!r.success) fail('KNOWLEDGE_INVALID', t('project.knowledgeInvalid'));
  return r.data;
}

/**
 * Compares the project's confirmed knowledge with the files at the run's locked sha and writes the run layer.
 * `config` is the repo config at that sha; null when it could not be read. Not part of scope_hash or any fingerprint.
 */
export function syncRun(run: Run, config: RepoConfig | null): RunKnowledge {
  const target = run.task.target_sha ?? '';
  const project = (() => {
    try {
      return loadKnowledge(run.task.project_id);
    } catch {
      return null; // an unreadable project file counts as missing
    }
  })();
  const base = {
    schema_version: '1.0' as const,
    run_id: run.task.run_id,
    target_sha: target,
    knowledge_head: isConfirmed(project) ? project.head : null,
    knowledge_fingerprint: isConfirmed(project) ? project.fingerprint : null,
    checked_at: now(),
  };
  let rec: RunKnowledge;
  if (config === null) {
    rec = { ...base, status: 'UNKNOWN', unknown_reason: 'REPO_CONFIG_INVALID', files: {}, categories: [], changes: [] };
  } else {
    const rules = knowledgeRules(config);
    let files: KnowledgeFiles | null = null;
    try {
      files = fingerprintAt(path.join(run.dir, 'source'), target, rules);
    } catch (e) {
      if (!(e instanceof ShipyardError) || e.code !== 'KNOWLEDGE_UNREADABLE') throw e;
    }
    if (files === null) {
      // A git failure here must not undo acquire's verdict; package reads UNKNOWN and warns.
      rec = { ...base, status: 'UNKNOWN', unknown_reason: 'KNOWLEDGE_UNREADABLE', files: {}, categories: [], changes: [] };
    } else if (!isConfirmed(project)) {
      const why = project === null ? 'KNOWLEDGE_MISSING' : 'KNOWLEDGE_NOT_CONFIRMED';
      rec = { ...base, status: 'UNKNOWN', unknown_reason: why, files, categories: [], changes: [] };
    } else {
      const { changes, categories } = compareKnowledge(project.files, files, rules);
      rec = { ...base, status: changes.length > 0 ? 'DRIFT' : 'IN_SYNC', unknown_reason: null, files, categories, changes };
    }
  }
  writeJsonAtomic(runKnowledgePath(run), rec);
  appendEvent(run.dir, 'knowledge-sync', { status: rec.status, categories: rec.categories.join(',') });
  return rec;
}

/**
 * Confirms the fingerprint taken at the run's locked sha: the project file moves to that sha and the run layer
 * becomes IN_SYNC. Returns the accepted changes, or a reason code when the run layer cannot be trusted.
 */
export function confirmFromRun(
  run: Run,
  approvedBy: string,
  note: string,
): { blocked: string } | { knowledge: ProjectKnowledge; accepted: KnowledgeChange[]; newBaseline: boolean } {
  const rk = loadRunKnowledge(run);
  if (rk === null || !run.task.target_sha || rk.target_sha !== run.task.target_sha) return { blocked: 'KNOWLEDGE_NOT_CHECKED' };
  if (rk.unknown_reason === 'REPO_CONFIG_INVALID' || rk.unknown_reason === 'KNOWLEDGE_UNREADABLE') return { blocked: rk.unknown_reason };
  // An unmerged PR is not the project's state; its files must never become the confirmed baseline.
  const source = readJson<{ selection?: { pre_merge?: unknown } | null }>(path.join(run.dir, 'scope', 'source.json'));
  if (source?.selection?.pre_merge) return { blocked: 'KNOWLEDGE_PRE_MERGE' };
  // Re-read the files at the locked sha, so only what git holds there can be confirmed, never a hand-edited run file.
  let fresh: KnowledgeFiles;
  try {
    fresh = fingerprintAt(path.join(run.dir, 'source'), rk.target_sha, knowledgeRules(loadRepoConfig(path.join(run.dir, 'source'), run.project.preset).config));
  } catch (e) {
    if (e instanceof ShipyardError) return { blocked: 'KNOWLEDGE_NOT_CHECKED' };
    throw e;
  }
  if (fingerprintHash(fresh) !== fingerprintHash(rk.files)) return { blocked: 'KNOWLEDGE_NOT_CHECKED' };
  const id = run.task.project_id;
  const k: ProjectKnowledge = confirmed(
    {
      schema_version: '1.0',
      project_id: id,
      status: 'DISCOVERED',
      head: rk.target_sha,
      source: `run:${run.task.run_id}`,
      discovered_at: rk.checked_at,
      previous_confirmed_head: lastConfirmedHead(readPrevious(id)),
      files: rk.files,
      fingerprint: fingerprintHash(rk.files),
    },
    approvedBy,
    note,
  );
  writeJsonAtomic(knowledgePath(id), k);
  appendHistory(k);
  const synced: RunKnowledge = {
    ...rk,
    status: 'IN_SYNC',
    unknown_reason: null,
    knowledge_head: k.head,
    knowledge_fingerprint: k.fingerprint,
    categories: [],
    changes: [],
    checked_at: now(),
  };
  writeJsonAtomic(runKnowledgePath(run), synced);
  appendEvent(run.dir, 'knowledge-confirmed', { by: approvedBy, head: k.head });
  // UNKNOWN had nothing to compare against: the whole file set is new, not a list of changes.
  return { knowledge: k, accepted: rk.changes, newBaseline: rk.status === 'UNKNOWN' };
}