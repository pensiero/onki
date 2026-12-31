/**
 * Headless importer. Phase 0 of the build: turns an .apkg into onki.db plus a
 * media directory, with no server and no UI, so the riskiest parsing work can
 * be verified against a real export before anything is built on top of it.
 *
 *   npm run import -- apkg/jap4.apkg
 */
import { readFileSync } from 'node:fs';
import { importApkg, ApkgError } from './importer.js';
import { DATA_DIR } from './config.js';

const path = process.argv[2];
if (!path) {
  console.error('usage: npm run import -- <path-to.apkg>');
  process.exit(2);
}

try {
  const started = Date.now();
  const reports = importApkg(new Uint8Array(readFileSync(path)));
  console.log('Imported ' + path + ' into ' + DATA_DIR + ' in ' + (Date.now() - started) + 'ms\n');
  for (const r of reports) {
    console.log('  ' + r.deckName);
    console.log('    created   ' + r.notesCreated);
    console.log('    updated   ' + r.notesUpdated);
    console.log('    unchanged ' + r.notesUnchanged);
    console.log('    hidden    ' + r.notesHidden);
    if (r.mediaWritten) console.log('    media     ' + r.mediaWritten + ' files, ' + (r.mediaBytes / 1048576).toFixed(2) + ' MB');
    for (const w of r.warnings) console.log('    warning:  ' + w);
  }
} catch (err) {
  if (err instanceof ApkgError) {
    console.error('\nImport refused:\n\n  ' + err.message + '\n');
    process.exit(1);
  }
  throw err;
}
