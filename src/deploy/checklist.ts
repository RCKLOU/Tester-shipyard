import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { findSecrets } from '../core/redact.js';
import type { Run } from '../core/run.js';
import { deliveryDir } from './delivery.js';

/** Checks every verification must show as PASS; presets add more in M3c. */
export const REQUIRED_POSITIVE: readonly string[] = ['version-identity', 'site-available'];

export interface ChecklistCheck {
  ok: boolean;
  reasons: string[];
  failed: string[];
  pendingNow: string[];
  pendingLater: string[];
  sha256: string;
  /** Offending item ids per reason code. */
  details: Record<string, string[]>;
  /** The exact bytes that were hashed and parsed; the caller saves these, never re-reads the path. */
  bytes: Buffer | null;
}

interface Item {
  id?: unknown;
  phase?: unknown;
  verdict?: unknown;
  evidence?: unknown;
  reason?: unknown;
}

const VERDICTS = ['PASS', 'FAIL', 'NOT_APPLICABLE', 'PENDING'];
const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

function parse(raw: string): { run_id?: unknown; items?: unknown } | null {
  try {
    const o: unknown = JSON.parse(raw);
    return o !== null && typeof o === 'object' && !Array.isArray(o) ? (o as { run_id?: unknown; items?: unknown }) : null;
  } catch {
    return null;
  }
}

/**
 * Rules of the verification checklist. The phase of an item comes from the template, not from the filled file.
 * `allPass` is the rollback rule: every item must be PASS with evidence.
 * `template` is the template file to check against; the default is the delivery's verify-checklist template.
 * A FAIL item under an id the template does not list still counts as failed.
 * `ok` means no reason: FAIL items and open follow-up items are reported but are not reasons by themselves.
 */
export function checkChecklist(run: Run, file: string, opts: { allPass: boolean; template?: string }): ChecklistCheck {
  const out: ChecklistCheck = { ok: false, reasons: [], failed: [], pendingNow: [], pendingLater: [], sha256: '', details: {}, bytes: null };
  const add = (code: string, id?: string): void => {
    if (!out.reasons.includes(code)) out.reasons.push(code);
    if (id !== undefined) (out.details[code] ??= []).push(id);
  };
  let buf: Buffer;
  try {
    buf = fs.readFileSync(file);
  } catch {
    add('CHECKLIST_INVALID');
    return out;
  }
  out.bytes = buf;
  out.sha256 = createHash('sha256').update(buf).digest('hex');
  const raw = buf.toString('utf8');
  if (findSecrets(raw).length > 0) {
    add('CHECKLIST_SECRET_FOUND');
    return out;
  }
  const filled = parse(raw);
  const template = parse(
    (() => {
      try {
        return fs.readFileSync(opts.template ?? path.join(deliveryDir(run), 'scripts', 'verify-checklist.template.json'), 'utf8');
      } catch {
        return '';
      }
    })(),
  );
  if (!filled || !template || filled.run_id !== run.task.run_id || !Array.isArray(filled.items) || !Array.isArray(template.items)) {
    add('CHECKLIST_INVALID');
    return out;
  }
  const byId = new Map<string, Item>();
  for (const it of filled.items as Item[]) if (it && typeof it === 'object' && typeof it.id === 'string') byId.set(it.id, it);
  for (const tpl of template.items as Item[]) {
    const id = String(tpl.id);
    const it = byId.get(id);
    if (!it) {
      add('CHECKLIST_INCOMPLETE', id);
      continue;
    }
    if (typeof it.verdict !== 'string' || !VERDICTS.includes(it.verdict)) {
      add('CHECKLIST_INVALID', id);
      continue;
    }
    if (it.verdict === 'PASS') {
      if (text(it.evidence) === '') add('EVIDENCE_MISSING', id);
    } else if (it.verdict === 'NOT_APPLICABLE') {
      if (opts.allPass || REQUIRED_POSITIVE.includes(id) || text(it.reason) === '') add('NOT_APPLICABLE_REFUSED', id);
    } else if (it.verdict === 'FAIL') {
      out.failed.push(id);
      if (opts.allPass) add('CHECKLIST_NOT_ALL_PASS', id);
    } else if (tpl.phase === 'follow-up') {
      out.pendingLater.push(id);
      if (opts.allPass) add('CHECKLIST_NOT_ALL_PASS', id);
    } else {
      out.pendingNow.push(id);
    }
  }
  const known = new Set((template.items as Item[]).map((i) => String(i.id)));
  for (const [id, it] of byId) {
    if (known.has(id) || it.verdict !== 'FAIL') continue;
    out.failed.push(id);
    if (opts.allPass) add('CHECKLIST_NOT_ALL_PASS', id);
  }
  // The rollback rule needs the required positive checks present, even when the template lacked them.
  if (opts.allPass) {
    for (const id of REQUIRED_POSITIVE) {
      if (!byId.has(id) && !(out.details.CHECKLIST_INCOMPLETE ?? []).includes(id)) add('CHECKLIST_INCOMPLETE', id);
    }
  }
  if (out.pendingNow.length > 0 && (opts.allPass || out.failed.length === 0)) {
    add('IMMEDIATE_CHECKS_OPEN');
    out.details.IMMEDIATE_CHECKS_OPEN = [...out.pendingNow];
  }
  out.ok = out.reasons.length === 0;
  return out;
}
