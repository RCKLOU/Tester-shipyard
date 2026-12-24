/**
 * Rule packs: static checks of SQL against an older production database. Ported from 1.4.0 `shipyard_delivery.ps1`
 * (`Sql2014Rules`, `Remove-SqlComments`, `Get-Sql2014Issues`, `Get-EmbeddedSqlIssues`). A pattern check, not a parser:
 * a SQL string built from several pieces can be missed. Warn only; nothing here blocks a run.
 *
 * Known difference from .NET: JS `\b` without the `u` flag is ASCII-only, so a keyword right after a Chinese
 * character is still found (.NET would not).
 */
import type { RulePack } from '../project/profile.js';

/**
 * SQL features newer than SQL Server 2014 (compatibility level 120), plus Enterprise features 2014 Standard lacks.
 * Same names, order and patterns as the legacy list; results are listed in this order.
 */
export const SQL2014_RULES: readonly (readonly [name: string, re: RegExp])[] = [
  ['STRING_AGG', /\bSTRING_AGG\s*\(/i],
  ['TRIM', /(?<![A-Za-z_])TRIM\s*\(/i],
  ['CONCAT_WS', /\bCONCAT_WS\s*\(/i],
  ['TRANSLATE', /\bTRANSLATE\s*\(/i],
  ['STRING_SPLIT', /\bSTRING_SPLIT\s*\(/i],
  ['CREATE OR ALTER', /\bCREATE\s+OR\s+ALTER\b/i],
  [
    'DROP IF EXISTS',
    /\bDROP\s+(TABLE|PROCEDURE|PROC|VIEW|FUNCTION|INDEX|TRIGGER|SCHEMA|SEQUENCE|SYNONYM|TYPE|COLUMN|CONSTRAINT|DATABASE|USER|ROLE|ASSEMBLY|DEFAULT|RULE)\s+IF\s+EXISTS\b/i,
  ],
  ['FOR JSON', /\bFOR\s+JSON\b/i],
  ['STRING_ESCAPE', /\bSTRING_ESCAPE\s*\(/i],
  ['COMPRESS/DECOMPRESS', /\b(DE)?COMPRESS\s*\(/i],
  ['SESSION_CONTEXT', /\b(SESSION_CONTEXT|sp_set_session_context)\b/i],
  ['ONLINE = ON (Standard)', /\bONLINE\s*=\s*ON\b/i],
  ['DATA_COMPRESSION (Standard)', /\bDATA_COMPRESSION\s*=\s*(PAGE|ROW)\b/i],
  ['COLUMNSTORE (Standard)', /\bCOLUMNSTORE\b/i],
  ['MEMORY_OPTIMIZED (Standard)', /\bMEMORY_OPTIMIZED\b/i],
  ['JSON functions', /\b(OPENJSON|JSON_VALUE|JSON_QUERY|JSON_MODIFY|ISJSON)\s*\(/i],
  ['DATEDIFF_BIG', /\bDATEDIFF_BIG\s*\(/i],
  ['AT TIME ZONE', /\bAT\s+TIME\s+ZONE\b/i],
  ['GREATEST/LEAST', /\b(GREATEST|LEAST)\s*\(/i],
  ['APPROX_COUNT_DISTINCT', /\bAPPROX_COUNT_DISTINCT\s*\(/i],
  ['SYSTEM_VERSIONING', /\bSYSTEM_VERSIONING\b/i],
  ['DATABASE SCOPED CONFIGURATION', /\bDATABASE\s+SCOPED\s+CONFIGURATION\b/i],
  ['DATETRUNC/DATE_BUCKET', /\b(DATETRUNC|DATE_BUCKET)\s*\(/i],
  ['GENERATE_SERIES', /\bGENERATE_SERIES\s*\(/i],
  ['WINDOW clause', /\bWINDOW\s+\w+\s+AS\s*\(/i],
];

/** A literal that reads like SQL keeps its content: dynamic SQL (`EXEC('...')`, `sp_executesql N'...'`) lives inside it. */
const SQL_LIKE = /\b(SELECT|INSERT|UPDATE|DELETE|EXEC|EXECUTE|MERGE|CREATE|ALTER|DROP|FROM|WHERE)\b/i;

/** Comments become a space; other literals (messages, labels) become `''` so their text is not judged as code. */
function removeSqlComments(sql: string): string {
  return sql.replace(/'(?:[^']|'')*'|--[^\r\n]*|\/\*.*?\*\//gs, (m) => (m.startsWith("'") ? (SQL_LIKE.test(m) ? m : "''") : ' '));
}

export function sql2014Issues(sql: string): string[] {
  const t = removeSqlComments(sql);
  return SQL2014_RULES.filter(([, re]) => re.test(t)).map(([name]) => name);
}

export const EMBEDDED_SQL_EXTENSIONS: readonly string[] = ['.cs', '.vb', '.aspx', '.ascx', '.master', '.asmx', '.ashx', '.cshtml'];

/**
 * String and comment tokens per language. C# char literals come first so `'"'` does not shift string pairing; `//` is a
 * comment only in C#-style files; WebForms markup also has single-quoted attributes (`SelectCommand='...'`).
 * VB uses `m`, so `$` also ends a comment before `\r` (legacy .NET missed comments on CRLF lines).
 */
function embeddedTokens(ext: string): RegExp {
  switch (ext.toLowerCase()) {
    case '.vb':
      return /"(?:[^"]|"")*"|'[^\r\n]*$/gm;
    case '.cs':
    case '.ashx':
    case '.asmx':
      return /'(?:[^'\\\r\n]|\\.)'|@"(?:[^"]|"")*"|"(?:[^"\\\r\n]|\\.)*"|\/\/[^\r\n]*|\/\*.*?\*\//gs;
    default:
      return /<%--.*?--%>|@"(?:[^"]|"")*"|"(?:[^"\\\r\n]|\\.)*"|=\s*'[^'\r\n]*'|\/\*.*?\*\//gs;
  }
}

/** SQL embedded in C#, VB and WebForms markup: string literals that look like SQL, comments excluded. Names in first-hit order. */
export function embeddedSqlIssues(text: string, ext: string): string[] {
  const found: string[] = [];
  for (const [v] of text.matchAll(embeddedTokens(ext))) {
    if (!v.startsWith('"') && !v.startsWith('@"') && !/^=\s*'/.test(v)) continue;
    if (!SQL_LIKE.test(v)) continue;
    for (const [name, re] of SQL2014_RULES) if (re.test(v) && !found.includes(name)) found.push(name);
  }
  return found;
}

export interface RulePackIssue {
  path: string;
  pack: RulePack;
  source: 'sql' | 'embedded';
  rules: string[];
  skipped?: 'too-large' | 'scan-error';
}

export const RULE_PACK_MAX_BYTES = 5 * 1024 * 1024;

const isUtf16Bom = (bytes: Buffer): boolean =>
  (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);

/**
 * `FF FE` is UTF-16LE and `FE FF` UTF-16BE; anything else is read as latin1, one char per byte, so ASCII keywords
 * survive Big5, UTF-8 and others. UTF-16 without a BOM is read as latin1 and finds nothing.
 */
export function decodeForScan(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return Buffer.from(bytes.subarray(2, bytes.length - (bytes.length % 2))).swap16().toString('utf16le');
  return bytes.toString('latin1');
}

/**
 * Embedded sources need real characters: a Big5 trail byte can be 0x5C, which latin1 reads as `\` and the string
 * tokens then take as an escape. UTF-8 first, then Big5, then the latin1 fallback of `decodeForScan`.
 */
function decodeEmbedded(bytes: Buffer): string {
  if (isUtf16Bom(bytes)) return decodeForScan(bytes);
  for (const enc of ['utf-8', 'big5']) {
    try {
      return new TextDecoder(enc, { fatal: true }).decode(bytes);
    } catch {
      // not this encoding
    }
  }
  return decodeForScan(bytes);
}

function extOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot).toLowerCase();
}

/**
 * Scans the candidate files the caller chose. A `.sql` path or a path in `sqlPaths` is SQL; an `EMBEDDED_SQL_EXTENSIONS`
 * path is scanned for embedded SQL; anything else is ignored. Files without hits are left out; input order is kept.
 */
export function scanRulePacks(
  packs: readonly RulePack[],
  files: { path: string; bytes: Buffer }[],
  sqlPaths: ReadonlySet<string> = new Set(),
): RulePackIssue[] {
  if (packs.length === 0) return [];
  const out: RulePackIssue[] = [];
  for (const pack of packs) {
    for (const f of files) {
      const ext = extOf(f.path);
      const source = ext === '.sql' || sqlPaths.has(f.path) ? 'sql' : EMBEDDED_SQL_EXTENSIONS.includes(ext) ? 'embedded' : null;
      if (!source) continue;
      if (f.bytes.length > RULE_PACK_MAX_BYTES) {
        out.push({ path: f.path, pack, source, rules: [], skipped: 'too-large' });
        continue;
      }
      let rules: string[];
      try {
        rules = source === 'sql' ? sql2014Issues(decodeForScan(f.bytes)) : embeddedSqlIssues(decodeEmbedded(f.bytes), ext);
      } catch {
        out.push({ path: f.path, pack, source, rules: [], skipped: 'scan-error' });
        continue;
      }
      if (rules.length > 0) out.push({ path: f.path, pack, source, rules });
    }
  }
  return out;
}
