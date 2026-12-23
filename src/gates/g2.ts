import { reason } from '../i18n/index.js';
import type { ProjectProfile } from '../project/profile.js';

/** `localhost`, `127.0.0.1` or `[::1]`, optional port, then a path or the end. */
export const LOCAL_URL = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

export type G2Verdict = { ok: false; reason: string } | { ok: true; reason: ''; baseUrl: string };

/** G2 environment checks (REF3 1.1 checks 4 and 5): the environment exists, is not production and answers on localhost. */
export function evaluateG2(i: { environment: string; environments: ProjectProfile['environments'] }): G2Verdict {
  const env = i.environments.find((e) => e.name === i.environment);
  const p = { environment: i.environment };
  if (!env) return { ok: false, reason: reason('ENVIRONMENT_INVALID', 'env.g2Missing', p) };
  if ((env.production as boolean) !== false) {
    return { ok: false, reason: reason('ENVIRONMENT_INVALID', 'env.g2Production', p) };
  }
  if (!LOCAL_URL.test(env.base_url)) {
    return { ok: false, reason: reason('ENVIRONMENT_NOT_LOCAL', 'env.g2NotLocal', p) };
  }
  return { ok: true, reason: '', baseUrl: env.base_url };
}
