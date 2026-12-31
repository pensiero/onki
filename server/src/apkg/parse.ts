/**
 * Reads an Anki `.apkg` export (package format v3) into plain objects.
 *
 * What this deliberately does NOT read: scheduling state. Not `cards.type`,
 * `queue`, `due`, `ivl`, `factor`, `reps`, `lapses`, and not `revlog` at all.
 * onki starts every card from zero and owns scheduling from then on. The only
 * columns taken from `cards` are `nid`, `did` and `ord`, because a note carries
 * no deck reference of its own — the deck lives on the card.
 */

import { unzipSync } from 'fflate';
import { decompress as zstdDecompress } from 'fzstd';
import Database from 'better-sqlite3';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stringField, varintField, readFields } from './protobuf.js';

export interface ParsedTemplate { ord: number; name: string; qfmt: string; afmt: string; }
export interface ParsedNotetype { id: number; name: string; fieldNames: string[]; templates: ParsedTemplate[]; css: string; }
export interface ParsedNote { guid: string; notetypeId: number; deckId: number; tags: string[]; fields: string[]; }
export interface ParsedDeck { id: number; name: string; }
export interface ParsedMedia { name: string; sha1: string; data: Uint8Array; }
export interface ParsedPackage {
  version: number;
  crt: number;
  creationOffsetMinutes: number | null;
  decks: ParsedDeck[];
  notetypes: ParsedNotetype[];
  notes: ParsedNote[];
  media: Map<string, ParsedMedia>;
}

export class ApkgError extends Error {}

/**
 * Constructs onki refuses rather than rendering wrong. Anki's template dialect
 * is much larger than what we support; refusing loudly by name is the whole
 * point — a future deck should fail at import with a clear message instead of
 * silently rendering something subtly incorrect.
 */
const UNSUPPORTED_TEMPLATE_CONSTRUCTS: { pattern: RegExp; label: string }[] = [
  { pattern: /\{\{\s*cloze:/i, label: '{{cloze:…}} (cloze deletion)' },
  { pattern: /\{\{\s*type:/i, label: '{{type:…}} (typed answer)' },
  { pattern: /\{\{\s*[#^]/, label: '{{#Field}} / {{^Field}} (conditional section)' },
  { pattern: /\{\{\s*furigana:/i, label: '{{furigana:…}}' },
  { pattern: /\{\{\s*(kana|kanji|hint|text|tts)\s*:/i, label: 'a field filter ({{kana:}}, {{hint:}}, {{tts:}} …)' },
];

const NOTE_CLOZE = /\{\{c\d+::/;

export function parseApkg(zipBytes: Uint8Array): ParsedPackage {
  let entries: ReturnType<typeof unzipSync>;
  try {
    entries = unzipSync(zipBytes);
  } catch {
    throw new ApkgError('This is not an Anki deck. Choose a file that ends in .apkg.');
  }

  const metaRaw = entries['meta'];
  if (!metaRaw) {
    throw new ApkgError(
      'This file has no `meta` entry, so it is a legacy Anki package (pre-2021). ' +
        'onki reads the modern format only. Re-export from Anki with "Support older Anki versions" unticked.',
    );
  }
  const version = varintField(metaRaw, 1) ?? 0;
  if (version !== 3) {
    throw new ApkgError(`Unsupported Anki package version ${version}. onki supports version 3 only.`);
  }

  const collectionRaw = entries['collection.anki21b'];
  if (!collectionRaw) {
    // collection.anki2 in a v3 package is a deliberate decoy: an empty
    // schema-11 database so that old clients fail with a version error rather
    // than silently reporting an empty deck. Never read it.
    throw new ApkgError('Package version 3 but no `collection.anki21b` entry. The file looks corrupt.');
  }

  const dbBytes = zstdDecompress(collectionRaw);
  const dir = mkdtempSync(join(tmpdir(), 'onki-apkg-'));
  const dbPath = join(dir, 'collection.db');
  try {
    writeFileSync(dbPath, dbBytes);
    const db = openCollection(dbPath);
    try {
      return {
        version,
        ...readCollection(db),
        media: readMedia(entries),
      };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Anki's schema declares `COLLATE unicase` on `notetypes.name`, `fields.name`,
 * `decks.name` and `templates.name`. That collation exists only inside Anki's
 * own SQLite build, and better-sqlite3 exposes no API to register one — there is
 * no `createCollation`. In practice every query we issue plans as a scan or a
 * primary-key lookup and never needs it, but that depends on the query planner
 * rather than on anything we control. So: probe first, and if the probe throws,
 * rewrite the schema on our throwaway copy to drop the collation. The original
 * .apkg is never touched.
 */
function openCollection(dbPath: string): Database.Database {
  let db = new Database(dbPath);
  try {
    db.prepare('select id, name from notetypes').all();
    db.prepare('select ntid, ord, name, config from templates').all();
    db.prepare('select ntid, ord, name from fields').all();
    db.prepare('select id, name from decks').all();
    return db;
  } catch (err) {
    if (!/no such collation sequence/i.test(String(err))) throw err;
    db.close();
    db = new Database(dbPath);
    // better-sqlite3 13 opens every database in SQLite's defensive mode, which
    // ignores `writable_schema`. Lifted for this copy only, and for this one edit.
    db.unsafeMode(true);
    db.pragma('writable_schema = ON');
    db.prepare("update sqlite_master set sql = replace(sql, ' COLLATE unicase', '') where sql like '%COLLATE unicase%'").run();
    db.pragma('writable_schema = OFF');
    db.close();
    return new Database(dbPath, { readonly: true });
  }
}

function readCollection(db: Database.Database) {
  const col = db.prepare('select crt from col limit 1').get() as { crt: number } | undefined;
  const crt = col?.crt ?? 0;

  const offsetRow = db.prepare("select val from config where key = 'creationOffset'").get() as { val: Buffer } | undefined;
  const creationOffsetMinutes = offsetRow ? Number(offsetRow.val.toString('utf8')) : null;

  const decks: ParsedDeck[] = (db.prepare('select id, name from decks').all() as { id: number; name: string }[]).map((d) => ({
    id: d.id,
    // Anki separates deck-tree levels with \x1f in schema 18.
    name: d.name.replace(/\x1f/g, ' :: '),
  }));

  // Enumerate note types from `notetypes` and inner-join outward. The `fields`
  // and `templates` tables in a real export also contain orphan rows for stock
  // note types (Basic, Cloze, Image Occlusion) whose parent row was removed —
  // enumerating from `fields` hallucinates note types that do not exist.
  const notetypeRows = db.prepare('select id, name, config from notetypes').all() as { id: number; name: string; config: Buffer }[];
  const fieldRows = db.prepare('select ntid, ord, name from fields').all() as { ntid: number; ord: number; name: string }[];
  const templateRows = db.prepare('select ntid, ord, name, config from templates').all() as { ntid: number; ord: number; name: string; config: Buffer }[];

  const notetypes: ParsedNotetype[] = notetypeRows.map((nt) => {
    const fieldNames = fieldRows
      .filter((f) => f.ntid === nt.id)
      .sort((a, b) => a.ord - b.ord)
      .map((f) => f.name);

    const templates: ParsedTemplate[] = templateRows
      .filter((t) => t.ntid === nt.id)
      .sort((a, b) => a.ord - b.ord)
      .map((t) => ({
        ord: t.ord,
        name: t.name,
        qfmt: stringField(new Uint8Array(t.config), 1) ?? '',
        afmt: stringField(new Uint8Array(t.config), 2) ?? '',
      }));

    return { id: nt.id, name: nt.name, fieldNames, templates, css: stringField(new Uint8Array(nt.config), 3) ?? '' };
  });

  for (const nt of notetypes) {
    for (const tpl of nt.templates) {
      const combined = `${tpl.qfmt}\n${tpl.afmt}`;
      for (const { pattern, label } of UNSUPPORTED_TEMPLATE_CONSTRUCTS) {
        if (pattern.test(combined)) {
          throw new ApkgError(
            `Note type "${nt.name}", card template "${tpl.name}" uses ${label}, which onki does not render. ` +
              'Refusing the import rather than showing you something subtly wrong.',
          );
        }
      }
    }
  }

  // The deck lives on the card, not the note. Only nid/did/ord are read.
  const cardRows = db.prepare('select nid, did, ord from cards').all() as { nid: number; did: number; ord: number }[];
  const deckByNote = new Map<number, number>();
  for (const c of cardRows) {
    if (c.ord !== 0) continue; // onki generates one card per note, from template 0
    if (!deckByNote.has(c.nid)) deckByNote.set(c.nid, c.did);
  }

  const noteRows = db.prepare('select id, guid, mid, tags, flds from notes').all() as {
    id: number; guid: string; mid: number; tags: string; flds: string;
  }[];

  const notes: ParsedNote[] = [];
  for (const n of noteRows) {
    const deckId = deckByNote.get(n.id);
    if (deckId === undefined) continue; // no template-0 card: not ours to import
    if (NOTE_CLOZE.test(n.flds)) {
      throw new ApkgError(
        'This deck contains cloze deletions ({{c1::…}}), which onki does not support. ' +
          'One note generating several cards by ordinal is either implemented correctly or left alone; ' +
          'there is no useful half-measure.',
      );
    }
    notes.push({
      guid: n.guid,
      notetypeId: n.mid,
      deckId,
      tags: n.tags.split(' ').map((t) => t.trim()).filter(Boolean),
      fields: n.flds.split('\x1f'),
    });
  }

  return { crt, creationOffsetMinutes, decks, notetypes, notes };
}

/**
 * The v3 media index is a zstd-compressed protobuf `MediaEntries`, not the
 * legacy `{"0": "name.mp3"}` JSON map. Numeric filenames in the zip are indices
 * into that list, and each blob is individually zstd-compressed.
 */
function readMedia(entries: Record<string, Uint8Array>): Map<string, ParsedMedia> {
  const out = new Map<string, ParsedMedia>();
  const indexRaw = entries['media'];
  if (!indexRaw) return out;

  const index = zstdDecompress(indexRaw);
  let i = 0;
  for (const entry of readFields(index)) {
    if (entry.field !== 1 || entry.kind !== 'bytes') continue;
    let name = '';
    let sha1 = '';
    for (const f of readFields(entry.value)) {
      if (f.field === 1 && f.kind === 'bytes') name = new TextDecoder().decode(f.value);
      if (f.field === 3 && f.kind === 'bytes') sha1 = Buffer.from(f.value).toString('hex');
    }
    const blob = entries[String(i)];
    i += 1;
    if (!name || !blob) continue;
    out.set(name, { name, sha1, data: zstdDecompress(blob) });
  }
  return out;
}
