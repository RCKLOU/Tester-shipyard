import { t } from '../i18n/index.js';
import { fail } from './result.js';

const URL_USERINFO = /(https?:\/\/)[^/@\s]+@/gi;
const KEY_VALUE_SECRET =
  /((?:password|pwd|accountkey|sharedaccesskey|token|secret)\s*[=:]\s*)[^;"'\s]+/gi;

/** Mask URL userinfo and key=value secrets. */
export function protectText(s: string): string {
  if (!s) return '';
  return s.replace(URL_USERINFO, '$1***@').replace(KEY_VALUE_SECRET, '$1***');
}

/** protectText on every string inside objects/arrays; other values unchanged. */
export function protectDeep<T>(v: T): T {
  if (typeof v === 'string') return protectText(v) as T;
  if (Array.isArray(v)) return v.map(protectDeep) as T;
  if (v !== null && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, protectDeep(x)])) as T;
  }
  return v;
}

export const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function assertSafeToken(v: string, name: string): void {
  if (typeof v !== 'string' || v.trim() === '' || !SAFE_TOKEN.test(v)) {
    fail('INVALID_ARGUMENT', t('core.tokenPattern', { name, pattern: SAFE_TOKEN.source }));
  }
}

export const CODE_EXTENSIONS = ['.js', '.ts', '.cs', '.vb', '.map', '.mjs', '.jsx', '.tsx'];

const SECRET_PATTERNS: { id: string; noncode: boolean; re: RegExp }[] = [
  { id: 'private-key', noncode: false, re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/i },
  {
    id: 'conn-string-password',
    noncode: false,
    re: /(data source|server|user id|uid|initial catalog)\s*=[^;"'\r\n]*;[^"'\r\n]*\b(password|pwd)\s*=\s*[^;"'\s<>{}]{3,}/i,
  },
  { id: 'conn-password', noncode: true, re: /\b(password|pwd)\s*=\s*[^;"'\s<>{}]{3,}/i },
  {
    id: 'config-secret-value',
    noncode: false,
    re: /key\s*=\s*"[^"]*(password|passwd|pwd|secret|apikey|api_key|token)[^"]*"\s+value\s*=\s*"[^"]{3,}"/i,
  },
  {
    id: 'storage-key',
    noncode: false,
    re: /(AccountKey|SharedAccessKey)\s*=\s*[A-Za-z0-9+/=]{20,}/i,
  },
  {
    id: 'bearer-token',
    noncode: false,
    re: /\bAuthorization\s*:\s*(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/i,
  },
  { id: 'url-credential', noncode: false, re: /https?:\/\/[^/\s:@]+:[^/\s@]+@/i },
];

/** Return ids of matching secret patterns; with `code`, noncode-only patterns are skipped. */
export function findSecrets(text: string, opts: { code?: boolean } = {}): string[] {
  return SECRET_PATTERNS.filter((p) => !(opts.code && p.noncode) && p.re.test(text)).map((p) => p.id);
}

const SCP_STYLE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?!\/\/)/;

/**
 * Rejects URLs that carry credentials. Any password is refused; a username is refused on http(s).
 * `ssh://git@host/x.git` and scp-style `git@host:owner/repo.git` are allowed. The message never echoes the URL.
 */
export function assertNoCredentialUrl(url: string, name: string): void {
  if (SCP_STYLE.test(url)) return;
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) return;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    fail('INVALID_ARGUMENT', t('core.invalidUrl', { name }));
  }
  if (u.password || (u.username && /^https?:$/i.test(u.protocol))) {
    fail('INVALID_ARGUMENT', t('core.urlCredentials', { name }));
  }
}
