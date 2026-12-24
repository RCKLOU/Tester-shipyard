import fs from 'node:fs';
import path from 'node:path';
import { runShell } from '../core/exec.js';
import { saveGate } from '../core/gates.js';
import { git } from '../core/git.js';
import { treeFingerprint } from '../core/hash.js';
import { protectText } from '../core/redact.js';
import { fail, ShipyardError, type CommandDef, type Result } from '../core/result.js';
import { assertNotTerminal, loadRun, type Run } from '../core/run.js';
import { setPhaseStatus, setRunState, stopPhase } from '../core/state.js';
import { appendEvent, writeJsonAtomic } from '../core/store.js';
import { chainReasons, evaluateG4, testEligibility } from '../gates/g4.js';
import { LOCAL_URL } from '../gates/g2.js';
import { reason, t } from '../i18n/index.js';
import { runRehearsal } from '../deploy/rehearsal.js';
import { extractTgz } from '../package/tgz.js';
import {
  currentFingerprint,
  MANIFEST_REL,
  packageTreeDir,
  readManifest,
  readVerify,
  TREE_REL,
  verifyPackage,
  VERIFY_REL,
  type PackageManifest,
  type PackageVerify,
} from '../package/verify.js';
import { loadRepoConfig, type RepoConfig } from '../project/profile.js';
import { loadRunKnowledge } from '../project/knowledge.js';
import { getReadiness } from '../project/readiness.js';
import { optStr, reqToken } from './acquire.js';
import { launchSite, listening, stopSiteFiles } from './prepare-env.js';

const PHASE = '05_package';
const PACKAGE_TIMEOUT_MS = 30 * 60 * 1000;

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
const at = (run: Run, rel: string): string => path.join(run.dir, ...rel.split('/'));

/** The repo config of the run's clone, or the reason it cannot be read. */
export function configOf(run: Run): { config: RepoConfig } | { reason: string } {
  try {
    return { config: loadRepoConfig(path.join(run.dir, 'source'), run.project.preset).config };
  } catch (e) {
    if (e instanceof ShipyardError) return { reason: `${e.code}: ${e.message}` };
    throw e;
  }
}

function listFiles(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isDirectory()) out.push(...listFiles(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

/** The first path under `dir` that is neither a regular file nor a folder (a symlink, junction or device), or null. */
function firstLink(dir: string, rel = ''): string | null {
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel === '' ? e.name : `${rel}/${e.name}`;
    if (e.isSymbolicLink() || (!e.isFile() && !e.isDirectory())) return r;
    if (e.isDirectory()) {
      const inner = firstLink(dir, r);
      if (inner !== null) return inner;
    }
  }
  return null;
}

export const packageCommand: CommandDef = {
  name: 'package',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const source = path.join(run.dir, 'source');
    if (!fs.existsSync(source)) fail('SOURCE_MISSING', t('package.sourceMissing'));
    const target = run.task.target_sha;
    if (!target) fail('TARGET_NOT_LOCKED', t('package.targetNotLocked'));
    if (git(['rev-parse', 'HEAD'], source).out[0] !== target) fail('SOURCE_MOVED', t('package.sourceMoved'));
    setRunState(run.dir, 'RUNNING', 'package', PHASE);
    const stop = (status: 'NEED_USER' | 'BLOCKED', reasons: string[]): Result => stopPhase(run, PHASE, status, reasons, 'package');

    const chain = chainReasons(run);
    if (chain.length > 0) return stop('BLOCKED', chain);
    const eligible = testEligibility(run);
    if (eligible !== '') return stop('BLOCKED', [reason('NO_TEST_PASS', 'package.noTestPass', { eligible })]);
    const ready = getReadiness(run.task.project_id, 'package');
    if (ready.block.length > 0) return stop('BLOCKED', ready.block);
    if (ready.need.length > 0) return stop('NEED_USER', ready.need);
    // Only the run layer is read (ADR 10); a run acquired by an older build has none and is UNKNOWN.
    const warnings: string[] = [];
    const loaded = loadRunKnowledge(run);
    // A check taken at another commit says nothing about this build.
    const rk = loaded !== null && loaded.target_sha === target ? loaded : null;
    if (rk === null || rk.status === 'UNKNOWN') {
      warnings.push(reason('KNOWLEDGE_UNKNOWN', 'package.knowledgeUnknown', { why: rk?.unknown_reason ?? 'KNOWLEDGE_NOT_CHECKED' }));
    } else if (rk.status === 'DRIFT' && rk.categories.includes('build')) {
      return stop('NEED_USER', [
        reason('KNOWLEDGE_DRIFT', 'package.knowledgeDrift', {
          categories: rk.categories.join(', '),
          paths: rk.changes.slice(0, 5).map((c) => c.path).join(', '),
          projectId: run.task.project_id,
          runId: run.task.run_id,
        }),
      ]);
    } else if (rk.status === 'DRIFT') {
      warnings.push(reason('KNOWLEDGE_DRIFT', 'package.knowledgeOtherDrift', { categories: rk.categories.join(', ') }));
    }
    const cfg = configOf(run);
    if ('reason' in cfg) return stop('BLOCKED', [cfg.reason]);
    const command = cfg.config.commands.package;
    if (!command) return stop('NEED_USER', [reason('BUILD_PROFILE_MISSING', 'package.buildProfileMissing')]);

    // A staged site runs from artifacts/site; it is stopped (identity checked) before that folder is deleted.
    if (stopSiteFiles(run) === 'changed') return stop('BLOCKED', [reason('SITE_PROCESS_CHANGED', 'package.siteProcessChanged')]);
    // A new build replaces everything that judged the previous one.
    const out = at(run, 'artifacts/package');
    for (const rel of ['artifacts/package', TREE_REL, MANIFEST_REL, VERIFY_REL, 'artifacts/site', 'evidence/gates/G4.json']) fs.rmSync(at(run, rel), { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    const log = at(run, 'artifacts/package.log');
    fs.rmSync(log, { force: true });
    const r = await runShell(command, { cwd: source, vars: { out }, logFile: log, timeoutMs: PACKAGE_TIMEOUT_MS });
    if (r.code !== 0 || r.timedOut) {
      const what = r.timedOut ? t('package.timedOut', { minutes: PACKAGE_TIMEOUT_MS / 60000 }) : t('package.exited', { exit: String(r.code) });
      return stop('BLOCKED', [reason('PACKAGE_FAILED', 'package.buildFailed', { what, tail: r.tail.join(' | ') })]);
    }

    const tree = packageTreeDir(run);
    const archives = listFiles(out).filter((f) => /\.(tgz|tar\.gz)$/i.test(f));
    try {
      if (archives.length > 0) for (const f of archives) extractTgz(path.join(out, ...f.split('/')), tree);
      else {
        const link = firstLink(out);
        if (link !== null) fail('PACKAGE_ARCHIVE_INVALID', t('package.linkInOutput', { link }));
        fs.cpSync(out, tree, { recursive: true });
      }
    } catch (e) {
      fs.rmSync(tree, { recursive: true, force: true });
      if (e instanceof ShipyardError) return stop('BLOCKED', [`${e.code}: ${e.message}`]);
      throw e;
    }
    const { files, fingerprint } = treeFingerprint(tree, []);
    if (files.length === 0) return stop('BLOCKED', [reason('PACKAGE_EMPTY', 'package.empty', { out: '{{out}}' })]);

    const manifest: PackageManifest = { files, fingerprint, target_sha: target, baseline_sha: run.task.baseline_sha ?? '', created_at: now() };
    writeJsonAtomic(at(run, MANIFEST_REL), manifest);
    appendEvent(run.dir, 'package-built', { files: files.length, fingerprint });
    setRunState(run.dir, 'RUNNING', t('state.builtVerifyNext'), PHASE);
    return {
      command: 'package',
      status: 'PASS',
      files: files.length,
      fingerprint,
      tree: TREE_REL,
      ...(warnings.length > 0 ? { warnings } : {}),
      next: 'verify-package',
    };
  },
};

export const verifyPackageCommand: CommandDef = {
  name: 'verify-package',
  tier: 'system',
  options: { 'run-id': { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const manifest = readManifest(run);
    if (manifest === null) fail('PACKAGE_MISSING', t('package.packageMissing'));
    setRunState(run.dir, 'RUNNING', 'verify-package', PHASE);
    const cfg = configOf(run);
    if ('reason' in cfg) return stopPhase(run, PHASE, 'BLOCKED', [cfg.reason], 'verify-package');

    const v = verifyPackage(run, cfg.config, manifest);
    const rec: PackageVerify = { ...v, reasons: v.reasons.map(protectText), notices: v.notices.map(protectText), checked_at: now() };
    writeJsonAtomic(at(run, VERIFY_REL), rec);
    appendEvent(run.dir, 'package-verified', { status: rec.status, reasons: rec.reasons.length });
    if (rec.status === 'BLOCKED') {
      return { ...stopPhase(run, PHASE, 'BLOCKED', rec.reasons.slice(0, 20), 'verify-package'), unscanned_binaries: rec.unscanned_binaries };
    }
    return {
      command: 'verify-package',
      status: 'PASS',
      files: manifest.files.length,
      unscanned_binaries: rec.unscanned_binaries,
      next: t('package.verifyNext'),
    };
  },
};

export const stageSiteCommand: CommandDef = {
  name: 'stage-site',
  tier: 'system',
  options: { 'run-id': { type: 'string' }, port: { type: 'string' } },
  run: async (a) => {
    const run = loadRun(reqToken(a, 'run-id'));
    assertNotTerminal(run);
    const blocked = (why: string): Result => ({ command: 'stage-site', status: 'BLOCKED', reasons: [protectText(why)] });
    const manifest = readManifest(run);
    const verify = readVerify(run);
    if (manifest === null || verify === null || verify.status !== 'PASS' || verify.fingerprint !== manifest.fingerprint) {
      return blocked(reason('PACKAGE_NOT_VERIFIED', 'package.notVerified'));
    }
    if (currentFingerprint(run) !== manifest.fingerprint) return blocked(reason('PACKAGE_HASH_MISMATCH', 'package.hashMismatch'));

    const given = optStr(a, 'port');
    let port: number;
    if (given !== undefined) port = /^\d+$/.test(given) ? Number(given) : NaN;
    else {
      const env = run.project.environments.find((e) => e.name === run.task.environment_name);
      port = Number(new URL(env?.base_url ?? 'http://localhost').port);
    }
    if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('INVALID_ARGUMENT', t('package.portInvalid'));

    const cfg = configOf(run);
    if ('reason' in cfg) return blocked(cfg.reason);
    const command = cfg.config.commands.stage_start;
    if (!command) return blocked(reason('STAGE_START_NOT_CONFIGURED', 'package.stageStartNotConfigured'));
    let healthPath = '/';
    if (cfg.config.commands.health_url) {
      if (!LOCAL_URL.test(cfg.config.commands.health_url)) return blocked(reason('ENVIRONMENT_NOT_LOCAL', 'package.healthUrlNotLocal'));
      const u = new URL(cfg.config.commands.health_url);
      healthPath = `${u.pathname}${u.search}`;
    }

    if (stopSiteFiles(run) === 'changed') return blocked(reason('SITE_PROCESS_CHANGED', 'package.siteProcessChangedStage'));
    if (await listening(port)) return blocked(reason('PORT_IN_USE', 'package.portInUse', { port }));

    const site = at(run, 'artifacts/site');
    fs.rmSync(site, { recursive: true, force: true });
    fs.cpSync(packageTreeDir(run), site, { recursive: true });
    const url = `http://localhost:${port}${healthPath}`;
    const r = await launchSite(run, { command, cwd: site, port, health: url, vars: { site_dir: site, port: String(port) } });
    if ('reason' in r) return blocked(r.reason);
    appendEvent(run.dir, 'staged-site', { port, fingerprint: manifest.fingerprint });
    const siteUrl = `http://localhost:${port}/`;
    const rehearsal = await runRehearsal(run, siteUrl, site);
    if (rehearsal.status === 'FAILED') {
      stopSiteFiles(run);
      appendEvent(run.dir, 'rehearsal-failed', { fingerprint: manifest.fingerprint });
      return blocked(rehearsal.reason ?? 'RUNBOOK_REHEARSAL_FAILED');
    }
    if (rehearsal.status === 'PASS') appendEvent(run.dir, 'rehearsal-passed', { fingerprint: manifest.fingerprint });
    return {
      command: 'stage-site',
      status: 'PASS',
      url: siteUrl,
      port,
      package_sha256: manifest.fingerprint,
      site_dir: 'artifacts/site',
      rehearsal: rehearsal.status,
      ...(rehearsal.reason ? { warnings: [rehearsal.reason] } : {}),
    };
  },
};

/** `gate --gate G4`: judges the verified package, ends the staged site on PASS and moves a package-mode run to PACKAGE_VERIFIED. */
export function judgePackage(run: Run): Result {
  setRunState(run.dir, 'RUNNING', t('state.gateG4'), PHASE);
  const v = evaluateG4(run);
  if (v.reasons.length > 0) {
    saveGate(run, 'G4', 'BLOCKED', v.reasons, { notes: v.notes });
    return { ...stopPhase(run, PHASE, 'BLOCKED', v.reasons, 'gate'), gate: 'G4', notes: v.notes };
  }
  saveGate(run, 'G4', 'PASS', [], { notes: v.notes, fingerprint: readManifest(run)?.fingerprint ?? '' });
  setPhaseStatus(run.dir, PHASE, 'PASS', t('state.g4Passed'));
  const site = stopSiteFiles(run);
  if (run.task.mode === 'package') setRunState(run.dir, 'PACKAGE_VERIFIED', t('state.g4Passed'), PHASE);
  return { command: 'gate', gate: 'G4', status: 'PASS', reasons: [], notes: v.notes, site_stopped: site === 'stopped' };
}

export const packageCommands: CommandDef[] = [packageCommand, verifyPackageCommand, stageSiteCommand];
