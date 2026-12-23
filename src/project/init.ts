import fs from 'node:fs';
import path from 'node:path';
import { assertNoCredentialUrl, findSecrets, protectText } from '../core/redact.js';
import { fail, ShipyardError, type Result } from '../core/result.js';
import { projectDir, writeJsonAtomic } from '../core/store.js';
import { PLATFORM_KINDS } from '../platform/types.js';
import { t } from '../i18n/index.js';
import { PRESETS, ProjectProfile, profilePath } from './profile.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function checkUrl(reasons: string[], url: string, name: string): void {
  try {
    assertNoCredentialUrl(url, name);
  } catch (e) {
    if (!(e instanceof ShipyardError)) throw e;
    reasons.push(e.message);
  }
}

const isStr = (v: unknown): v is string => typeof v === 'string';
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

function stamp(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function initProject(id: string, draftFile: string): Result {
  let raw: string;
  try {
    raw = fs.readFileSync(draftFile, 'utf8').replace(/^﻿/, '');
  } catch {
    fail('PROFILE_UNREADABLE', t('core.profileUnreadable', { path: draftFile }));
  }
  let draft: Record<string, unknown>;
  try {
    draft = obj(JSON.parse(raw));
  } catch {
    fail('PROFILE_UNREADABLE', t('project.draftNotJson', { path: draftFile }));
  }

  const reasons: string[] = [];
  for (const sid of findSecrets(raw)) {
    reasons.push(t('project.draftSecret', { id: sid }));
  }
  const unknowns = [...new Set(raw.match(/<UNKNOWN[^>]*>/g) ?? [])];
  if (unknowns.length) reasons.push(t('project.draftUnknowns', { list: unknowns.join('; ') }));

  const platform = obj(draft.platform);
  const repoUrl = isStr(platform.repo_url) ? platform.repo_url : '';
  if (!repoUrl) reasons.push(t('project.repoUrlRequired'));
  else checkUrl(reasons, repoUrl, 'platform.repo_url');
  if (isStr(platform.kind) && !platform.kind.startsWith('<UNKNOWN') && !(PLATFORM_KINDS as readonly string[]).includes(platform.kind)) {
    reasons.push(t('project.platformKindInvalid', { kinds: PLATFORM_KINDS.join(', ') }));
  }
  if (!isStr(platform.branch) || !platform.branch) reasons.push(t('project.branchRequired'));

  if (draft.preset !== undefined && !(PRESETS as readonly string[]).includes(String(draft.preset))) {
    reasons.push(t('project.presetUnsupported', { preset: protectText(String(draft.preset)), known: PRESETS.join(', ') }));
  }

  const envs = Array.isArray(draft.environments) ? draft.environments.map(obj) : [];
  if (envs.length === 0) reasons.push(t('project.envsRequired'));
  for (const e of envs) {
    const name = protectText(String(e.name ?? ''));
    if (e.production !== false) {
      reasons.push(t('project.envProduction', { name }));
    }
    const url = String(e.base_url ?? '');
    checkUrl(reasons, url, t('project.envBaseUrlLabel', { name }));
    let host = '';
    let hasUserinfo = false;
    try {
      const u = new URL(url);
      host = u.hostname;
      hasUserinfo = Boolean(u.username || u.password);
    } catch {
      /* host stays empty */
    }
    if (!LOCAL_HOSTS.has(host)) {
      reasons.push(t('project.envNotLocalhost', { name, url: protectText(url) }));
    } else if (hasUserinfo) reasons.push(t('project.envUserinfo', { name }));
  }
  const testing = obj(draft.testing);
  if (!envs.some((e) => e.name === testing.environment_name)) {
    reasons.push(t('project.testingEnvMissing', { name: protectText(String(testing.environment_name ?? '')) }));
  }
  const mirror = obj(draft.docs).mirror_to;
  if (isStr(mirror) && mirror !== '' && !path.isAbsolute(mirror)) {
    reasons.push(t('project.mirrorNotAbsolute', { path: protectText(mirror) }));
  }

  let profile: ProjectProfile | undefined;
  if (reasons.length === 0) {
    const candidate: Record<string, unknown> = {
      ...draft,
      schema_version: '1.0',
      project_id: id,
      status: 'DRAFT',
      repo_config_sha256: 'pending',
    };
    delete candidate.approved_by;
    delete candidate.approved_at;
    const r = ProjectProfile.safeParse(candidate);
    if (r.success) profile = r.data;
    else for (const i of r.error.issues) reasons.push(`profile.${i.path.join('.')}: ${i.message}`);
  }
  if (!profile) return { command: 'init', status: 'BLOCKED', reasons };

  const target = profilePath(id);
  if (fs.existsSync(target)) {
    fs.copyFileSync(target, path.join(projectDir(id), `project-profile.${stamp(new Date())}.bak.json`));
  }
  writeJsonAtomic(target, profile);
  return {
    command: 'init',
    status: 'NEED_USER',
    project_id: id,
    profile: target,
    needs: [`shipyard-oss request approve-profile --project-id ${id}`],
  };
}
