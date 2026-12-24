import type { CommandDef } from '../core/result.js';
import { acquireCommands } from './acquire.js';
import { analyzeCommands } from './analyze.js';
import { browserCommands } from './browser.js';
import { deployCommands } from './deploy.js';
import { humanCommands } from './human.js';
import { installCommand } from './install.js';
import { integrityCommand } from './integrity.js';
import { knowledgeCommands } from './knowledge.js';
import { packageCommands } from './package.js';
import { prDetailsCommands } from './pr-details.js';
import { prodVerifyCommands } from './prod-verify.js';
import { prepareEnvCommands } from './prepare-env.js';
import { projectCommands } from './project.js';
import { runCommands } from './run.js';
import { smokePlanCommands } from './smoke-plan.js';
import { testCommands } from './test.js';
import { versionCommand } from './version.js';

const registry = new Map<string, CommandDef>();

export function register(def: CommandDef): void {
  if (registry.has(def.name)) throw new Error(`duplicate command: ${def.name}`);
  registry.set(def.name, def);
}

export function getCommand(name: string): CommandDef | undefined {
  return registry.get(name);
}

register(versionCommand);
register(installCommand);
register(integrityCommand);
for (const c of humanCommands) register(c);
for (const c of projectCommands) register(c);
for (const c of knowledgeCommands) register(c);
for (const c of runCommands) register(c);
for (const c of acquireCommands) register(c);
for (const c of prDetailsCommands) register(c);
for (const c of prodVerifyCommands) register(c);
for (const c of analyzeCommands) register(c);
for (const c of smokePlanCommands) register(c);
for (const c of prepareEnvCommands) register(c);
for (const c of browserCommands) register(c);
for (const c of testCommands) register(c);
for (const c of packageCommands) register(c);
for (const c of deployCommands) register(c);
