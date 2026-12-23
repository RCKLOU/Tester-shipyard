import fs from 'node:fs';
import path from 'node:path';
import { ShipyardError, type Result } from '../core/result.js';
import { readJson } from '../core/store.js';
import { reason, t } from '../i18n/index.js';
import { isConfirmed, loadKnowledge, type ProjectKnowledge } from './knowledge.js';
import { git } from '../core/git.js';
import { hasJunitLogger } from './discover.js';
import { discoveryDir, loadPreset, loadProfile, loadRepoConfig, type RepoConfig } from './profile.js';

export const MODES = ['prepare', 'test', 'package', 'deploy', 'full', 'recover'] as const;
export type Mode = (typeof MODES)[number];

const NEEDS_TEST_ENV: Mode[] = ['test', 'package', 'deploy', 'full'];
const NEEDS_REPO_CONFIG: Mode[] = ['test', 'package', 'deploy', 'full'];

export interface Warning {
  code: string;
  hint: string;
}

const WARNS_KNOWLEDGE: Mode[] = ['package', 'deploy', 'full', 'recover'];

/** Reports what is missing before a run of `mode` can start. No runbook rules yet; knowledge only warns (ADR 12). */
export function getReadiness(id: string, mode: Mode): { need: string[]; block: string[]; warnings: Warning[] } {
  const need: string[] = [];
  const block: string[] = [];
  const warnings: Warning[] = [];
  const profile = loadProfile(id);
  if (!profile) {
    return { need: [reason('READINESS_PROFILE', 'readiness.notRegistered')], block, warnings };
  }
  if (profile.status !== 'APPROVED') need.push(reason('READINESS_PROFILE', 'readiness.notApproved'));

  if (NEEDS_TEST_ENV.includes(mode)) {
    const env = profile.environments.find((e) => e.name === profile.testing.environment_name);
    if (!env) {
      need.push(reason('READINESS_TEST_ENV', 'readiness.testEnv'));
    }
  }

  if (NEEDS_REPO_CONFIG.includes(mode)) {
    const dir = discoveryDir(id);
    let config: RepoConfig | undefined;
    if (!fs.existsSync(dir)) {
      need.push(reason('READINESS_DISCOVERY', 'readiness.noDiscovery'));
    } else {
      try {
        config = loadRepoConfig(dir, profile.preset).config;
      } catch (e) {
        if (!(e instanceof ShipyardError) || !['REPO_CONFIG_INVALID', 'REPO_CONFIG_UNREADABLE'].includes(e.code)) throw e;
        block.push(`${e.code}: ${e.message}`);
      }
    }
    if (config && mode !== 'package') {
      const junit = junitCheck(config, dir);
      if (junit === 'unreadable') {
        warnings.push({
          code: 'PACKAGE_JSON_UNREADABLE',
          hint: t('readiness.packageJsonUnreadable'),
        });
      } else if (junit === 'missing') {
        warnings.push({
          code: 'JUNIT_REPORT_NOT_CONFIGURED',
          hint: t('readiness.junitMissing', { report: String(config.commands.test_report) }),
        });
      } else if (junit === 'logger-missing') {
        warnings.push({ code: 'JUNIT_REPORT_NOT_CONFIGURED', hint: t('project.questionJunitLogger') });
      }
    }
    if (config) {
      const missing = missingPresetScripts(config, dir);
      if (missing.length > 0) {
        warnings.push({ code: 'PRESET_SCRIPTS_MISSING', hint: t('readiness.presetScriptsMissing', { file: missing.join(', ') }) });
      }
    }
  }

  if (WARNS_KNOWLEDGE.includes(mode)) {
    let k: ProjectKnowledge | null = null;
    let readable = true;
    try {
      k = loadKnowledge(id);
    } catch (e) {
      if (!(e instanceof ShipyardError) || e.code !== 'KNOWLEDGE_INVALID') throw e;
      readable = false;
    }
    if (readable && k === null) warnings.push({ code: 'KNOWLEDGE_MISSING', hint: t('readiness.knowledgeMissing') });
    else if (!isConfirmed(k)) warnings.push({ code: 'KNOWLEDGE_NOT_CONFIRMED', hint: t('readiness.knowledgeNotConfirmed') });
  }
  return { need, block, warnings };
}

/** The preset's own value of `commands.<key>` (null when there is no preset or no such key). */
function presetCommand(config: RepoConfig, key: 'test' | 'package' | 'start_site'): string | null {
  if (!config.preset) return null;
  return ((loadPreset(config.preset).commands as Record<string, string | null> | undefined)?.[key]) ?? null;
}

/**
 * dotnet-webforms runs scripts the user copies into tools/shipyard/; lists the ones a default command needs but HEAD
 * of the clone lacks (the repo config is read from HEAD too). Every mode with a repo config runs 03/04, package
 * included unless it reuses a test run, so all three count.
 */
function missingPresetScripts(config: RepoConfig, dir: string): string[] {
  if (config.preset !== 'dotnet-webforms') return [];
  const needed = (['package', 'test', 'start_site'] as const)
    .filter((k) => config.commands[k] === presetCommand(config, k))
    .map((k) => (k === 'start_site' ? 'site.ps1' : `${k}.ps1`));
  return needed.filter((f) => git(['cat-file', '-e', `HEAD:tools/shipyard/${f}`], dir).code !== 0);
}

/**
 * Heuristic: node preset, default `npm test`, and the package.json test script never mentions junit;
 * dotnet preset, default test command, and no project file references JunitXml.TestLogger.
 */
function junitCheck(config: RepoConfig, dir: string): 'ok' | 'missing' | 'unreadable' | 'logger-missing' {
  if (config.preset === 'dotnet' && config.commands.test === presetCommand(config, 'test')) {
    return hasJunitLogger(dir, git(['ls-files'], dir).out) ? 'ok' : 'logger-missing';
  }
  if (config.preset !== 'node' || !config.commands.test_report || config.commands.test !== 'npm test') return 'ok';
  const file = path.join(dir, 'package.json');
  if (!fs.existsSync(file)) return 'ok';
  let pkg: { scripts?: Record<string, string> } | null;
  try {
    pkg = readJson<{ scripts?: Record<string, string> }>(file);
  } catch {
    return 'unreadable';
  }
  return /junit/i.test(pkg?.scripts?.test ?? '') ? 'ok' : 'missing';
}

export function readinessResult(id: string, mode: Mode): Result {
  const { need, block, warnings } = getReadiness(id, mode);
  const status = block.length ? 'BLOCKED' : need.length ? 'NEED_USER' : 'PASS';
  return { command: 'readiness', status, project_id: id, mode, needs: need, blocked: block, warnings };
}
