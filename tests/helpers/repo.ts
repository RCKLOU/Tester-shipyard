import fs from 'node:fs';
import path from 'node:path';
import { git } from '../../src/core/git.js';

function must(r: { code: number; err: string }, what: string): void {
  if (r.code !== 0) throw new Error(`${what} failed: ${r.err}`);
}

/** Creates a repo at `dir` with one commit holding `files`. */
export function makeRepo(
  dir: string,
  files: Record<string, string>,
  opts: { message?: string } = {},
): { dir: string; sha: string } {
  fs.mkdirSync(dir, { recursive: true });
  must(git(['init', '-q', '-b', 'main'], dir), 'git init');
  must(git(['config', 'user.name', 'Fixture User'], dir), 'git config name');
  // Built at run time so no email-like literal appears in source.
  must(git(['config', 'user.email', ['fixture', 'example.invalid'].join('@')], dir), 'git config email');
  must(git(['config', 'core.autocrlf', 'false'], dir), 'git config autocrlf');
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  must(git(['add', '-A'], dir), 'git add');
  must(git(['commit', '-q', '-m', opts.message ?? 'fixture'], dir), 'git commit');
  const head = git(['rev-parse', 'HEAD'], dir);
  must(head, 'git rev-parse');
  return { dir, sha: head.out[0]! };
}

export interface OriginEntry {
  pr?: number;
  style: 'merge' | 'squash' | 'direct';
  /** `null` deletes the file; a Buffer is written as raw bytes (for example a Big5 file). */
  files: Record<string, string | Buffer | null>;
  date?: string;
}

function writeFiles(dir: string, files: Record<string, string | Buffer | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(dir, ...rel.split('/'));
    if (content === null) {
      fs.rmSync(p);
      continue;
    }
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
}

function identify(dir: string): void {
  must(git(['config', 'user.name', 'Fixture User'], dir), 'git config name');
  // Built at run time so no email-like literal appears in source.
  must(git(['config', 'user.email', ['fixture', 'example.invalid'].join('@')], dir), 'git config email');
  must(git(['config', 'core.autocrlf', 'false'], dir), 'git config autocrlf');
}

function revParse(dir: string, rev: string): string {
  const r = git(['rev-parse', rev], dir);
  must(r, `git rev-parse ${rev}`);
  return r.out[0]!;
}

/**
 * Builds a bare origin `<dir>/origin.git` whose main branch has one commit per `history` entry
 * (after an initial empty commit), with GitHub-style subjects. `shas[i]` is the first-parent commit of entry i.
 */
export function makeOrigin(dir: string, history: OriginEntry[]): { origin: string; shas: string[] } {
  const work = path.join(dir, 'origin-work');
  const origin = path.join(dir, 'origin.git');
  fs.mkdirSync(work, { recursive: true });
  must(git(['init', '-q', '-b', 'main'], work), 'git init');
  identify(work);
  must(git(['commit', '-q', '--allow-empty', '-m', 'init'], work), 'git commit init');
  const shas: string[] = [];
  history.forEach((h, i) => {
    const env = h.date ? { GIT_AUTHOR_DATE: h.date, GIT_COMMITTER_DATE: h.date } : undefined;
    const pr = h.pr ?? i + 1;
    const title = `Change ${pr}`;
    if (h.style === 'merge') {
      must(git(['checkout', '-q', '-b', `feat-${pr}`], work), 'git checkout feature');
      writeFiles(work, h.files);
      must(git(['add', '-A'], work), 'git add');
      must(git(['commit', '-q', '-m', title], work, env), 'git commit feature');
      must(git(['checkout', '-q', 'main'], work), 'git checkout main');
      const subject = `Merge pull request #${pr} from me/feat-${pr}`;
      must(git(['merge', '-q', '--no-ff', '-m', subject, '-m', title, `feat-${pr}`], work, env), 'git merge');
    } else {
      writeFiles(work, h.files);
      must(git(['add', '-A'], work), 'git add');
      const subject = h.style === 'squash' ? `${title} (#${pr})` : `Direct change ${i + 1}`;
      must(git(['commit', '-q', '-m', subject], work, env), 'git commit');
    }
    shas.push(revParse(work, 'HEAD'));
  });
  must(git(['clone', '-q', '--bare', work, origin]), 'git clone --bare');
  return { origin, shas };
}

/**
 * Adds `refs/pull/<pr>/head` (one commit with `files` on top of main's `baseIndex`-th history commit,
 * default the last) and `refs/pull/<pr>/merge` (a merge of it into that commit) to a bare origin.
 */
export function addPullRef(origin: string, pr: number, files: Record<string, string>, baseIndex?: number): void {
  const list = git(['rev-list', '--first-parent', '--reverse', 'main'], origin);
  must(list, 'git rev-list');
  const history = list.out.slice(1); // drop the initial commit
  const base = baseIndex === undefined ? history[history.length - 1]! : history[baseIndex]!;
  const work = `${origin}-pr-${pr}`;
  must(git(['-c', 'core.autocrlf=false', 'clone', '-q', origin, work]), 'git clone');
  identify(work);
  must(git(['checkout', '-q', '--detach', base], work), 'git checkout base');
  writeFiles(work, files);
  must(git(['add', '-A'], work), 'git add');
  must(git(['commit', '-q', '-m', `PR ${pr} work`], work), 'git commit');
  const head = revParse(work, 'HEAD');
  must(git(['checkout', '-q', '--detach', base], work), 'git checkout base');
  must(git(['merge', '-q', '--no-ff', '-m', `Preview of PR ${pr}`, head], work), 'git merge');
  const merge = revParse(work, 'HEAD');
  must(git(['push', '-q', origin, `${head}:refs/pull/${pr}/head`, `${merge}:refs/pull/${pr}/merge`], work), 'git push');
  fs.rmSync(work, { recursive: true, force: true });
}

/**
 * Azure DevOps variant of addPullRef: pushes only `refs/pull/<pr>/merge` (there is no `/head` ref);
 * the PR head is the merge commit's second parent.
 */
export function addAzurePullRef(origin: string, pr: number, files: Record<string, string>, baseIndex?: number): void {
  const list = git(['rev-list', '--first-parent', '--reverse', 'main'], origin);
  must(list, 'git rev-list');
  const history = list.out.slice(1);
  const base = baseIndex === undefined ? history[history.length - 1]! : history[baseIndex]!;
  const work = `${origin}-pr-${pr}`;
  must(git(['-c', 'core.autocrlf=false', 'clone', '-q', origin, work]), 'git clone');
  identify(work);
  must(git(['checkout', '-q', '--detach', base], work), 'git checkout base');
  writeFiles(work, files);
  must(git(['add', '-A'], work), 'git add');
  must(git(['commit', '-q', '-m', `PR ${pr} work`], work), 'git commit');
  const head = revParse(work, 'HEAD');
  must(git(['checkout', '-q', '--detach', base], work), 'git checkout base');
  must(git(['merge', '-q', '--no-ff', '-m', `Preview of PR ${pr}`, head], work), 'git merge');
  const merge = revParse(work, 'HEAD');
  must(git(['push', '-q', origin, `${merge}:refs/pull/${pr}/merge`], work), 'git push');
  fs.rmSync(work, { recursive: true, force: true });
}

/**
 * GitLab variant of addPullRef: pushes only `refs/merge-requests/<mr>/head` (one commit with `files`
 * on top of main's `baseIndex`-th history commit, default the last). GitLab has no merge ref to fetch here.
 */
export function addMergeRequestRef(origin: string, mr: number, files: Record<string, string>, baseIndex?: number): void {
  const list = git(['rev-list', '--first-parent', '--reverse', 'main'], origin);
  must(list, 'git rev-list');
  const history = list.out.slice(1);
  const base = baseIndex === undefined ? history[history.length - 1]! : history[baseIndex]!;
  const work = `${origin}-mr-${mr}`;
  must(git(['-c', 'core.autocrlf=false', 'clone', '-q', origin, work]), 'git clone');
  identify(work);
  must(git(['checkout', '-q', '--detach', base], work), 'git checkout base');
  writeFiles(work, files);
  must(git(['add', '-A'], work), 'git add');
  must(git(['commit', '-q', '-m', `MR ${mr} work`], work), 'git commit');
  must(git(['push', '-q', origin, `HEAD:refs/merge-requests/${mr}/head`], work), 'git push');
  fs.rmSync(work, { recursive: true, force: true });
}
