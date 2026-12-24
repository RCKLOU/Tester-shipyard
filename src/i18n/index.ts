import { en as analyzeEn, zhTW as analyzeZh } from './catalog/analyze.js';
import { en as coreEn, zhTW as coreZh } from './catalog/core.js';
import { en as deployEn, zhTW as deployZh } from './catalog/deploy.js';
import { en as envEn, zhTW as envZh } from './catalog/env.js';
import { en as packageEn, zhTW as packageZh } from './catalog/package.js';
import { en as projectEn, zhTW as projectZh } from './catalog/project.js';
import { en as testEn, zhTW as testZh } from './catalog/test.js';

export type Locale = 'en' | 'zh-TW';

// Later tasks: add one import above, one entry here, and one `keyof typeof <x>En` to MessageKey.
export type MessageKey = keyof typeof coreEn | keyof typeof projectEn | keyof typeof analyzeEn | keyof typeof envEn | keyof typeof testEn | keyof typeof packageEn | keyof typeof deployEn;

export const catalogs: { name: string; en: Record<string, string>; zhTW: Record<string, string> }[] = [
  { name: 'core', en: coreEn, zhTW: coreZh },
  { name: 'project', en: projectEn, zhTW: projectZh },
  { name: 'analyze', en: analyzeEn, zhTW: analyzeZh },
  { name: 'env', en: envEn, zhTW: envZh },
  { name: 'test', en: testEn, zhTW: testZh },
  { name: 'package', en: packageEn, zhTW: packageZh },
  { name: 'deploy', en: deployEn, zhTW: deployZh },
];

const merged: Record<Locale, Record<string, string>> = { en: {}, 'zh-TW': {} };
for (const c of catalogs) {
  Object.assign(merged.en, c.en);
  Object.assign(merged['zh-TW'], c.zhTW);
}

let processLocale: Locale = 'en';
let explicit = false;

export const LOCALES: readonly Locale[] = ['en', 'zh-TW'];

export function isLocale(v: string): v is Locale {
  return (LOCALES as readonly string[]).includes(v);
}

function fromTag(tag: string): Locale {
  return /^zh/i.test(tag) ? 'zh-TW' : 'en';
}

function osLocale(): Locale {
  for (const k of ['LC_ALL', 'LC_MESSAGES', 'LANG']) {
    const v = process.env[k];
    if (v) return fromTag(v);
  }
  try {
    return fromTag(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return 'en';
  }
}

/** --lang > SHIPYARD_LANG > OS locale. (The run's stored locale is applied later by useRunLocale.) */
export function resolveLocale(flag?: string): Locale {
  if (flag) return fromTag(flag);
  const env = process.env.SHIPYARD_LANG;
  if (env) return fromTag(env);
  return osLocale();
}

export function beginCall(flag?: string): void {
  processLocale = resolveLocale(flag);
  explicit = Boolean(flag) || Boolean(process.env.SHIPYARD_LANG);
}

export function useRunLocale(l: Locale | undefined): void {
  if (!explicit) processLocale = l ?? 'en';
}

export function currentLocale(): Locale {
  return processLocale;
}

export function t(key: MessageKey, params?: Record<string, string | number>, locale: Locale = currentLocale()): string {
  const text = merged[locale][key] ?? key;
  return text.replace(/\{(\w+)\}/g, (m, name: string) => (params && name in params ? String(params[name]) : m));
}

export function reason(code: string, key: MessageKey, params?: Record<string, string | number>): string {
  return `${code}: ${t(key, params)}`;
}
