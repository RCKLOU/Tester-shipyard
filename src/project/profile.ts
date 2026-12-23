import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { sha256File } from '../core/hash.js';
import { SAFE_TOKEN } from '../core/redact.js';
import { fail } from '../core/result.js';
import { projectDir, readJson } from '../core/store.js';
import { PLATFORM_KINDS } from '../platform/types.js';
import { t } from '../i18n/index.js';

export const TARGET_OS = ['windows', 'linux', 'macos'] as const;

export const FIELD_ROLES = ['migrations', 'config', 'dependencies', 'external', 'acceptance', 'post_deploy'] as const;
export type FieldRole = (typeof FIELD_ROLES)[number];

/** A string that compiles as a RegExp; a bad pattern fails validation instead of throwing later. */
const regexString = z.string().refine(
  (s) => {
    try {
      new RegExp(s, 'i');
      return true;
    } catch {
      return false;
    }
  },
  { error: () => t('project.regexInvalid') },
);

/** A regex string with a capture group (group 1 is the config key name); compiled with flag `i` like every profile regex. */
const readPattern = regexString.refine(
  (s) => {
    try {
      return new RegExp(`${s}|`, 'i').exec('')!.length > 1;
    } catch {
      return true; // reported by regexString
    }
  }, { error: () => t('project.regexNoGroup') });

/** A merge pattern: valid regex, at most 200 characters, with the named group `pr`. */
const mergePattern = regexString
  .refine((s) => s.length <= 200, { error: () => t('project.mergePatternTooLong') })
  .refine(
    (s) => {
      try {
        // The empty alternative always matches, so `groups` lists every named group of the pattern.
        return Object.hasOwn(new RegExp(`|${s}`, 'i').exec('')?.groups ?? {}, 'pr');
      } catch {
        return true; // reported by regexString
      }
    },
    { error: () => t('project.mergePatternNoPr') },
  );

const strs = (d: string[]) => z.array(z.string()).default(d);

const TABLE_DEFAULT = {
  file: ['File', '檔名', '檔案'],
  timing: ['Timing', '時機'],
  order: ['Order', '順序'],
  rollback: ['Rollback', '回復', '回滾'],
  check: ['Check', '核對'],
};
const TIMING_DEFAULT = {
  rollback_only: ['rollback only', 'only on rollback', 'only at rollback', '只在回復', '回復時', '僅回復'],
  optional: ['optional', 'may skip', '可不跑', '不用跑', '免跑'],
  day_before: ['day before', 'day-before', '前一天'],
  before: ['before', '換程式前'],
  after: ['after', '換程式後'],
};

export const DEFAULT_BINARY_ALLOW = ['.png', '.jpg', '.jpeg', '.gif', '.ico', '.woff', '.woff2', '.ttf', '.eot', '.svg', '.pdf'];

export const PrFieldsConfig = z.object({
  section: strs(['Deployment', '部署']),
  labels: z
    .object({
      migrations: strs(['Database', 'Migrations', 'SQL']),
      config: strs(['Config', '設定檔']),
      dependencies: strs(['Depends on', '相依']),
      external: strs(['Outside the app', '網站以外']),
      acceptance: strs(['Acceptance', '驗收']),
      post_deploy: strs(['Post-deploy checks', '上線後檢查']),
    })
    .default({
      migrations: ['Database', 'Migrations', 'SQL'],
      config: ['Config', '設定檔'],
      dependencies: ['Depends on', '相依'],
      external: ['Outside the app', '網站以外'],
      acceptance: ['Acceptance', '驗收'],
      post_deploy: ['Post-deploy checks', '上線後檢查'],
    }),
  none: strs(['None', 'N/A', '無']),
  placeholder: strs(['TBD', 'TODO', '待補', '待確認']),
  /** Column header names of the Markdown table the Database field may hold (a header cell contains one of the names). */
  table: z
    .object({
      file: strs(TABLE_DEFAULT.file),
      timing: strs(TABLE_DEFAULT.timing),
      order: strs(TABLE_DEFAULT.order),
      rollback: strs(TABLE_DEFAULT.rollback),
      check: strs(TABLE_DEFAULT.check),
    })
    .default(TABLE_DEFAULT),
  /** Words of the timing column; case-insensitive. `rollback_only` and `day_before` match anywhere, the others at the start. */
  timing_words: z
    .object({
      rollback_only: strs(TIMING_DEFAULT.rollback_only),
      optional: strs(TIMING_DEFAULT.optional),
      day_before: strs(TIMING_DEFAULT.day_before),
      before: strs(TIMING_DEFAULT.before),
      after: strs(TIMING_DEFAULT.after),
    })
    .default(TIMING_DEFAULT),
});
export type PrFieldsConfig = z.infer<typeof PrFieldsConfig>;

export const PRESETS = ['node', 'python', 'dotnet', 'dotnet-webforms'] as const;
export const RULE_PACKS = ['sqlserver-2014'] as const;
export type RulePack = (typeof RULE_PACKS)[number];

export const RepoConfig = z.object({
  preset: z.enum(PRESETS).optional(),
  commands: z.object({
    install: z.string().nullable().optional(),
    build: z.string().nullable().optional(),
    test: z.string().optional(),
    test_report: z.string().nullable().optional(),
    package: z.string().nullable().optional(),
    package_output: z.string().nullable().optional(),
    start_site: z.string().nullable().optional(),
    stage_start: z.string().nullable().optional(),
    health_url: z.string().nullable().optional(),
  }),
  change_kinds: z.array(z.object({ kind: z.string(), regex: regexString })).optional(),
  config_files: z.array(z.string()).optional(),
  /** Regexes with one capture group (the config key name) that find config reads in code, such as `process\.env\.([A-Z0-9_]+)`. */
  config_read_patterns: z.array(readPattern).optional(),
  migrations: z
    .object({
      glob: z.string().optional(),
      /** Folder names under which migration files ship with a scheduled job: listed, never run in the order. */
      schedule_dirs: strs([]),
      /** Static checks against an older production database; warn only (`sqlserver-2014`). */
      rule_packs: z.array(z.enum(RULE_PACKS)).default([]),
    })
    .optional(),
  risk: z.object({ sensitive_path_regex: regexString.optional() }).optional(),
  package: z
    .object({
      /** Globs (`*` any characters, `?` one, case-insensitive, anchored at the package root) that must not appear. */
      forbidden_paths: strs([]),
      /** Globs of which at least one file must be in the package. */
      required: strs([]),
      /** Folders whose package content must equal the same folder at the target commit. */
      tree_match: strs([]),
      binary_allow: strs(DEFAULT_BINARY_ALLOW),
    })
    .optional(),
  smoke: z.object({ login_url_regex: regexString, allow_origins: z.array(z.string()) }).optional(),
  pr_fields: PrFieldsConfig.optional(),
  /** Paths matching an exclude regex are left out of the knowledge fingerprint (each PR's deploy note, for example). */
  knowledge: z
    .object({
      exclude_regex: z
        .array(regexString.refine((s) => s.length <= 200, { error: () => t('project.excludeTooLong') }))
        .max(20)
        .default([]),
    })
    .optional(),
  /** Production read-only verification: which files are pages, and the repo-relative folder they are served from. */
  prod_verify: z
    .object({
      page_extensions: z.array(z.string().regex(/^\.[A-Za-z0-9]{1,10}$/)).default([]),
      web_root: z
        .string()
        .refine((s) => !/^[\\/]/.test(s) && !/^[A-Za-z]:/.test(s) && !s.split(/[\\/]/).includes('..'), { error: () => t('project.webRootInvalid') })
        .default(''),
    })
    .optional(),
  /** Extra items for the verify checklist (`scripts/verify-checklist.template.json`). */
  delivery: z
    .object({
      checklist: z
        .array(z.object({ id: z.string().regex(SAFE_TOKEN), phase: z.enum(['immediate', 'follow-up']), how: z.string() }))
        .max(20)
        .optional(),
    })
    .optional(),
});
export type RepoConfig = z.infer<typeof RepoConfig>;

export const ProjectProfile = z.object({
  schema_version: z.literal('1.0'),
  project_id: z.string(),
  status: z.enum(['DRAFT', 'APPROVED']),
  preset: z.enum(PRESETS).optional(),
  approved_by: z.string().optional(),
  approved_at: z.string().optional(),
  platform: z.object({
    kind: z.enum(PLATFORM_KINDS),
    repo_url: z.string(),
    branch: z.string(),
    /** Replace the built-in merge-commit rules: 1 to 5 regexes, each with a `(?<pr>` group and optionally `(?<title>`. */
    merge_patterns: z.array(mergePattern).min(1).max(5).optional(),
  }),
  environments: z.array(
    z.object({
      name: z.string(),
      base_url: z.string(),
      production: z.literal(false),
      data_class: z.enum(['synthetic', 'deidentified', 'production-copy']),
      /** Names of the test databases of this environment; a package that mentions one is refused. */
      databases: z.array(z.string()).optional(),
    }),
  ),
  testing: z.object({
    environment_name: z.string(),
    evidence_max_age_hours: z.number().default(72),
    require_browser_smoke: z.boolean().default(true),
  }),
  /** Deployment targets of this project; `deploy-prep` refuses a run whose target is not listed. */
  targets: z
    .array(z.object({ target_id: z.string().regex(SAFE_TOKEN), os: z.enum(TARGET_OS), label: z.string().max(80).optional() }))
    .optional(),
  docs: z.object({ mirror_to: z.string().optional() }).optional(),
  repo_config_sha256: z.string(),
});
export type ProjectProfile = z.infer<typeof ProjectProfile>;

export const ABSENT_SHA = 'absent';
export const REPO_CONFIG_FILE = 'shipyard.config.json';

const presetsDir = (): string => path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'presets');

/** The preset file as written, before any repo config is merged over it. */
export function loadPreset(name: unknown): Record<string, unknown> {
  if (typeof name !== 'string' || !(PRESETS as readonly string[]).includes(name)) {
    fail('REPO_CONFIG_INVALID', t('project.presetUnknown', { name: String(name) }));
  }
  return JSON.parse(fs.readFileSync(path.join(presetsDir(), `${name}.json`), 'utf8')) as Record<string, unknown>;
}

const isPlain = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Objects merge key by key; arrays and scalars (including null) from `over` replace `base`. */
function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlain(v) && isPlain(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v;
  }
  return out;
}

/**
 * sha256 of `shipyard.config.json` as committed at HEAD of the clone in `dir` (not the working tree),
 * or the sentinel `absent` when HEAD has none.
 */
export function repoConfigSha(dir: string): string {
  const blob = committedRepoConfig(dir);
  return blob === null ? ABSENT_SHA : createHash('sha256').update(blob).digest('hex');
}

/**
 * The bytes of `shipyard.config.json` committed at HEAD of the clone in `dir`; null when HEAD has no such file.
 * A git failure (not a git repo, unreadable object) is REPO_CONFIG_UNREADABLE, never "absent".
 */
function committedRepoConfig(dir: string): Buffer | null {
  const opts = { cwd: dir, maxBuffer: 64 * 1024 * 1024 };
  const listed = spawnSync('git', ['ls-tree', '--name-only', 'HEAD', '--', REPO_CONFIG_FILE], opts);
  if (listed.error || listed.status !== 0) fail('REPO_CONFIG_UNREADABLE', t('project.gitListFailed', { dir: path.basename(dir) }));
  if (listed.stdout.toString('utf8').trim() === '') return null;
  const shown = spawnSync('git', ['show', `HEAD:${REPO_CONFIG_FILE}`], opts);
  if (shown.error || shown.status !== 0) fail('REPO_CONFIG_UNREADABLE', t('project.gitReadFailed', { file: REPO_CONFIG_FILE }));
  return shown.stdout;
}

/**
 * Reads `shipyard.config.json` as committed at HEAD of the clone in `dir` and merges the preset under it. A missing file is valid:
 * the result is the preset's defaults (`defaultPreset`, chosen at discover) and `sha256` is `absent`.
 * Validation runs after the merge.
 */
export function loadRepoConfig(dir: string, defaultPreset?: string): { config: RepoConfig; sha256: string } {
  const blob = committedRepoConfig(dir);
  let raw: Record<string, unknown> = {};
  if (blob !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(blob.toString('utf8').replace(/^﻿/, ''));
    } catch {
      fail('REPO_CONFIG_INVALID', t('project.configNotJson', { file: REPO_CONFIG_FILE }));
    }
    if (!isPlain(parsed)) fail('REPO_CONFIG_INVALID', t('project.configNotObject', { file: REPO_CONFIG_FILE }));
    raw = parsed;
  }
  const presetName = raw.preset ?? defaultPreset;
  const merged = presetName === undefined ? raw : deepMerge(loadPreset(presetName), raw);
  if (presetName !== undefined) merged.preset = presetName;
  if (!isPlain(merged.commands) || typeof merged.commands.test !== 'string' || merged.commands.test === '') {
    fail('REPO_CONFIG_INVALID', t('project.configTestRequired'));
  }
  const r = RepoConfig.safeParse(merged);
  if (!r.success) {
    const i = r.error.issues[0]!;
    fail('REPO_CONFIG_INVALID', `${i.path.join('.') || t('project.configRoot')}: ${i.message}`);
  }
  return { config: r.data, sha256: blob === null ? ABSENT_SHA : createHash('sha256').update(blob).digest('hex') };
}

export const profilePath = (id: string): string => path.join(projectDir(id), 'project-profile.json');
export const discoveryDir = (id: string): string => path.join(projectDir(id), 'discovery-src');

export function loadProfile(id: string): ProjectProfile | null {
  const raw = readJson<unknown>(profilePath(id));
  if (raw === null) return null;
  const r = ProjectProfile.safeParse(raw);
  if (!r.success) fail('PROFILE_INVALID', r.error.issues[0]?.message ?? t('project.profileInvalid'));
  return r.data;
}

/** What approve-profile binds: the profile file as written plus the repo config at the discovery clone. */
export function profileBinding(id: string): string {
  const draftSha = sha256File(profilePath(id));
  if (!draftSha) fail('PROFILE_NOT_FOUND', t('project.profileNotFoundId', { id }));
  if (!fs.existsSync(discoveryDir(id))) fail('DISCOVERY_NOT_FOUND', t('project.discoveryNotFound', { id }));
  return `${draftSha}|${repoConfigSha(discoveryDir(id))}`;
}
