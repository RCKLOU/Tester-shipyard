import fs from 'node:fs';
import path from 'node:path';
import { closeSession } from '../browser/session.js';
import { stopSiteFiles } from '../commands/prepare-env.js';
import { exitLock, runLocks } from '../core/locks.js';
import type { Run } from '../core/run.js';
import { reason } from '../i18n/index.js';

export interface Released {
  site: 'none' | 'stopped' | 'changed';
  browser_sessions: number;
  warnings: string[];
}

/**
 * Stops what the run left running: the test or staged site and every browser session, then deletes each browser profile
 * (login state). Both stops check identity (pid plus OS start time); a process that no longer matches is left alone and reported.
 */
export async function releaseRunResources(run: Run): Promise<Released> {
  const warnings: string[] = [];
  const site = stopSiteFiles(run);
  if (site === 'changed') warnings.push(reason('SITE_PROCESS_CHANGED', 'analyze.siteProcessChanged'));
  const root = path.join(run.dir, 'browser');
  let count = 0;
  for (const e of fs.existsSync(root) ? fs.readdirSync(root, { withFileTypes: true }) : []) {
    if (!e.isDirectory()) continue;
    const dir = path.join(root, e.name);
    if (fs.existsSync(path.join(dir, 'session.json'))) {
      const r = await closeSession(run, e.name);
      count++;
      if (typeof r.warning === 'string') warnings.push(`${e.name}: ${r.warning}`);
      if (r.profile_removed === false) warnings.push(`${e.name}: BROWSER_PROFILE_NOT_REMOVED`);
    } else {
      fs.rmSync(path.join(dir, 'profile'), { recursive: true, force: true });
    }
  }
  return { site, browser_sessions: count, warnings };
}

/** Releases the run's locks; `keepEnvLock` leaves the test-environment lock so its evidence stays valid. */
export function releaseRunLocks(runId: string, keepEnvLock: boolean, keepPortLocks = false): string[] {
  const released: string[] = [];
  for (const l of runLocks(runId)) {
    if (keepEnvLock && l.resource.startsWith('env-')) continue;
    if (keepPortLocks && l.resource.startsWith('port-')) continue;
    if (exitLock(l.resource, runId)) released.push(l.resource);
  }
  return released;
}
