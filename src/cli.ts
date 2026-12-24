#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { getCommand } from './commands/index.js';
import { protectDeep, protectText } from './core/redact.js';
import { exitCodeFor, fail, ShipyardError, type Args, type Result } from './core/result.js';
import { beginCall, isLocale, t } from './i18n/index.js';

export interface MainResult {
  code: number;
  stdout: string;
  stderr: string;
}

function errorResult(command: string, code: string, msg: string): Result {
  return { command, status: 'ERROR', code, error: protectText(`${code}: ${msg}`) };
}

function emit(r: Result): MainResult {
  return { code: exitCodeFor(r.status), stdout: JSON.stringify(protectDeep(r)) + '\n', stderr: '' };
}

/** Removes `--lang <v>` / `--lang=<v>` so every command accepts it without declaring it. */
function extractLang(argv: string[]): { rest: string[]; lang?: string; missing: boolean } {
  const rest: string[] = [];
  let lang: string | undefined;
  let missing = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--lang') {
      const v = argv[i + 1];
      if (v === undefined) missing = true;
      else {
        lang = v;
        i++;
      }
    } else if (a.startsWith('--lang=')) lang = a.slice('--lang='.length);
    else rest.push(a);
  }
  return { rest, lang, missing };
}

export async function runMain(
  args: string[],
  _opts: { env?: Record<string, string>; cwd?: string } = {},
): Promise<MainResult> {
  const [name = '', ...argv] = args;
  beginCall();
  try {
    const { rest, lang, missing } = extractLang(argv);
    if (missing) fail('INVALID_ARGUMENT', t('cli.missingLang'));
    if (lang !== undefined) {
      if (!isLocale(lang)) fail('INVALID_ARGUMENT', t('cli.invalidLang', { value: lang }));
      beginCall(lang);
    }
    const def = getCommand(name);
    if (!def) fail('UNKNOWN_COMMAND', t('cli.unknownCommand', { name: name || t('cli.none') }));
    let parsed;
    try {
      parsed = parseArgs({
        args: rest,
        options: def.options ?? {},
        allowPositionals: true,
        // Formal commands never reject unknown flags: they must answer HUMAN_TTY_REQUIRED, not a parse error.
        strict: def.tier !== 'formal',
      });
    } catch (e) {
      fail('INVALID_ARGUMENT', t('cli.parseError', { detail: (e as Error).message }));
    }
    const a = { ...parsed.values, _: parsed.positionals } as Args;
    return emit(await def.run(a));
  } catch (e) {
    if (e instanceof ShipyardError) return emit(errorResult(name, e.code, e.message));
    return emit(errorResult(name, 'INTERNAL', e instanceof Error ? e.message : String(e)));
  }
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  const r = await runMain(process.argv.slice(2));
  process.stdout.write(r.stdout);
  process.stderr.write(r.stderr);
  process.exitCode = r.code;
}
