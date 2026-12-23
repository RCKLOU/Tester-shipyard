import { expect, test } from 'vitest';
import {
  RULE_PACK_MAX_BYTES,
  SQL2014_RULES,
  embeddedSqlIssues,
  scanRulePacks,
  sql2014Issues,
} from '../../src/analyze/rule-packs.js';
import { rulePackDetail } from '../../src/run/render.js';

const csCase =
  '// SELECT STRING_AGG(x) FROM t\n/* CREATE OR ALTER VIEW v */\nvar u = "http://x/y";\ncmd.CommandText = "SELECT TRIM(Name) FROM dbo.T WHERE Id = @id";\nvar label = "TRIM( is a word";';

test('the rule list is the legacy list, in legacy order', () => {
  expect(SQL2014_RULES.length).toBe(25);
  expect(SQL2014_RULES.slice(0, 3).map(([n]) => n)).toEqual(['STRING_AGG', 'TRIM', 'CONCAT_WS']);
  expect(SQL2014_RULES.at(-1)![0]).toBe('WINDOW clause');
});

test('sql2014Issues ignores comments and keeps the rule order (T04l)', () => {
  expect(
    sql2014Issues(
      "SELECT STRING_AGG(x, ',') FROM t; -- TRIM(x) in a comment\nSELECT LTRIM(RTRIM(x)) FROM t; CREATE OR ALTER VIEW v AS SELECT 1",
    ),
  ).toEqual(['STRING_AGG', 'CREATE OR ALTER']);
});

test('sql2014Issues blanks literals that are not SQL (T04n)', () => {
  expect(
    sql2014Issues(
      "SELECT 'TRIM(x) -- not code'; ALTER TABLE t DROP COLUMN IF EXISTS c; CREATE INDEX ix ON t(c) WITH (ONLINE = ON); SELECT * FROM t FOR JSON PATH",
    ),
  ).toEqual(['DROP IF EXISTS', 'FOR JSON', 'ONLINE = ON (Standard)']);
});

test('sql2014Issues keeps dynamic SQL inside literals (T04q)', () => {
  expect(sql2014Issues("EXEC('SELECT STRING_AGG(Name, '','') FROM dbo.T'); EXEC sp_executesql N'SELECT TRIM(x) FROM t'")).toEqual([
    'STRING_AGG',
    'TRIM',
  ]);
});

test('embeddedSqlIssues reads C# strings that look like SQL, not comments or labels (T04r)', () => {
  expect(embeddedSqlIssues(csCase, '.cs')).toEqual(['TRIM']);
});

test('embeddedSqlIssues compares the extension case-insensitively', () => {
  expect(embeddedSqlIssues(csCase, '.CS')).toEqual(['TRIM']);
});

test('embeddedSqlIssues skips VB comments (T04s)', () => {
  expect(embeddedSqlIssues('\' SELECT STRING_AGG(x) FROM t\nDim s = "SELECT CONCAT_WS(\',\', a, b) FROM T"', '.vb')).toEqual(['CONCAT_WS']);
});

test('embeddedSqlIssues skips VB comments on CRLF lines', () => {
  expect(embeddedSqlIssues('\' SELECT STRING_AGG(x) FROM t\r\nDim s = "SELECT CONCAT_WS(\',\', a, b) FROM T"\r\n', '.vb')).toEqual([
    'CONCAT_WS',
  ]);
});

test('embeddedSqlIssues reads WebForms attributes and skips server comments (T04t)', () => {
  expect(
    embeddedSqlIssues(
      '<%-- SelectCommand="SELECT STRING_AGG(a) FROM t" --%><asp:SqlDataSource SelectCommand="SELECT * FROM T FOR JSON PATH" runat="server" />',
      '.aspx',
    ),
  ).toEqual(['FOR JSON']);
  expect(
    embeddedSqlIssues("<asp:SqlDataSource SelectCommand='SELECT TRIM(a) FROM T' runat='server' /><a href=\"http://x/y\">x</a>", '.aspx'),
  ).toEqual(['TRIM']);
});

test('embeddedSqlIssues pairs strings after a C# char literal of a double quote', () => {
  expect(embeddedSqlIssues('if (c == \'"\') { } var q = "SELECT STRING_AGG(a, \',\') FROM T";', '.cs')).toEqual(['STRING_AGG']);
});

test('embeddedSqlIssues finishes a 1 MB file with many literals quickly', () => {
  const text = 'var s = "SELECT a FROM t WHERE b = \'x\'"; '.repeat(20000);
  const start = Date.now();
  expect(embeddedSqlIssues(text, '.cs')).toEqual([]);
  expect(Date.now() - start).toBeLessThan(2000);
});

test('scanRulePacks finds ASCII keywords in a Big5 file', () => {
  const bytes = Buffer.concat([
    Buffer.from('-- '),
    Buffer.from([0xa4, 0xa4, 0xa4, 0xe5]),
    Buffer.from("\nSELECT STRING_AGG(a, ',') FROM t"),
  ]);
  expect(scanRulePacks(['sqlserver-2014'], [{ path: 'db/002.sql', bytes }])).toEqual([
    { path: 'db/002.sql', pack: 'sqlserver-2014', source: 'sql', rules: ['STRING_AGG'] },
  ]);
});

test('scanRulePacks reads a Big5 .cs file whose trail byte is a backslash without shifting string pairs', () => {
  // "功" in Big5 is A5 5C; read as latin1 the 5C is a backslash that would escape the closing quote.
  const bytes = Buffer.concat([
    Buffer.from('var m = "'),
    Buffer.from([0xa5, 0x5c]),
    Buffer.from('"; var q = "SELECT TRIM(a) FROM T";'),
  ]);
  expect(scanRulePacks(['sqlserver-2014'], [{ path: 'src/Msg.cs', bytes }])).toEqual([
    { path: 'src/Msg.cs', pack: 'sqlserver-2014', source: 'embedded', rules: ['TRIM'] },
  ]);
});

test('scanRulePacks decodes UTF-16LE with a BOM', () => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('CREATE OR ALTER VIEW v AS SELECT 1', 'utf16le')]);
  expect(scanRulePacks(['sqlserver-2014'], [{ path: 'db/003.SQL', bytes }])).toEqual([
    { path: 'db/003.SQL', pack: 'sqlserver-2014', source: 'sql', rules: ['CREATE OR ALTER'] },
  ]);
});

test('scanRulePacks decodes UTF-16BE with a BOM, in .sql and in embedded sources', () => {
  const be = (s: string) => Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(s, 'utf16le').swap16()]);
  expect(
    scanRulePacks(['sqlserver-2014'], [
      { path: 'db/005.sql', bytes: be('CREATE OR ALTER VIEW v AS SELECT 1') },
      { path: 'src/Q.cs', bytes: be('var q = "SELECT TRIM(a) FROM T";') },
    ]),
  ).toEqual([
    { path: 'db/005.sql', pack: 'sqlserver-2014', source: 'sql', rules: ['CREATE OR ALTER'] },
    { path: 'src/Q.cs', pack: 'sqlserver-2014', source: 'embedded', rules: ['TRIM'] },
  ]);
});

test('rulePackDetail says why a file was not scanned in words, not as the raw code', () => {
  for (const skipped of ['too-large', 'scan-error'] as const) {
    for (const locale of ['en', 'zh-TW'] as const) {
      const text = rulePackDetail({ path: 'db/big.sql', pack: 'sqlserver-2014', source: 'sql', rules: [], skipped }, locale);
      expect(text).not.toContain(skipped);
    }
  }
});

test('scanRulePacks marks a file over the size limit as not scanned', () => {
  const bytes = Buffer.alloc(RULE_PACK_MAX_BYTES + 1, 0x20);
  expect(scanRulePacks(['sqlserver-2014'], [{ path: 'db/big.sql', bytes }])).toEqual([
    { path: 'db/big.sql', pack: 'sqlserver-2014', source: 'sql', rules: [], skipped: 'too-large' },
  ]);
});

test('scanRulePacks scans sqlPaths as SQL and leaves out other files and files without hits', () => {
  const files = [
    { path: 'README.md', bytes: Buffer.from('TRIM(') },
    { path: 'src/Repo.cs', bytes: Buffer.from('var q = "SELECT a FROM T";') },
    { path: 'db/004.txt', bytes: Buffer.from('SELECT TRIM(a) FROM t') },
    { path: 'src/Q.cs', bytes: Buffer.from('var q = "SELECT TRIM(a) FROM T";') },
  ];
  expect(scanRulePacks([], files)).toEqual([]);
  expect(scanRulePacks(['sqlserver-2014'], files, new Set(['db/004.txt']))).toEqual([
    { path: 'db/004.txt', pack: 'sqlserver-2014', source: 'sql', rules: ['TRIM'] },
    { path: 'src/Q.cs', pack: 'sqlserver-2014', source: 'embedded', rules: ['TRIM'] },
  ]);
});
