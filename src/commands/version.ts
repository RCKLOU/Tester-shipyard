import { ENGINE_VERSION, type CommandDef } from '../core/result.js';

export const versionCommand: CommandDef = {
  name: 'version',
  tier: 'readonly',
  run: async () => ({ command: 'version', status: 'OK', version: ENGINE_VERSION }),
};
