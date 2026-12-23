import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runMain } from '../../src/cli.js';
import { loadRun } from '../../src/core/run.js';
import { beginCall, catalogs, currentLocale, resolveLocale } from '../../src/i18n/index.js';
import { discover, json, makeNodeRepo, tmp, validDraft, writeDraft } from '../helpers/project.js';

const CJK = /[一-鿿]/;
const ENV_KEYS = ['LC_ALL', 'LC_MESSAGES', 'LANG', 'SHIPYARD_LANG'] as const;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});
function clearEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}
const errorText = async (...args: string[]) => String(json((await runMain(args)).stdout).error);

describe('locale resolution', () => {
  test('resolveLocale maps zh-* to zh-TW and anything else to en', () => {
    clearEnv();
    process.env.LANG = 'zh_TW.UTF-8';
    expect(resolveLocale()).toBe('zh-TW');
    process.env.LANG = 'zh_CN';
    expect(resolveLocale()).toBe('zh-TW');
    process.env.LANG = 'en_US.UTF-8';
    expect(resolveLocale()).toBe('en');
    process.env.LANG = 'fr_FR';
    expect(resolveLocale()).toBe('en');
    process.env.SHIPYARD_LANG = 'en';
    expect(resolveLocale('zh-TW')).toBe('zh-TW');
    process.env.SHIPYARD_LANG = 'zh-TW';
    process.env.LANG = 'en_US';
    expect(resolveLocale()).toBe('zh-TW');
  });

  test('LC_ALL beats LC_MESSAGES beats LANG; empty values are skipped', () => {
    clearEnv();
    process.env.LANG = 'zh_TW';
    process.env.LC_MESSAGES = 'en_US';
    expect(resolveLocale()).toBe('en');
    process.env.LC_ALL = 'zh_TW';
    expect(resolveLocale()).toBe('zh-TW');
    process.env.LC_ALL = '';
    expect(resolveLocale()).toBe('en');
  });

  test('with nothing set it falls back to Intl and stays a valid locale', () => {
    clearEnv();
    expect(['en', 'zh-TW']).toContain(resolveLocale());
  });

  test('the suite runs in en whatever the OS locale', () => {
    expect(savedEnv.SHIPYARD_LANG).toBe('en');
  });
});

describe('--lang', () => {
  test('an unknown --lang is INVALID_ARGUMENT', async () => {
    const r = json((await runMain(['version', '--lang', 'fr'])).stdout);
    expect(r.status).toBe('ERROR');
    expect(r.code).toBe('INVALID_ARGUMENT');
  });

  test('--lang without a value is INVALID_ARGUMENT', async () => {
    const r = json((await runMain(['version', '--lang'])).stdout);
    expect(r.code).toBe('INVALID_ARGUMENT');
  });

  test('--lang is accepted by every command, in both forms', async () => {
    expect(json((await runMain(['version', '--lang', 'zh-TW'])).stdout).status).not.toBe('ERROR');
    expect(json((await runMain(['version', '--lang=zh-TW'])).stdout).status).not.toBe('ERROR');
  });

  test('locale does not leak between runMain calls', async () => {
    expect(await errorText('nope', '--lang', 'zh-TW')).toMatch(CJK);
    const en = await errorText('nope');
    expect(en).toMatch(/^UNKNOWN_COMMAND: /);
    expect(en).not.toMatch(CJK);
    expect(en).toBe('UNKNOWN_COMMAND: nope');
  });

  test('parse errors keep the reason code and Node detail', async () => {
    const e = await errorText('version', '--bogus', '--lang', 'zh-TW');
    expect(e).toMatch(/^INVALID_ARGUMENT: /);
    expect(e).toMatch(CJK);
  });
});

describe('catalogs', () => {
  test('every key has the same placeholders in both locales', () => {
    const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();
    for (const c of catalogs) {
      expect(Object.keys(c.zhTW).sort()).toEqual(Object.keys(c.en).sort());
      for (const k of Object.keys(c.en)) expect(ph(c.zhTW[k]!), `${c.name}:${k}`).toEqual(ph(c.en[k]!));
    }
  });

  test('no key appears in two catalogs', () => {
    const seen = new Set<string>();
    for (const c of catalogs)
      for (const k of Object.keys(c.en)) {
        expect(seen.has(k), k).toBe(false);
        seen.add(k);
      }
  });

  test('zh-TW text is Chinese and en text is not', () => {
    const SAME_IN_BOTH = new Set<string>([]);
    for (const c of catalogs)
      for (const k of Object.keys(c.en)) {
        expect(c.en[k], `en ${k}`).not.toMatch(CJK);
        if (!SAME_IN_BOTH.has(k)) expect(c.zhTW[k], `zh ${k}`).toMatch(CJK);
      }
  });
});

describe('run locale', () => {
  let home: string;
  let work: string;
  let repo: string;
  const savedHome = process.env.SHIPYARD_HOME;
  beforeEach(async () => {
    home = tmp('shipyard-i18n-home-');
    work = tmp('shipyard-i18n-work-');
    process.env.SHIPYARD_HOME = home;
    repo = makeNodeRepo(path.join(work, 'repo')).dir;
    await discover('demo', repo);
    await runMain(['init', '--project-id', 'demo', '--draft', writeDraft(work, validDraft(repo))]);
    const pf = path.join(home, 'projects', 'demo', 'project-profile.json');
    const p = JSON.parse(fs.readFileSync(pf, 'utf8'));
    fs.writeFileSync(
      pf,
      JSON.stringify({ ...p, status: 'APPROVED', approved_by: 'Alice', repo_config_sha256: 'absent' }, null, 2),
    );
  });
  afterEach(() => {
    if (savedHome === undefined) delete process.env.SHIPYARD_HOME;
    else process.env.SHIPYARD_HOME = savedHome;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  test('new stores the process locale; a run without locale reads as en', async () => {
    const r = json((await runMain(['new', '--project-id', 'demo', '--mode', 'test', '--lang', 'zh-TW'])).stdout);
    expect(r.status).toBe('DONE');
    const id = r.run_id as string;
    const file = path.join(home, 'runs', 'demo', id, 'task-profile.json');
    const task = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(task.locale).toBe('zh-TW');

    delete process.env.SHIPYARD_LANG;
    beginCall();
    loadRun(id);
    expect(currentLocale()).toBe('zh-TW');

    delete task.locale;
    fs.writeFileSync(file, JSON.stringify(task, null, 2));
    beginCall();
    loadRun(id);
    expect(currentLocale()).toBe('en');
  });

  test('an explicit SHIPYARD_LANG or --lang is not overridden by the run', async () => {
    const r = json((await runMain(['new', '--project-id', 'demo', '--mode', 'test', '--lang', 'zh-TW'])).stdout);
    const id = r.run_id as string;
    process.env.SHIPYARD_LANG = 'en';
    beginCall();
    loadRun(id);
    expect(currentLocale()).toBe('en');
    delete process.env.SHIPYARD_LANG;
    beginCall('en');
    loadRun(id);
    expect(currentLocale()).toBe('en');
  });
});
