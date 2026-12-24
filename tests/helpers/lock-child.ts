import { enterLock } from '../../src/core/locks.js';

const [home, resource, runId, startAt] = process.argv.slice(2);
process.env.SHIPYARD_HOME = home;
// Busy-wait until the shared start time so all children contend at once.
const t = Number(startAt);
while (Number.isFinite(t) && Date.now() < t) {
  /* spin */
}
const r = enterLock(resource, runId);
process.stdout.write(JSON.stringify({ runId, ...r }) + '\n');
