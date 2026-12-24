export const ENGINE_VERSION = 'shipyard-oss/0.1.0';

export type Status = 'PASS' | 'OK' | 'DONE' | 'NEED_USER' | 'BLOCKED' | 'FAIL' | 'ERROR';

export interface Result {
  command: string;
  status: Status;
  reasons?: string[];
  needs?: string[];
  [k: string]: unknown;
}

export function exitCodeFor(s: Status): 0 | 1 | 2 | 3 {
  switch (s) {
    case 'PASS':
    case 'OK':
    case 'DONE':
      return 0;
    case 'NEED_USER':
      return 2;
    case 'ERROR':
      return 1;
    default:
      return 3;
  }
}

export class ShipyardError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ShipyardError';
    this.code = code;
  }
}

export function fail(code: string, msg: string): never {
  throw new ShipyardError(code, msg);
}

/** Parsed CLI arguments: positionals in `_`, options by long name (kebab-case). */
export type Args = { _: string[] } & Record<string, string | string[] | boolean | undefined>;

export type Tier = 'readonly' | 'system' | 'general' | 'formal';

/** Mirrors node:util parseArgs option config. */
export type OptionDef = { type: 'string' | 'boolean'; multiple?: boolean; short?: string };

export interface CommandDef {
  name: string;
  tier: Tier;
  options?: Record<string, OptionDef>;
  run: (a: Args) => Promise<Result>;
}
