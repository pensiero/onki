/**
 * Asks for a password and keeps its hash in the database. From then on onki asks
 * for it, and other devices can reach it.
 *   npm run set-password
 */
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { setPassword } from './auth.js';

const MIN_LENGTH = 10;

let silent = false;
const output = new Writable({
  write(chunk, _encoding, done) {
    if (!silent) process.stdout.write(chunk);
    done();
  },
});
const terminal = createInterface({ input: process.stdin, output, terminal: process.stdin.isTTY });
// Ctrl-C, or an input that ends early, is a way out and not an error.
terminal.on('close', () => process.exit(1));

/** Typed without being shown. */
async function ask(question: string): Promise<string> {
  process.stdout.write(question);
  silent = true;
  const answer = await terminal.question('');
  silent = false;
  process.stdout.write('\n');
  return answer.trim();
}

if (process.env.ONKI_PASSWORD_HASH) {
  console.error('ONKI_PASSWORD_HASH is set here, and it wins over a password set this way. Remove it first.');
  process.exit(1);
}

for (;;) {
  const password = await ask('New password (it stays hidden as you type): ');
  if (password.length < MIN_LENGTH) {
    console.log('Use at least ' + MIN_LENGTH + ' characters.');
    continue;
  }
  if ((await ask('Again: ')) !== password) {
    console.log('The two are different.');
    continue;
  }
  setPassword(password);
  console.log('Password set. If onki is running, stop it and start it again.');
  process.exit(0);
}
