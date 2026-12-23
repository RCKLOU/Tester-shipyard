import readline from 'node:readline';

/** True only when both stdin and stdout are real terminals. */
export function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** Write a line for the human to stderr (stdout stays reserved for the JSON result). */
export function say(text: string): void {
  process.stderr.write(text + '\n');
}

/** Ask one question on stderr and read one line from stdin. Resolves '' if stdin closes. */
export function prompt(q: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    let answered = false;
    rl.on('close', () => {
      if (!answered) resolve('');
    });
    rl.question(q, (a) => {
      answered = true;
      rl.close();
      resolve(a);
    });
  });
}
