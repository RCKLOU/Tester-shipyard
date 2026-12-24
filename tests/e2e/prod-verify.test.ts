import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { git } from '../../src/core/git.js';
import { loadRun, saveTask } from '../../src/core/run.js';
import { deploymentsDir } from '../../src/core/store.js';
import * as tty from '../../src/core/tty.js';
import { atFinal, filledChecklist, formal, sy } from '../helpers/after-deploy.js';
import { hasChromium } from '../helpers/browser.js';
import { tmp } from '../helpers/project.js';
import { prBody } from '../helpers/prodverify.js';

vi.mock('../../src/core/tty.js', () => ({
  isInteractive: vi.fn(() => true),
  prompt: vi.fn(async () => ''),
  say: vi.fn(),
}));

let home: string;
let work: string;
const saved = process.env.SHIPYARD_HOME;
beforeEach(() => {
  home = tmp('shipyard-pve-home-');
  work = tmp('shipyard-pve-work-');
  process.env.SHIPYARD_HOME = home;
  vi.mocked(tty.isInteractive).mockReturnValue(true);
});
afterEach(() => {
  delete process.env.TEST_TGZ;
  if (saved === undefined) delete process.env.SHIPYARD_HOME;
  else process.env.SHIPYARD_HOME = saved;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

/** The production check opens a visible window, so it needs Chromium and (on Linux) a display. */
const hasDisplay = (): boolean => process.platform !== 'linux' || Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY);

const history = (): Record<string, unknown>[] => {
  const f = path.join(deploymentsDir(), 'demo', 'prod', 'history.jsonl');
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
};

test.skipIf(!hasChromium() || !hasDisplay())(
  'read-only production check: plan, confirm, headed session, evidence, then report-verify cites manual+machine',
  async () => {
    const s = await atFinal({ home, work });
    const id = s.id;
    expect((await formal(['report-deploy', '--run-id', id, '--result', 'success'])).status).toBe('DONE');

    // a localhost page stands in for production; the run's source clone says which pages exist
    const srv = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><p id="m">hello</p></body></html>');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}/app/`;
    try {
      const cfgFile = path.join(s.dir, 'source', 'shipyard.config.json');
      fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, 'utf8')), prod_verify: { page_extensions: ['.html'] } }));
      fs.writeFileSync(path.join(s.dir, 'source', 'list.html'), '<html></html>');
      // the plan reads the committed config of the clone
      const src = path.join(s.dir, 'source');
      git(['add', '-A'], src);
      git(['-c', 'user.name=tester', '-c', 'user.email=tester.invalid', 'commit', '-m', 'pages'], src);
      fs.mkdirSync(path.join(s.dir, 'scope'), { recursive: true });
      fs.writeFileSync(
        path.join(s.dir, 'scope', 'source.json'),
        JSON.stringify({ prs: [{ pr: 'PR101', number: 101, title: 'PR101', merge_commit: 'x', merged_at: null, commits: [], files: [] }] }),
      );
      fs.writeFileSync(
        path.join(s.dir, 'scope', 'pr-details.json'),
        JSON.stringify({ prs: [{ pr: 'PR101', title: 'PR101', state: 'MERGED', base: 'main', merged_at: '2026-01-02T03:04:05Z', body: prBody({ rows: [['clerk', 'list.html', 'open', 'page shows', 'no']] }) }] }),
      );
      const run = loadRun(id);
      run.task.testing_scope = { prs: ['PR101'], unmapped_commits: 0, commit_range: 'a..b' };
      saveTask(run);

      const planned = await sy('prod-verify', '--run-id', id, '--url', base);
      expect(planned.status, JSON.stringify(planned)).toBe('NEED_USER');
      expect(planned.cases).toBe(1);
      expect(fs.existsSync(path.join(s.dir, 'prod-verify', 'steps.md'))).toBe(true);
      expect(fs.existsSync(path.join(s.dir, 'delivery', 'prod-verify'))).toBe(false);

      const confirmed = await formal(['confirm-prod-verify', '--run-id', id]);
      expect(confirmed.status, JSON.stringify(confirmed)).toBe('DONE');

      const opened = await sy('browser', 'open', '--run-id', id, '--session', 'p1', '--url', base, '--mode', 'prod-readonly');
      expect(opened.status, JSON.stringify(opened)).toBe('PASS');
      try {
        const ran = await sy('browser', 'run-cases', '--run-id', id, '--session', 'p1', '--cases', path.join(s.dir, 'prod-verify', 'cases.json'));
        expect(ran.status, JSON.stringify(ran)).toBe('PASS');
        expect((await sy('browser', 'finish', '--run-id', id, '--session', 'p1')).status).toBe('PASS');
      } finally {
        expect((await sy('browser', 'close', '--run-id', id, '--session', 'p1')).status).toBe('PASS');
      }

      const ev = await sy('prod-evidence', '--run-id', id, '--session', 'p1');
      expect(ev.status, JSON.stringify(ev)).toBe('DONE');
      expect(ev.result).toBe('PASS');
      expect(fs.existsSync(path.join(s.dir, 'evidence', 'prod-verify', 'p1.json'))).toBe(true);
      expect(fs.readFileSync(path.join(s.dir, 'browser', 'p1', 'steps.jsonl'), 'utf8')).not.toContain('hello');

      const f = path.join(work, 'verified.json');
      fs.writeFileSync(f, JSON.stringify(filledChecklist(id)));
      const verified = await formal(['report-verify', '--run-id', id, '--result', 'pass', '--path', f, '--prod-evidence', 'p1']);
      expect(verified.status, JSON.stringify(verified)).toBe('DONE');
      expect(loadRun(id).state.status).toBe('VERIFIED');
      expect(history().filter((h) => h.event === 'verified-checks')).toMatchObject([{ run_id: id, evidence_source: 'manual+machine' }]);
    } finally {
      await new Promise<void>((r) => {
        srv.closeAllConnections();
        srv.close(() => r());
      });
    }
  },
  240000,
);
