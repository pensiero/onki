/**
 * Turns the plaintext in .secret into the hash that ships to the cluster.
 *   npm run hash-password -- "$(cat ../.secret)"
 */
import { hashPassword } from './auth.js';

const password = process.argv[2];
if (!password) {
  console.error('usage: npm run hash-password -- <password>');
  process.exit(2);
}
console.log(hashPassword(password.trim()));
