import { ShipyardError } from '../core/result.js';
import { t, type Locale } from '../i18n/index.js';
import type { RunbookStep, TargetOs } from './runbook.js';

/*
 * Pure renderers for the delivery scripts (plan Decision 4). Shipyard never runs them outside tests.
 * Every script lives in `<delivery>/scripts/` and works from the delivery root (the parent of its own folder),
 * whatever the caller's cwd. Literal text (step text, file names, messages) only ever appears inside a
 * single-quoted literal from quoteSh / quotePs; runbook `run` lines and `migration_command` are
 * operator-confirmed commands and are placed as code on purpose.
 */

export type Section = 'backup' | 'deploy' | 'verify' | 'rollback';
export type MigrationGroup = 'day-before' | 'before' | 'after' | 'rollback';
export interface SectionVars {
  sha: string;
  package_path: string;
  migrations: Record<MigrationGroup, string | null>;
}

const MIGRATION_STEP_IDS: Record<string, MigrationGroup> = {
  'migrations-day-before': 'day-before',
  'migrations-before': 'before',
  'migrations-after': 'after',
  'migrations-rollback': 'rollback',
};

const isWindows = (os: TargetOs): boolean => os === 'windows';

export function scriptExt(os: TargetOs): '.ps1' | '.sh' {
  return isWindows(os) ? '.ps1' : '.sh';
}

/** A bash single-quoted literal: `'…'`, each `'` written as `'\''`. */
export function quoteSh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** A PowerShell single-quoted literal: `'…'`, each quote doubled (PowerShell also treats U+2018–U+201B as single quotes). */
export function quotePs(s: string): string {
  return `'${s.replace(/['‘’‚‛]/g, '$&$&')}'`;
}

/** File bytes for the target: UTF-8 with BOM and CRLF for windows, UTF-8 with LF otherwise. */
export function toFileText(os: TargetOs, text: string): Buffer {
  const lf = text.replace(/\r\n/g, '\n');
  if (!isWindows(os)) return Buffer.from(lf, 'utf8');
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(lf.replace(/\n/g, '\r\n'), 'utf8')]);
}

// ---- shared preambles ----

const SH_HEAD = (what: string): string[] => [
  '#!/usr/bin/env bash',
  'set -euo pipefail',
  `# shipyard-oss ${what}. Generated; do not edit.`,
  'ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"',
  'cd "$ROOT"',
];

const SH_SHA = [
  'sha_of() {',
  '  if command -v sha256sum >/dev/null 2>&1; then sha256sum < "$1" | cut -d" " -f1',
  '  else shasum -a 256 < "$1" | cut -d" " -f1; fi',
  '}',
];

const PS_HEAD = (what: string): string[] => [
  "$ErrorActionPreference = 'Stop'",
  `# shipyard-oss ${what}. Generated; do not edit.`,
  'try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }',
  '$Root = Split-Path -Parent $PSScriptRoot',
];

const PS_SHA = ['function Get-Sha([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }'];

const shSay = (text: string): string => `printf '%s\\n' ${quoteSh(text)}`;
const psSay = (text: string): string => `Write-Host ${quotePs(text)}`;
const join = (lines: string[]): string => `${lines.join('\n')}\n`;

// ---- runbook sections ----

/** The run line with `{{sha}}`, `{{package_path}}` quoted and `{{migrations}}` as the call of the batch for the step timing; null when that batch does not exist. */
function runLine(os: TargetOs, step: RunbookStep, vars: SectionVars, locale: Locale): string | null {
  const run = step.run!;
  const q = isWindows(os) ? quotePs : quoteSh;
  let batch: string | null | undefined;
  if (run.includes('{{migrations}}')) {
    const group = MIGRATION_STEP_IDS[step.id];
    if (!group) throw new ShipyardError('RUNBOOK_MIGRATION_STEP_ID', `RUNBOOK_MIGRATION_STEP_ID: ${t('deploy.migrationStepId', { id: step.id }, locale)}`);
    batch = vars.migrations[group];
    if (batch === null) return null;
  }
  // Same `{{…}}` pattern as runbookVariables, so any name confirm would refuse is refused here too.
  return run.replace(/\{\{([^{}]*)\}\}/g, (_whole, name: string) => {
    if (name === 'sha') return q(vars.sha);
    if (name === 'package_path') return q(vars.package_path);
    if (name === 'migrations') return isWindows(os) ? `& (Join-Path $Root ${quotePs(`scripts\\${batch!}`)})` : `bash "$ROOT"/${quoteSh(`scripts/${batch!}`)}`;
    throw new ShipyardError('RUNBOOK_VARIABLE_UNKNOWN', `RUNBOOK_VARIABLE_UNKNOWN: ${t('deploy.variableUnknown', { id: step.id, name }, locale)}`);
  });
}

/** One runbook section: per step its number and action, the run line (stop on non-zero), then expected and stop_if. */
export function renderSection(os: TargetOs, section: Section, steps: RunbookStep[], vars: SectionVars, locale: Locale): string {
  const win = isWindows(os);
  const say = win ? psSay : shSay;
  const body: string[] = [];
  for (const [i, step] of steps.entries()) {
    const n = i + 1;
    body.push('', say(''), say(t('deploy.scriptStep', { n, action: step.action }, locale)));
    if (step.run !== undefined) {
      const line = runLine(os, step, vars, locale);
      const failed = t('deploy.scriptStepFailed', { n }, locale);
      if (line === null) body.push(say(t('deploy.scriptNoMigrations', {}, locale)));
      else if (win)
        body.push(
          '$global:LASTEXITCODE = 0',
          'try {',
          line,
          '$rc = [int]$global:LASTEXITCODE',
          '} catch { Write-Host "$_"; $rc = 1 }',
          `if ($rc -ne 0) { Write-Host (${quotePs(failed)} + ' ' + $rc); exit $rc }`,
        );
      else body.push('set +e', '(', line, ')', 'rc=$?', 'set -e', `if [ "$rc" -ne 0 ]; then printf '%s %s\\n' ${quoteSh(failed)} "$rc"; exit "$rc"; fi`);
    }
    body.push(say(t('deploy.scriptExpected', { text: step.expected }, locale)), say(t('deploy.scriptStopIf', { text: step.stop_if }, locale)));
  }
  body.push('', say(''), say(t('deploy.scriptSectionDone', {}, locale)));
  if (win) return join([...PS_HEAD(`${section} steps`), 'Push-Location -LiteralPath $Root', 'try {', ...body, '} finally { Pop-Location }']);
  return join([...SH_HEAD(`${section} steps`), ...body]);
}

// ---- package check ----

/** Read-only: rechecks the SHA-256 of every listed file (paths relative to the delivery root); exits 1 naming the first missing or mismatching file. */
export function renderVerifyPackage(os: TargetOs, files: { path: string; sha256: string }[], locale: Locale): string {
  const missing = t('deploy.scriptMissingFile', {}, locale);
  const mismatch = t('deploy.scriptHashMismatch', {}, locale);
  const extra = t('deploy.scriptExtraFile', {}, locale);
  const ok = t('deploy.scriptPackageOk', { count: files.length }, locale);
  if (isWindows(os)) {
    return join([
      ...PS_HEAD('package check (read-only)'),
      ...PS_SHA,
      'function Test-One([string]$Rel, [string]$Want) {',
      '  $p = Join-Path $Root $Rel',
      `  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { Write-Host (${quotePs(missing)} + ' ' + $Rel); exit 1 }`,
      `  if ((Get-Sha $p) -ne $Want) { Write-Host (${quotePs(mismatch)} + ' ' + $Rel); exit 1 }`,
      '}',
      ...files.map((f) => `Test-One ${quotePs(f.path)} ${quotePs(f.sha256)}`),
      `$Known = @(${files.map((f) => quotePs(f.path)).join(', ')})`,
      "$Pkg = Join-Path $Root 'package'",
      'if (Test-Path -LiteralPath $Pkg -PathType Container) {',
      '  foreach ($f in (Get-ChildItem -LiteralPath $Pkg -Recurse -File -Force)) {',
      "    $rel = $f.FullName.Substring($Root.Length).TrimStart([char]92, [char]47).Replace([string][char]92, '/')",
      `    if ($Known -notcontains $rel) { Write-Host (${quotePs(extra)} + ' ' + $rel); exit 1 }`,
      '  }',
      '}',
      psSay(ok),
    ]);
  }
  return join([
    ...SH_HEAD('package check (read-only)'),
    ...SH_SHA,
    'check() {',
    `  if [ ! -f "$1" ]; then printf '%s %s\\n' ${quoteSh(missing)} "$1"; exit 1; fi`,
    `  if [ "$(sha_of "$1")" != "$2" ]; then printf '%s %s\\n' ${quoteSh(mismatch)} "$1"; exit 1; fi`,
    '}',
    ...files.map((f) => `check ${quoteSh(f.path)} ${quoteSh(f.sha256)}`),
    `KNOWN=(${files.map((f) => quoteSh(f.path)).join(' ')})`,
    'is_known() {',
    '  for k in ${KNOWN[@]+"${KNOWN[@]}"}; do if [ "$k" = "$1" ]; then return 0; fi; done',
    '  return 1',
    '}',
    'if [ -d package ]; then',
    '  while IFS= read -r f; do',
    `    if ! is_known "$f"; then printf '%s %s\\n' ${quoteSh(extra)} "$f"; exit 1; fi`,
    '  done < <(find package -type f | LC_ALL=C sort)',
    'fi',
    shSay(ok),
  ]);
}

// ---- migration batches ----

/**
 * One migration batch (Decision 4): lists names and SHA-256, rechecks every file, asks for `YES` (`ROLLBACK` for the
 * rollback group), then runs `migrationCommand` once per file in order with `{{file}}` as the loop variable
 * (`"$f"` / `$f`, the path `migrations/<group>/<name>` relative to the delivery root). Each file gets
 * `logs/<group>-<name>.log` ending in `PASS <sha256>` or `FAIL <exit>`; the batch stops at the first failure,
 * and a rerun skips a file whose log ends with `PASS` and the same SHA-256.
 */
export function renderMigrationBatch(
  os: TargetOs,
  group: MigrationGroup,
  files: { name: string; sha256: string }[],
  migrationCommand: string,
  locale: Locale,
): string {
  const word = group === 'rollback' ? 'ROLLBACK' : 'YES';
  const m = {
    list: t('deploy.scriptBatchList', { group }, locale),
    missing: t('deploy.scriptMissingFile', {}, locale),
    mismatch: t('deploy.scriptHashMismatch', {}, locale),
    confirm: t('deploy.scriptBatchConfirm', { word }, locale),
    cancelled: t('deploy.scriptCancelled', {}, locale),
    running: t('deploy.scriptBatchRunning', {}, locale),
    stopped: t('deploy.scriptBatchStopped', {}, locale),
    done: t('deploy.scriptBatchDone', {}, locale),
  };
  const what = `migration batch ${group}`;

  if (isWindows(os)) {
    const command = migrationCommand.replace(/\{\{file\}\}/g, '$f');
    return join([
      ...PS_HEAD(what),
      ...PS_SHA,
      '$Utf8 = New-Object System.Text.UTF8Encoding $false',
      `$Names = @(${files.map((f) => quotePs(f.name)).join(', ')})`,
      `$Shas = @(${files.map((f) => quotePs(f.sha256)).join(', ')})`,
      'function Add-Log([string]$Log, [string]$Line) { Write-Host $Line; [System.IO.File]::AppendAllText($Log, $Line + "`n", $Utf8) }',
      'Push-Location -LiteralPath $Root',
      'try {',
      psSay(m.list),
      'for ($i = 0; $i -lt $Names.Count; $i++) { Write-Host ($Names[$i] + \'  \' + $Shas[$i]) }',
      'for ($i = 0; $i -lt $Names.Count; $i++) {',
      `  $p = Join-Path $Root (${quotePs(`migrations\\${group}\\`)} + $Names[$i])`,
      `  if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { Write-Host (${quotePs(m.missing)} + ' ' + $Names[$i]); exit 1 }`,
      `  if ((Get-Sha $p) -ne $Shas[$i]) { Write-Host (${quotePs(m.mismatch)} + ' ' + $Names[$i]); exit 1 }`,
      '}',
      `Write-Host -NoNewline ${quotePs(m.confirm)}`,
      '$answer = [Console]::In.ReadLine()',
      "if ($null -eq $answer) { $answer = '' }",
      "if ([Console]::IsInputRedirected) { Write-Host '' }",
      `if ($answer -cne ${quotePs(word)}) { ${psSay(m.cancelled)}; exit 1 }`,
      "[void][System.IO.Directory]::CreateDirectory((Join-Path $Root 'logs'))",
      'for ($i = 0; $i -lt $Names.Count; $i++) {',
      '$name = $Names[$i]',
      '$sum = $Shas[$i]',
      `$f = ${quotePs(`migrations\\${group}\\`)} + $name`,
      `$log = Join-Path $Root (${quotePs(`logs\\${group}-`)} + $name + '.log')`,
      'if (Test-Path -LiteralPath $log -PathType Leaf) {',
      '  $lines = [System.IO.File]::ReadAllLines($log)',
      "  if ($lines.Count -gt 0 -and $lines[-1] -ceq ('PASS ' + $sum)) { Write-Host ('SKIP ' + $name); continue }",
      '}',
      `Write-Host (${quotePs(m.running)} + ' ' + $name)`,
      "[System.IO.File]::WriteAllText($log, '', $Utf8)",
      '$rc = 0',
      '$psFailed = $false',
      '$global:LASTEXITCODE = 0',
      "$ErrorActionPreference = 'Continue'",
      'try {',
      '& {',
      command,
      // Under Continue, native stderr arrives as ErrorRecords (RemoteException, NativeCommandError*) and is only logged;
      // any other ErrorRecord is a PowerShell error (Write-Error, a cmdlet without -ErrorAction Stop) and fails the file.
      '} 2>&1 | ForEach-Object {',
      "  if ($_ -is [System.Management.Automation.ErrorRecord] -and -not ($_.Exception -is [System.Management.Automation.RemoteException] -and $_.FullyQualifiedErrorId -like 'NativeCommandError*')) { $psFailed = $true }",
      '  Add-Log $log "$_"',
      '}',
      '$rc = [int]$global:LASTEXITCODE',
      'if ($rc -eq 0 -and $psFailed) { $rc = 1 }',
      '} catch { Add-Log $log "$_"; $rc = 1 }',
      "finally { $ErrorActionPreference = 'Stop' }",
      "if ($rc -eq 0) { Add-Log $log ('PASS ' + $sum) } else { Add-Log $log ('FAIL ' + $rc) }",
      `if ($rc -ne 0) { Write-Host (${quotePs(m.stopped)} + ' ' + $name); exit $rc }`,
      '}',
      psSay(m.done),
      '} finally { Pop-Location }',
    ]);
  }

  // `"{{file}}"` first, so an already quoted placeholder does not become `""$f""` (an unquoted $f).
  const command = migrationCommand.replace(/"\{\{file\}\}"/g, '"$f"').replace(/\{\{file\}\}/g, '"$f"');
  return join([
    ...SH_HEAD(what),
    ...SH_SHA,
    `NAMES=(${files.map((f) => quoteSh(f.name)).join(' ')})`,
    `SHAS=(${files.map((f) => quoteSh(f.sha256)).join(' ')})`,
    shSay(m.list),
    `for i in "\${!NAMES[@]}"; do printf '%s  %s\\n' "\${NAMES[$i]}" "\${SHAS[$i]}"; done`,
    'for i in "${!NAMES[@]}"; do',
    `  p=${quoteSh(`migrations/${group}/`)}"\${NAMES[$i]}"`,
    `  if [ ! -f "$p" ]; then printf '%s %s\\n' ${quoteSh(m.missing)} "\${NAMES[$i]}"; exit 1; fi`,
    `  if [ "$(sha_of "$p")" != "\${SHAS[$i]}" ]; then printf '%s %s\\n' ${quoteSh(m.mismatch)} "\${NAMES[$i]}"; exit 1; fi`,
    'done',
    `printf '%s' ${quoteSh(m.confirm)}`,
    "answer=''",
    'IFS= read -r answer || true',
    `answer="\${answer%$'\\r'}"`,
    "[ -t 0 ] || printf '\\n'",
    `if [ "$answer" != ${quoteSh(word)} ]; then ${shSay(m.cancelled)}; exit 1; fi`,
    'mkdir -p logs',
    'for i in "${!NAMES[@]}"; do',
    'name="${NAMES[$i]}"',
    'sum="${SHAS[$i]}"',
    `f=${quoteSh(`migrations/${group}/`)}"$name"`,
    `log=${quoteSh(`logs/${group}-`)}"$name.log"`,
    `if [ -f "$log" ] && [ "$(tail -n 1 "$log")" = "PASS $sum" ]; then printf 'SKIP %s\\n' "$name"; continue; fi`,
    `printf '%s %s\\n' ${quoteSh(m.running)} "$name"`,
    'set +e',
    '(',
    command,
    ') 2>&1 | tee "$log"',
    'rc=${PIPESTATUS[0]}',
    'set -e',
    `if [ -s "$log" ] && [ -n "$(tail -c 1 "$log")" ]; then printf '\\n' | tee -a "$log"; fi`,
    `if [ "$rc" -eq 0 ]; then printf 'PASS %s\\n' "$sum" | tee -a "$log"; else printf 'FAIL %s\\n' "$rc" | tee -a "$log"; printf '%s %s\\n' ${quoteSh(m.stopped)} "$name"; exit "$rc"; fi`,
    'done',
    shSay(m.done),
  ]);
}
