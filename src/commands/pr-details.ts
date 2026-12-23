import fs from 'node:fs';
import path from 'node:path';
import { assertSafeToken, findSecrets, protectText } from '../core/redact.js';
import { fail, type Args, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, type Run } from '../core/run.js';
import { appendEvent, writeJsonAtomic } from '../core/store.js';
import { reason, t } from '../i18n/index.js';
import { adapterFor } from '../platform/index.js';
import type { PrDetails, PrSource } from '../platform/types.js';

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

/** A PR row as stored in `scope/pr-details.json`. There are no author or reviewer fields. */
export interface PrDetailsRow {
  pr: string;
  title: string;
  state: string;
  body: string;
  base: string;
  merged_at: string | null;
  source: PrSource;
}

/** `scope/pr-details.json`. */
export interface PrDetailsFile {
  imported_at: string;
  prs: PrDetailsRow[];
  missing_prs: string[];
  prs_without_description: string[];
  not_in_scope: string[];
}

/** One row of an input file or of a `gh` answer, before normalization. */
interface RawRow {
  pr: unknown;
  title?: unknown;
  state?: unknown;
  body?: unknown;
  base?: unknown;
  merged_at?: unknown;
}

function reqToken(a: Args, k: string): string {
  const v = a[k];
  if (typeof v !== 'string' || v === '') fail('INVALID_ARGUMENT', t('core.argRequired', { name: k }));
  assertSafeToken(v, `--${k}`);
  return v;
}

/** `945` and `"945"` become `PR945`; `PR945` stays; anything else is kept as given and is out of scope. */
function normalizePr(pr: unknown): string {
  const s = String(pr);
  return /^\d+$/.test(s) ? `PR${s}` : s;
}

/** An id that is safe to echo in a result: short and made of id characters, else a placeholder. */
const echoId = (s: string): string => (/^[A-Za-z0-9#_-]{1,20}$/.test(s) ? s : '<invalid>');

const text = (v: unknown): string => protectText(typeof v === 'string' ? v : v == null ? '' : String(v));

function scopePrs(run: Run): string[] | null {
  const prs = run.task.delivery_scope?.prs;
  return prs ? prs.map(String) : null;
}

const scopeMissing = (command: string): Result => ({
  command,
  status: 'BLOCKED',
  reasons: [reason('SCOPE_NOT_ACQUIRED', 'analyze.scopeNotAcquired')],
});

/**
 * Checks the rows against the delivery scope and writes `scope/pr-details.json`.
 * A secret-like row rejects everything and writes nothing. PR text is data: it is stored, never echoed into the result or events.
 */
function store(run: Run, command: string, rows: RawRow[], source: PrSource, raw: string): Result {
  const found = findSecrets(raw);
  if (found.length > 0) {
    return {
      command,
      status: 'BLOCKED',
      reasons: [reason('SECRET_LIKE', 'analyze.secretLike', { found: found.join(', ') })],
    };
  }
  const scope = scopePrs(run);
  if (!scope) return scopeMissing(command);
  const inScope = new Set(scope);
  const accepted: PrDetailsRow[] = [];
  const notInScope: string[] = [];
  for (const r of rows) {
    const pr = normalizePr(r.pr);
    if (!inScope.has(pr)) {
      notInScope.push(echoId(pr));
      continue;
    }
    accepted.push({
      pr,
      title: text(r.title),
      state: text(r.state),
      body: text(r.body),
      base: text(r.base),
      merged_at: typeof r.merged_at === 'string' && r.merged_at !== '' ? r.merged_at : null,
      source,
    });
  }
  const have = new Set(accepted.map((p) => p.pr));
  const missing = scope.filter((p) => !have.has(p));
  const noDescription = [...new Set(accepted.filter((p) => p.body.trim() === '').map((p) => p.pr))];
  const file: PrDetailsFile = {
    imported_at: now(),
    prs: accepted,
    missing_prs: missing,
    prs_without_description: noDescription,
    not_in_scope: notInScope,
  };
  writeJsonAtomic(path.join(run.dir, 'scope', 'pr-details.json'), file);
  appendEvent(run.dir, 'pr-details', { source, imported: accepted.length, not_in_scope: notInScope.length });
  const base = {
    command,
    imported: accepted.length,
    missing_prs: missing,
    prs_without_description: noDescription,
    not_in_scope: notInScope,
  };
  if (notInScope.length > 0) {
    return {
      ...base,
      status: 'BLOCKED',
      reasons: [reason('PR_NOT_IN_SCOPE', 'analyze.prNotInScope', { list: notInScope.join(', ') })],
    };
  }
  return { ...base, status: 'PASS', next: 'analyze' };
}

export const importPrDetailsCommand: CommandDef = {
  name: 'import-pr-details',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, path: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const file = a.path;
    if (typeof file !== 'string' || file === '') fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'path' }));
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      fail('FILE_NOT_FOUND', t('analyze.fileUnreadable', { file: path.basename(file) }));
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.replace(/^﻿/, ''));
    } catch {
      fail('INVALID_JSON', t('analyze.fileNotJson', { file: path.basename(file) }));
    }
    const prs = (parsed as { prs?: unknown } | null)?.prs;
    if (!Array.isArray(prs) || prs.some((r) => r === null || typeof r !== 'object' || !['string', 'number'].includes(typeof (r as RawRow).pr))) {
      fail('INVALID_JSON', t('analyze.prDetailsShape'));
    }
    // A file is always a manual import, whatever source a row claims.
    return store(run, 'import-pr-details', prs as RawRow[], 'manual', raw);
  },
};

/** True when the run was acquired from a pull/merge request (`scope/source.json` selection kind). */
function isPreMerge(run: Run): boolean {
  try {
    const src = JSON.parse(fs.readFileSync(path.join(run.dir, 'scope', 'source.json'), 'utf8')) as { selection?: { kind?: unknown } };
    return src.selection?.kind === 'pull-request';
  } catch {
    return false;
  }
}

export const fetchPrDetailsCommand: CommandDef = {
  name: 'fetch-pr-details',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const scope = scopePrs(run);
    if (!scope) return scopeMissing('fetch-pr-details');
    const adapter = adapterFor(run.project.platform);
    const src = path.join(run.dir, 'source');
    const cwd = fs.existsSync(path.join(src, '.git')) ? src : run.dir;
    const got: PrDetails[] = [];
    const unavailable: string[] = [];
    for (const pr of scope) {
      const n = Number(/^PR(\d+)$/.exec(pr)?.[1]);
      const d = Number.isInteger(n) ? await adapter.fetchPrDetails(n, cwd) : { unavailable: adapter.cli.unavailable };
      if ('unavailable' in d) unavailable.push(echoId(pr));
      else got.push(d);
    }
    if (unavailable.length > 0) {
      return {
        command: 'fetch-pr-details',
        status: 'NEED_USER',
        reasons: [reason('PR_DETAILS_UNAVAILABLE', 'analyze.prDetailsUnavailable', { cli: adapter.cli.source, list: unavailable.join(', ') })],
        needs: [t(adapter.cli.needsKey)],
      };
    }
    if (isPreMerge(run)) {
      const wrong = got.find((d) => d.base !== '' && d.base !== run.project.platform.branch);
      if (wrong) {
        return {
          command: 'fetch-pr-details',
          status: 'BLOCKED',
          reasons: [reason('PR_TARGETS_OTHER_BRANCH', 'analyze.prTargetsOtherBranch', { pr: wrong.pr, branch: run.project.platform.branch })],
        };
      }
    }
    const rows: RawRow[] = got.map((d) => ({ ...d, merged_at: d.merged_at }));
    return store(run, 'fetch-pr-details', rows, adapter.cli.source, JSON.stringify(rows));
  },
};

export const prDetailsCommands: CommandDef[] = [fetchPrDetailsCommand, importPrDetailsCommand];
