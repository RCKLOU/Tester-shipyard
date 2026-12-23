import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { killTree, logTail, processStart, protectLogFile, runShell } from '../core/exec.js';
import { gateValid, saveGate } from '../core/gates.js';
import { cleanApproverName, CONTROL_CHARS, DECISIONS } from '../core/human.js';
import { enterLock, exitLock } from '../core/locks.js';
import { assertSafeToken, protectText } from '../core/redact.js';
import { fail, ShipyardError, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, type Run } from '../core/run.js';
import { setPhaseStatus, setRunState, stopPhase } from '../core/state.js';
import { appendEvent, readJson, writeJsonAtomic } from '../core/store.js';
import { evaluateG2, LOCAL_URL } from '../gates/g2.js';
import { t, t as tr, reason } from '../i18n/index.js';
import { loadRepoConfig } from '../project/profile.js';
import { optStr, reqToken } from './acquire.js';
import { analysisConfirmed } from './analyze.js';
import { roleByName } from '../analyze/migration-table.js';
import { testPlanConfirmed } from './smoke-plan.js';

const PHASE = '03_prepare_env';
const STEP_TIMEOUT_MS = 10 * 60 * 1000;
const SITE_WAIT_MS = 60 * 1000;
const POLL_MS = 500;

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const artifact = (run: Run, name: string): string => path.join(run.dir, 'artifacts', name);

// ---------------------------------------------------------------- the test site

interface SiteFile {
  pid: number;
  port: number;
  started_at: string;
  cwd: string;
  /** OS-reported start time of `pid`, so a reused pid is never killed. */
  started_at_os: string;
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** True when something accepts connections on the port (IPv4 or IPv6 loopback). */
export async function listening(port: number): Promise<boolean> {
  const tryHost = (host: string): Promise<boolean> =>
    new Promise((resolve) => {
      const s = net.connect({ port, host });
      s.setTimeout(1000, () => {
        s.destroy();
        resolve(false);
      });
      s.once('connect', () => {
        s.destroy();
        resolve(true);
      });
      s.once('error', () => resolve(false));
    });
  return (await tryHost('127.0.0.1')) || (await tryHost('::1'));
}

/** Any HTTP answer counts, including redirects and error statuses: the site is up. */
async function answers(url: string): Promise<boolean> {
  try {
    await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
    return true;
  } catch {
    return false;
  }
}

/** Removes the site record, its port lock and masks its log. */
function releaseSite(run: Run, site: Partial<SiteFile>): void {
  if (Number.isInteger(site.port)) exitLock(`port-${site.port}`, run.task.run_id);
  fs.rmSync(artifact(run, 'site.json'), { force: true });
  protectLogFile(artifact(run, 'test-site.log'));
  appendEvent(run.dir, 'test-site-stopped', { pid: site.pid ?? '' });
}

/**
 * Stops the recorded site. 'none': nothing recorded. 'stopped': killed, or already gone. 'changed': the pid now belongs
 * to another process (or its identity cannot be read), so nothing is killed and site.json stays.
 */
export function stopSiteFiles(run: Run): 'none' | 'stopped' | 'changed' {
  const site = readJson<Partial<SiteFile>>(artifact(run, 'site.json'));
  if (!site) return 'none';
  const pid = site.pid;
  if (Number.isInteger(pid) && (pid as number) > 0) {
    const now = processStart(pid as number);
    if (now !== 'gone') {
      if (now === 'unknown' || !site.started_at_os || now !== site.started_at_os) return 'changed';
      killTree(pid as number);
    }
  }
  releaseSite(run, site);
  return 'stopped';
}

// ---------------------------------------------------------------- prepare-env

function stop(run: Run, status: 'NEED_USER' | 'BLOCKED', reasons: string[]): Result {
  saveGate(run, 'G2', status, reasons);
  return stopPhase(run, PHASE, status, reasons, 'prepare-env');
}

export const prepareEnvCommand: CommandDef = {
  name: 'prepare-env',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, 'start-site': { type: 'boolean' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const t = run.task;
    setRunState(run.dir, 'RUNNING', 'prepare-env', PHASE);

    const g1 = gateValid(run, 'G1');
    if (!g1.valid) return stop(run, 'BLOCKED', [tr('env.g1NotPassed', { detail: g1.reason })]);
    if (!analysisConfirmed(run)) {
      return stop(run, 'NEED_USER', [reason('ANALYSIS_NOT_CONFIRMED', 'env.analysisNotConfirmed')]);
    }
    if (!testPlanConfirmed(run)) {
      return stop(run, 'NEED_USER', [reason('TEST_PLAN_NOT_CONFIRMED', 'env.testPlanNotConfirmed')]);
    }
    const env = evaluateG2({ environment: t.environment_name, environments: run.project.environments });
    if (!env.ok) return stop(run, 'BLOCKED', [env.reason]);

    const lockName = `env-${t.environment_name}`;
    const lock = enterLock(lockName, t.run_id);
    if (!lock.acquired) {
      return stop(run, 'BLOCKED', [reason('RESOURCE_LOCKED', 'env.envLocked', { environment: t.environment_name, owner: String(lock.owner) })]);
    }

    const analysis = readJson<unknown>(path.join(run.dir, 'scope', 'change-analysis.json'));
    if (!analysis) return stop(run, 'BLOCKED', [reason('ANALYSIS_MISSING', 'env.analysisMissing')]);

    let partial: string[] = [];
    if (t.db_change || t.config_change) {
      const ev = readJson<{ status?: string; target_sha?: string; partial?: unknown }>(path.join(run.dir, 'evidence', 'env-update.json'));
      if (!ev || ev.status !== 'PASS' || ev.target_sha !== t.target_sha) {
        return stop(run, 'NEED_USER', [
          reason('ENV_UPDATE_PENDING', 'env.envUpdatePending', { runId: t.run_id }),
        ]);
      }
      partial = Array.isArray(ev.partial) ? ev.partial.map(String) : [];
    }

    const source = path.join(run.dir, 'source');
    let config;
    try {
      config = loadRepoConfig(source, run.project.preset).config;
    } catch (e) {
      if (e instanceof ShipyardError) return stop(run, 'BLOCKED', [`${e.code}: ${e.message}`]);
      throw e;
    }

    // The site is built from the run's clone, so it is the target commit by construction.
    for (const step of ['install', 'build'] as const) {
      const cmd = config.commands[step];
      if (!cmd) continue;
      const log = artifact(run, `${step}.log`);
      fs.rmSync(log, { force: true });
      const r = await runShell(cmd, { cwd: source, logFile: log, timeoutMs: STEP_TIMEOUT_MS });
      if (r.code !== 0 || r.timedOut) {
        const tail = r.tail.join(' | ');
        const msg = r.timedOut
          ? reason('BUILD_FAILED', 'env.buildTimedOut', { step, minutes: STEP_TIMEOUT_MS / 60000, tail })
          : reason('BUILD_FAILED', 'env.buildExited', { step, code: String(r.code), tail });
        return stop(run, 'BLOCKED', [msg]);
      }
    }

    let site: { url: string; port: number } | undefined;
    if (a['start-site']) {
      const started = await startSite(run, source, env.baseUrl, config.commands.start_site, config.commands.health_url);
      if ('reason' in started) return stop(run, 'BLOCKED', [started.reason]);
      site = started;
    }

    writeJsonAtomic(path.join(run.dir, 'testing', 'testing-env.json'), {
      environment: t.environment_name,
      depth: t.test_depth,
      repo_path: source,
      base_url: env.baseUrl,
      site_started: site !== undefined,
      scope_prs: (t.testing_scope?.prs ?? []).map(String),
      commit_range: t.testing_scope?.commit_range ?? '',
      external_evidence_manifest: path.join(run.dir, 'evidence', 'external-evidence-manifest.json'),
      at: now(),
    });
    saveGate(run, 'G2', 'PASS', [], { environment: t.environment_name, lock: lockName, env_update_partial: partial, site_started: site !== undefined });
    setPhaseStatus(run.dir, PHASE, 'PASS', `environment=${t.environment_name}`);
    const result: Result = { command: 'prepare-env', status: 'PASS', environment: t.environment_name, env_update_partial: partial };
    if (site) result.site = site;
    return result;
  },
};

/** Starts `commands.start_site` detached on the base_url port and waits for it to answer. */
async function startSite(
  run: Run,
  source: string,
  baseUrl: string,
  command: string | null | undefined,
  healthUrl: string | null | undefined,
): Promise<{ url: string; port: number } | { reason: string }> {
  if (!command) return { reason: reason('START_SITE_NOT_CONFIGURED', 'env.startSiteNotConfigured') };
  const health = healthUrl || baseUrl;
  if (!LOCAL_URL.test(health)) return { reason: reason('ENVIRONMENT_NOT_LOCAL', 'env.healthNotLocal') };
  // A site this run started earlier is restarted, not mistaken for a foreign listener.
  if (stopSiteFiles(run) === 'changed') return { reason: reason('SITE_PROCESS_CHANGED', 'env.sitePidChangedRecorded') };
  const u = new URL(baseUrl);
  const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
  if (await listening(port)) {
    return { reason: reason('PORT_IN_USE', 'env.portInUse', { port }) };
  }
  const r = await launchSite(run, { command, cwd: source, port, health });
  return 'reason' in r ? r : { url: baseUrl, port };
}

/**
 * Takes the port lock, starts `command` detached in `cwd` with PORT set and waits until `health` answers.
 * The caller has checked that nothing listens on the port. On failure nothing is left running or locked.
 */
export async function launchSite(
  run: Run,
  o: { command: string; cwd: string; port: number; health: string; vars?: Record<string, string> },
): Promise<{ ok: true } | { reason: string }> {
  const { port, health } = o;
  const portLock = enterLock(`port-${port}`, run.task.run_id);
  if (!portLock.acquired) return { reason: reason('RESOURCE_LOCKED', 'env.portLocked', { port, owner: String(portLock.owner) }) };

  const log = artifact(run, 'test-site.log');
  fs.rmSync(log, { force: true });
  const r = await runShell(o.command, { cwd: o.cwd, env: { PORT: String(port) }, vars: o.vars, logFile: log, detached: true });
  const pid = r.pid;
  if (!pid) {
    exitLock(`port-${port}`, run.task.run_id);
    return { reason: reason('SITE_START_FAILED', 'env.siteNotStarted') };
  }
  const startedOs = processStart(pid);
  const site: SiteFile = { pid, port, started_at: now(), cwd: o.cwd, started_at_os: startedOs === 'gone' || startedOs === 'unknown' ? '' : startedOs };
  writeJsonAtomic(artifact(run, 'site.json'), site);

  const deadline = Date.now() + SITE_WAIT_MS;
  for (;;) {
    if (await answers(health)) {
      appendEvent(run.dir, 'test-site-started', { port, pid });
      return { ok: true };
    }
    if (!alive(pid) || Date.now() >= deadline) break;
    await sleep(POLL_MS);
  }
  const exited = !alive(pid);
  killTree(pid); // this process was started just now, so its identity is certain
  releaseSite(run, site);
  const tail = logTail(log).join(' | ');
  return {
    reason: exited
      ? reason('SITE_START_FAILED', 'env.siteExited', { health, tail })
      : reason('SITE_START_FAILED', 'env.siteNoAnswer', { seconds: SITE_WAIT_MS / 1000, health, tail }),
  };
}

// ---------------------------------------------------------------- env-update-check

interface ConfigRow {
  parse_failed?: boolean;
  added?: string[];
  removed?: string[];
}

export const envUpdateCheckCommand: CommandDef = {
  name: 'env-update-check',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, path: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const file = optStr(a, 'path');
    if (!file) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'path' }));
    let report: unknown = null;
    try {
      report = readJson<unknown>(file);
    } catch {
      /* reported below */
    }
    if (!isObj(report)) {
      return {
        command: 'env-update-check',
        status: 'BLOCKED',
        reasons: [reason('RESULT_FILE_UNREADABLE', 'env.resultFileUnreadable', { file: path.basename(file) })],
      };
    }
    const reasons: string[] = [];
    const partial: string[] = [];
    if (!fs.existsSync(path.join(run.dir, 'approvals', 'test-env-update-any.json'))) {
      reasons.push(t('env.noEnvUpdateApproval'));
    }

    const analysis = readJson<{ migrations?: { path: string; deleted?: boolean; role?: string }[]; configs?: ConfigRow[] }>(
      path.join(run.dir, 'scope', 'change-analysis.json'),
    );
    if (!analysis) {
      return { command: 'env-update-check', status: 'BLOCKED', reasons: [reason('ANALYSIS_MISSING', 'env.analysisMissing')] };
    }
    const rows = (Array.isArray(report.sql) ? report.sql : []).filter(isObj);
    for (const m of analysis.migrations ?? []) {
      if (m.deleted) continue;
      // The plan role from analyze (PR table) wins; the file-name rule applies only when analyze wrote none.
      const role = m.role ?? roleByName(m.path.split('/').pop() ?? m.path);
      const row = rows.find((r) => r.path === m.path);
      if (role === 'rollback') {
        if (row && row.result !== 'NOT_RUN') {
          reasons.push(t('env.sqlRollbackRun', { path: m.path }));
        }
        continue;
      }
      if (role === 'conflict') {
        reasons.push(reason('SQL_ROLE_CONFLICT', 'env.sqlRoleConflict', { path: m.path }));
        continue;
      }
      if ((role === 'optional' || role === 'schedule') && (!row || row.result === 'NOT_RUN')) continue;
      if (!row) {
        reasons.push(t('env.sqlNotReported', { path: m.path }));
        continue;
      }
      const why = typeof row.reason === 'string' ? row.reason.trim() : '';
      if (row.result === 'PARTIAL' && role === 'check') reasons.push(t('env.sqlPostCheckPartial', { path: m.path }));
      else if (row.result === 'PARTIAL' && why === '') reasons.push(t('env.sqlPartialNoReason', { path: m.path }));
      else if (row.result === 'PARTIAL') partial.push(`${m.path}: ${protectText(why)}`);
      else if (row.result !== 'PASS' || row.exit_code !== 0) reasons.push(t('env.sqlFailed', { path: m.path }));
      if (row.problem_count !== undefined && row.problem_count !== 0) {
        reasons.push(t('env.sqlProblemCount', { count: String(row.problem_count), path: m.path }));
      }
    }

    // Only key names are compared; the report carries names, never values.
    const keys = Array.isArray(report.config_keys_reported)
      ? [...new Set(report.config_keys_reported.filter((k): k is string => typeof k === 'string').map(protectText))].sort()
      : null;
    if (run.task.config_change) {
      if (keys === null) reasons.push(t('env.configKeysMissing'));
      else {
        for (const c of (analysis.configs ?? []).filter((x) => !x.parse_failed)) {
          for (const k of c.added ?? []) if (!keys.includes(k)) reasons.push(t('env.configKeyMissing', { key: k }));
          for (const k of c.removed ?? []) if (keys.includes(k)) reasons.push(t('env.configKeyRemove', { key: k }));
        }
      }
    }

    const status = reasons.length === 0 ? 'PASS' : 'BLOCKED';
    const out = {
      status,
      target_sha: run.task.target_sha,
      reasons: reasons.map(protectText),
      partial,
      checked_at: now(),
      reported_by: typeof report.reported_by === 'string' ? protectText(report.reported_by) : '',
      config_keys_reported: keys ?? [],
    };
    writeJsonAtomic(path.join(run.dir, 'evidence', 'env-update.json'), out);
    appendEvent(run.dir, 'env-update-checked', { status, reasons: reasons.length });
    return { command: 'env-update-check', status, reasons: out.reasons, partial, config_keys_reported: out.config_keys_reported };
  },
};

// ---------------------------------------------------------------- stop-site

export const stopSiteCommand: CommandDef = {
  name: 'stop-site',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    const r = stopSiteFiles(run);
    if (r === 'changed') {
      return { command: 'stop-site', status: 'BLOCKED', reasons: [reason('SITE_PROCESS_CHANGED', 'env.sitePidChangedStop')] };
    }
    return { command: 'stop-site', status: 'DONE', stopped: r === 'stopped' };
  },
};

// ---------------------------------------------------------------- record-approval

/** Actions this command records directly (general tier, spec 5.1a). */
const RECORDED = ['test-env-update', 'standalone-override'];
const MAX_VALID_HOURS = 24 * 365;

export const recordApprovalCommand: CommandDef = {
  name: 'record-approval',
  tier: 'general',
  options: {
    'run-id': { type: 'string' },
    action: { type: 'string' },
    'approved-by': { type: 'string' },
    'target-id': { type: 'string' },
    'valid-hours': { type: 'string' },
    reason: { type: 'string' },
  },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const action = optStr(a, 'action');
    if (!action) fail('INVALID_ARGUMENT', t('core.argRequired', { name: 'action' }));
    if (DECISIONS[`record-approval:${action}`]?.tier === 'formal') {
      // Formal actions are never recorded by this command, with or without a TTY.
      return {
        command: 'record-approval',
        status: 'BLOCKED',
        reasons: ['HUMAN_TTY_REQUIRED'],
        needs: [t('env.formalDecision', { action })],
      };
    }
    if (!RECORDED.includes(action)) fail('INVALID_ARGUMENT', t('env.actionOneOf', { actions: RECORDED.join(', ') }));
    const by = optStr(a, 'approved-by');
    if (!by) fail('INVALID_ARGUMENT', t('analyze.approvedByRequired', { command: 'record-approval' }));
    const approvedBy = cleanApproverName(by);
    const target = optStr(a, 'target-id') ?? 'any';
    assertSafeToken(target, '--target-id');
    const hoursText = optStr(a, 'valid-hours') ?? '24';
    const hours = Number(hoursText);
    if (!/^\d+$/.test(hoursText) || hours < 1 || hours > MAX_VALID_HOURS) {
      fail('INVALID_ARGUMENT', t('env.validHours', { max: MAX_VALID_HOURS }));
    }
    const why = optStr(a, 'reason') ?? '';
    if (why.length > 500 || CONTROL_CHARS.test(why)) fail('INVALID_ARGUMENT', t('env.reasonInvalid'));

    const at = Date.now();
    const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    const manifest = readJson<{ zip?: { sha256?: string } }>(artifact(run, 'package-manifest.json'));
    const record = {
      run_id: run.task.run_id,
      action,
      target_id: target,
      package_sha256: manifest?.zip?.sha256 ?? '',
      delivery_fingerprint: '',
      approved_by: approvedBy,
      approved_at: iso(at),
      expires_at: iso(at + hours * 3600 * 1000),
      note: protectText(why),
    };
    writeJsonAtomic(path.join(run.dir, 'approvals', `${action}-${target}.json`), record);
    appendEvent(run.dir, 'approval', { action, target, by: approvedBy });
    return { command: 'record-approval', status: 'DONE', action, target_id: target, expires_at: record.expires_at };
  },
};

export const prepareEnvCommands: CommandDef[] = [prepareEnvCommand, envUpdateCheckCommand, stopSiteCommand, recordApprovalCommand];
