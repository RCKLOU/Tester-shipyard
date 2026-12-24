/** The only backup items a runbook and the deploy-prep request may name. */
export const BACKUP_ITEMS = ['program', 'config', 'database'] as const;
export type BackupItem = (typeof BACKUP_ITEMS)[number];
