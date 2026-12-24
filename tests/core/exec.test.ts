import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { killTree, processStart, runShell, shellQuote } from '../../src/core/exec.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shipyard-exec-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

const node = (code: string): string => `node -e "${code.replace(/"/g, '\\"')}"`;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('runShell returns the exit code and the last two non-empty lines, and logs everything', async () => {
  const log = path.join(dir, 'out dir', 'run.log');
  const r = await runShell(node("console.log('one');console.log('two');console.log('');console.log('three');process.exit(4)"), { cwd: dir, logFile: log });
  expect(r).toMatchObject({ code: 4, timedOut: false, tail: ['two', 'three'] });
  const text = fs.readFileSync(log, 'utf8');
  for (const w of ['one', 'two', 'three']) expect(text).toContain(w);
});

test('runShell keeps stderr in the log and the tail', async () => {
  const log = path.join(dir, 'a.log');
  const r = await runShell(node("console.error('to-stderr')"), { cwd: dir, logFile: log });
  expect(r.tail).toEqual(['to-stderr']);
  expect(fs.readFileSync(log, 'utf8')).toContain('to-stderr');
});

test('runShell passes env and runs in cwd', async () => {
  const log = path.join(dir, 'a.log');
  const r = await runShell(node("console.log(process.env.SHIPYARD_X + '|' + process.cwd())"), { cwd: dir, env: { SHIPYARD_X: 'hello' }, logFile: log });
  expect(r.code).toBe(0);
  expect(fs.readFileSync(log, 'utf8').trim()).toBe(`hello|${fs.realpathSync(dir)}`);
});

test('runShell masks secret-like text in the log and the tail', async () => {
  // Built at run time so no credential-like literal sits in the source.
  const secret = `${['pass', 'word'].join('')}=hunter22x`;
  const log = path.join(dir, 'a.log');
  const r = await runShell(node(`console.log('${secret}')`), { cwd: dir, logFile: log });
  expect(fs.readFileSync(log, 'utf8')).not.toContain('hunter22x');
  expect(r.tail.join('\n')).not.toContain('hunter22x');
  expect(r.tail.join('\n')).toContain('***');
});

test('shellQuote posix: exact output, a quote closes, escapes and reopens', () => {
  const q = (v: string) => shellQuote(v, 'posix');
  expect(q("x'; id; '")).toBe(String.raw`'x'\''; id; '\'''`);
  expect(q('$(id)')).toBe("'$(id)'");
  expect(q('`id`')).toBe("'`id`'");
  expect(q('a; b && c | d')).toBe("'a; b && c | d'");
  expect(q('a\nb')).toBe("'a\nb'");
  expect(q('')).toBe("''");
  expect(() => q('a\0b')).toThrow(expect.objectContaining({ code: 'UNSAFE_VAR_VALUE', message: 'value' }));
});

test('shellQuote win32: double quotes, exact output, unsafe values refused by variable name only', () => {
  const q = (v: string) => shellQuote(v, 'win32', 'target');
  expect(q('a b & c | d < e > f ; $(id) ' + "'" + '`')).toBe('"a b & c | d < e > f ; $(id) ' + "'" + '`"');
  expect(q(String.raw`C:\dir\ `.trimEnd())).toBe(String.raw`"C:\dir\\"`);
  expect(q(String.raw`C:\dir\file`)).toBe(String.raw`"C:\dir\file"`);
  for (const bad of ['say "hi"', '%PATH%', 'bang!', 'a^b', 'a\rb', 'a\nb', 'a\0b']) {
    expect(() => q(bad)).toThrow(expect.objectContaining({ code: 'UNSAFE_VAR_VALUE', message: 'target' }));
  }
  try {
    q('secret"value');
  } catch (e) {
    expect((e as Error).message).not.toContain('secret');
  }
});

test('{{var}} with spaces and shell metacharacters reaches the program as one argv entry', async () => {
  const script = path.join(dir, 'args.js');
  fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)));');
  const value = 'a b & c | d < e > f ; $HOME two  spaces';
  const log = path.join(dir, 'a.log');
  const r = await runShell('node args.js {{v}} {{w}}', { cwd: dir, vars: { v: value, w: "it's" }, logFile: log });
  expect(r.code).toBe(0);
  expect(JSON.parse(fs.readFileSync(log, 'utf8'))).toEqual([value, "it's"]);
  expect(fs.readdirSync(dir).sort()).toEqual(['a.log', 'args.js']); // no redirection created a file
});

test('runShell refuses an unsafe value before anything runs', async () => {
  await expect(runShell('node -e "require(\'fs\').writeFileSync(\'ran.txt\',\'x\')" {{v}}', { cwd: dir, vars: { v: 'a\0b' } })).rejects.toThrow(expect.objectContaining({ code: 'UNSAFE_VAR_VALUE', message: 'v' }));
  expect(fs.existsSync(path.join(dir, 'ran.txt'))).toBe(false);
});

test('processStart: same text for the same live process, gone for an ended one', async () => {
  const a = processStart(process.pid);
  expect(['gone', 'unknown']).not.toContain(a);
  expect(processStart(process.pid)).toBe(a);
  const r = await runShell(node("console.log(process.pid)"), { cwd: dir, logFile: path.join(dir, 'p.log') });
  expect(r.code).toBe(0);
  const dead = Number(fs.readFileSync(path.join(dir, 'p.log'), 'utf8').trim());
  expect(processStart(dead)).toBe('gone');
});

test('{{var}} with an unknown name is left as written; a value with a NUL is refused', async () => {
  const r = await runShell('echo {{nope}}', { cwd: dir, vars: { v: 'x' }, logFile: path.join(dir, 'a.log') });
  expect(fs.readFileSync(path.join(dir, 'a.log'), 'utf8')).toContain('{{nope}}');
  expect(r.code).toBe(0);
  await expect(runShell('echo {{v}}', { cwd: dir, vars: { v: 'a\0b' } })).rejects.toThrow(expect.objectContaining({ code: 'UNSAFE_VAR_VALUE' }));
});

test('a timeout kills the whole process tree and reports timedOut', async () => {
  const grandchild = "setInterval(()=>{},1000)";
  const parent = `const c=require('child_process').spawn(process.execPath,['-e','${grandchild}'],{stdio:'ignore'});console.log('gc='+c.pid);setInterval(()=>{},1000)`;
  const log = path.join(dir, 'a.log');
  const started = Date.now();
  const r = await runShell(node(parent), { cwd: dir, logFile: log, timeoutMs: 2000 });
  expect(r.timedOut).toBe(true);
  expect(Date.now() - started).toBeLessThan(15000);
  const gc = Number(/gc=(\d+)/.exec(fs.readFileSync(log, 'utf8'))?.[1]);
  expect(gc).toBeGreaterThan(0);
  for (let i = 0; i < 40 && alive(gc); i++) await new Promise((res) => setTimeout(res, 100));
  expect(alive(gc)).toBe(false);
});

test('a detached command returns its pid at once and keeps running until killTree', async () => {
  const log = path.join(dir, 'a.log');
  const r = await runShell(node("console.log('up');setInterval(()=>{},1000)"), { cwd: dir, logFile: log, detached: true });
  expect(r.code).toBe(0);
  expect(r.pid).toBeGreaterThan(0);
  for (let i = 0; i < 40 && !fs.readFileSync(log, 'utf8').includes('up'); i++) await new Promise((res) => setTimeout(res, 100));
  expect(fs.readFileSync(log, 'utf8')).toContain('up');
  expect(alive(r.pid!)).toBe(true);
  killTree(r.pid!);
  for (let i = 0; i < 40 && alive(r.pid!); i++) await new Promise((res) => setTimeout(res, 100));
  expect(alive(r.pid!)).toBe(false);
});
