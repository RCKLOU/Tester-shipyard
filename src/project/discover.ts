import fs from 'node:fs';
import path from 'node:path';
import { git } from '../core/git.js';
import { assertNoCredentialUrl } from '../core/redact.js';
import { fail, ShipyardError, type Result } from '../core/result.js';
import { reason, t } from '../i18n/index.js';
import { projectDir, readJson, writeJsonAtomic } from '../core/store.js';
import { inferPlatformKind, isRemoteUrl } from '../platform/index.js';
import { fingerprintAt, knowledgePath, knowledgeRules, saveDiscovered, type KnowledgeRules } from './knowledge.js';
import { PRESETS, discoveryDir, loadRepoConfig } from './profile.js';

const BRANCHES = ['main', 'master', 'develop'];
const LANG_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.java', '.cs', '.go', '.sql', '.php'];

interface Fact {
  key: string;
  value: unknown;
  source: string;
  status: 'discovered' | 'unknown';
  at: string;
}

const now = (): string => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

export async function discoverProject(id: string, repoUrl: string, branchArg: string | undefined): Promise<Result> {
  if (repoUrl.startsWith('-')) fail('INVALID_ARGUMENT', t('project.repoUrlDash'));
  try {
    assertNoCredentialUrl(repoUrl, 'source.repo_url');
  } catch (e) {
    if (!(e instanceof ShipyardError)) throw e;
    return { command: 'discover', status: 'BLOCKED', reasons: [e.message] };
  }
  const pdir = projectDir(id);
  const src = discoveryDir(id);
  fs.mkdirSync(pdir, { recursive: true });
  // Clone beside the target and swap on success, so a failed re-discover keeps the old clone.
  const fresh = `${src}.new`;
  fs.rmSync(fresh, { recursive: true, force: true });
  const clone = git([
    '-c', 'protocol.ext.allow=never',
    'clone', '--depth', '1', '--single-branch', '--no-tags',
    ...(branchArg ? ['--branch', branchArg] : []),
    '--', repoUrl, fresh,
  ]);
  if (clone.code !== 0) {
    fs.rmSync(fresh, { recursive: true, force: true });
    return { command: 'discover', status: 'BLOCKED', reasons: [reason('SOURCE_UNAVAILABLE', 'project.sourceUnavailable', { detail: clone.err })] };
  }
  fs.rmSync(src, { recursive: true, force: true });
  fs.renameSync(fresh, src);

  const head = git(['rev-parse', 'HEAD'], src).out[0] ?? '';
  const headBranch = git(['rev-parse', '--abbrev-ref', 'HEAD'], src).out[0] ?? '';
  const branch = branchArg ?? (BRANCHES.includes(headBranch) ? headBranch : '');
  const files = git(['ls-files'], src).out;

  const languages: Record<string, number> = {};
  for (const f of files) {
    const ext = path.extname(f).toLowerCase();
    if (LANG_EXT.includes(ext)) languages[ext] = (languages[ext] ?? 0) + 1;
  }
  const hasPackageJson = files.includes('package.json');
  let pkg: { scripts?: Record<string, string> } | null = null;
  if (hasPackageJson) {
    try {
      pkg = readJson<{ scripts?: Record<string, string> }>(path.join(src, 'package.json'));
    } catch {
      pkg = null; // unreadable; readiness reports PACKAGE_JSON_UNREADABLE
    }
  }
  const preset = detectPreset(files);
  const stack = preset ?? 'unknown';
  const sqlFiles = files.filter((f) => f.toLowerCase().endsWith('.sql')).length;
  const ci = files.filter(
    (f) => /^\.github\/workflows\/.+\.ya?ml$/i.test(f) || /(^|\/)azure-pipelines[^/]*\.ya?ml$/i.test(f),
  );
  const at = now();
  const fact = (key: string, value: unknown, status: Fact['status'] = 'discovered'): Fact => ({
    key,
    value,
    source: 'discovery-src',
    status,
    at,
  });
  const facts: Fact[] = [
    fact('source.repo_url', repoUrl),
    fact('source.head', head),
    fact('source.branch', branch, branch ? 'discovered' : 'unknown'),
    fact('languages', languages),
    fact('stack', stack, preset ? 'discovered' : 'unknown'),
    fact('node.test_script', pkg?.scripts?.test ?? null),
    fact('database.sql_files', sqlFiles),
    fact('ci.files', ci),
    fact('repo_config.present', files.includes('shipyard.config.json')),
  ];

  const questions: { key: string; question: string }[] = [];
  if (!branch) questions.push({ key: 'source.branch', question: t('project.questionBranch') });
  if (!preset) {
    questions.push({
      key: 'preset',
      question: t('project.questionPreset', { presets: PRESETS.join(', ') }),
    });
  }
  if (preset === 'dotnet' && !hasJunitLogger(src, files)) {
    questions.push({ key: 'commands.test', question: t('project.questionJunitLogger') });
  }
  if (preset === 'dotnet-webforms') {
    questions.push({ key: 'tools.shipyard', question: t('project.questionWebformsScripts') });
  }
  questions.push({
    key: 'environments',
    question: t('project.questionEnvironment'),
  });

  // A local path keeps 'github' (the old behaviour); a remote on an unknown host must be answered by a person.
  const platformKind: string =
    inferPlatformKind(repoUrl) ?? (isRemoteUrl(repoUrl) ? `<UNKNOWN: ${t('project.unknownPlatform')}>` : 'github');
  const draft = {
    schema_version: '1.0',
    project_id: id,
    status: 'DRAFT',
    ...(preset ? { preset } : {}),
    platform: { kind: platformKind, repo_url: repoUrl, branch: branch || `<UNKNOWN: ${t('project.unknownBranch')}>` },
    environments: [
      {
        name: `<UNKNOWN: ${t('project.unknownEnvName')}>`,
        base_url: `<UNKNOWN: ${t('project.unknownBaseUrl')}>`,
        production: false,
        data_class: 'synthetic',
      },
    ],
    testing: {
      environment_name: `<UNKNOWN: ${t('project.unknownEnvName')}>`,
      evidence_max_age_hours: 72,
      require_browser_smoke: true,
    },
    repo_config_sha256: 'pending',
    _provenance: {
      discovery: path.join(pdir, 'discovery.json'),
      note: t('project.provenanceNote'),
    },
  };
  const discoveryPath = path.join(pdir, 'discovery.json');
  const draftPath = path.join(pdir, 'profile-draft.json');
  writeJsonAtomic(discoveryPath, {
    schema_version: '1.0',
    project_id: id,
    discovered_at: at,
    root: t('project.discoveryRoot'),
    head,
    stack,
    preset,
    facts,
    questions,
  });
  writeJsonAtomic(draftPath, draft);
  const knowledge = saveDiscovered(id, head, head ? fingerprintAt(src, head, discoveryRules(src, preset ?? undefined)) : {});
  return {
    command: 'discover',
    status: 'NEED_USER',
    project_id: id,
    stack,
    preset,
    files: files.length,
    discovery: discoveryPath,
    profile_draft: draftPath,
    questions,
    knowledge_files: Object.keys(knowledge.files).length,
    needs: [t('project.discoverNeeds', { draftPath, id }), t('project.discoverNeedsKnowledge', { path: knowledgePath(id), id })],
  };
}

const PROJECT_FILE = /\.(cs|vb|fs)proj$/i;
const ROOT_PYTHON = ['pyproject.toml', 'requirements.txt', 'setup.py'];

/** The preset a repo looks like, from its tracked paths (ADR 2026-12-21 decision 3); a root package.json stays node. */
export function detectPreset(files: string[]): (typeof PRESETS)[number] | null {
  if (files.includes('package.json')) return 'node';
  const projects = files.filter((f) => PROJECT_FILE.test(f));
  if (projects.some((f) => !f.toLowerCase().endsWith('.fsproj')) && files.some((f) => f.toLowerCase().endsWith('.aspx'))) return 'dotnet-webforms';
  if (projects.length > 0 || files.some((f) => f.toLowerCase().endsWith('.sln'))) return 'dotnet';
  if (ROOT_PYTHON.some((f) => files.includes(f))) return 'python';
  return null;
}

/**
 * Whether a committed project file or Directory.Packages.props / Directory.Build.props / Directory.Build.targets of the
 * clone in `dir` references JunitXml.TestLogger; an unreadable file counts as no.
 */
export function hasJunitLogger(dir: string, files: string[]): boolean {
  return files
    .filter((f) => PROJECT_FILE.test(f) || /(^|\/)Directory\.(Packages\.props|Build\.props|Build\.targets)$/i.test(f))
    .some((f) => {
      try {
        return /JunitXml\.TestLogger/i.test(fs.readFileSync(path.join(dir, f), 'utf8'));
      } catch {
        return false;
      }
    });
}

/** Knowledge rules from the committed repo config; an unreadable config falls back to the built-in rules. */
function discoveryRules(src: string, preset: string | undefined): KnowledgeRules {
  try {
    return knowledgeRules(loadRepoConfig(src, preset).config);
  } catch (e) {
    if (e instanceof ShipyardError && ['REPO_CONFIG_INVALID', 'REPO_CONFIG_UNREADABLE'].includes(e.code)) return knowledgeRules(null);
    throw e;
  }
}
