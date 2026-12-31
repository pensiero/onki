import { createHash } from 'node:crypto';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { getDb, setSetting, getSetting } from './db.js';
import { MEDIA_DIR, CONFIG } from './config.js';
import { parseApkg, ApkgError, type ParsedPackage, type ParsedNotetype } from './apkg/parse.js';
import { renderNote } from './render.js';

export interface ImportReport {
  deckName: string;
  notesCreated: number;
  notesUpdated: number;
  notesUnchanged: number;
  notesHidden: number;
  mediaWritten: number;
  mediaBytes: number;
  warnings: string[];
}

const MIME: Record<string, string> = {
  mp3: 'audio/mpeg', ogg: 'audio/ogg', m4a: 'audio/mp4', wav: 'audio/wav',
  opus: 'audio/opus', flac: 'audio/flac', webm: 'audio/webm',
};

export function importApkg(bytes: Uint8Array, deviceOffsetMinutes?: number): ImportReport[] {
  const pkg = parseApkg(bytes);
  const db = getDb();

  // The day anchor is adopted once, on the first import, then never again — a
  // later one from a different machine must not silently move "what counts as
  // today" underneath existing history. The device that is importing knows its
  // own time zone; the .apkg knows its author's, which for a shared deck is
  // somebody else's, so it is asked second.
  if (getSetting('rollover_hour') === null) setSetting('rollover_hour', String(CONFIG.defaultRolloverHour));
  if (getSetting('anchor_offset_minutes') === null) {
    const fromFile = pkg.creationOffsetMinutes !== null ? -pkg.creationOffsetMinutes : CONFIG.defaultAnchorOffsetMinutes;
    setSetting('anchor_offset_minutes', String(deviceOffsetMinutes ?? fromFile));
  }

  const run = db.transaction((): ImportReport[] => {
    const mediaStats = writeMedia(pkg);
    const notetypes = new Map(pkg.notetypes.map((nt) => [nt.id, nt]));
    const deckNames = new Map(pkg.decks.map((d) => [d.id, d.name]));

    const byDeck = new Map<number, ParsedPackage['notes']>();
    for (const note of pkg.notes) {
      if (!byDeck.has(note.deckId)) byDeck.set(note.deckId, []);
      byDeck.get(note.deckId)!.push(note);
    }

    const reports: ImportReport[] = [];
    let first = true;
    for (const [ankiDeckId, notes] of byDeck) {
      const report = importDeck(ankiDeckId, deckNames.get(ankiDeckId) ?? 'Imported deck', notes, notetypes, mediaStats.byName);
      if (first) {
        report.mediaWritten = mediaStats.written;
        report.mediaBytes = mediaStats.bytes;
        first = false;
      }
      reports.push(report);
    }
    if (reports.every((r) => r.notesCreated + r.notesUpdated + r.notesUnchanged === 0)) {
      throw new ApkgError('No card in this file has text in its question, and onki does not show pictures.');
    }
    return reports;
  });

  return run();
}

function writeMedia(pkg: ParsedPackage): { written: number; bytes: number; byName: Map<string, string> } {
  const db = getDb();
  // A filename belongs to its deck, not to the collection: two shared decks can
  // each hold a `1.mp3`. The column is unique, so the newest file takes the name
  // and the one that had it is kept under its hash.
  const release = db.prepare("update media set filename = sha1 || '-' || filename where filename = ? and sha1 <> ?");
  const insert = db.prepare(
    'insert into media(sha1, filename, ext, bytes, mime) values(?, ?, ?, ?, ?) on conflict(sha1) do update set filename = excluded.filename',
  );
  const byName = new Map<string, string>();
  let written = 0;
  let bytes = 0;
  for (const media of pkg.media.values()) {
    // Content-address on our own hash rather than trusting the index's sha1, so
    // the file on disk and the URL that serves it cannot disagree.
    const sha1 = createHash('sha1').update(media.data).digest('hex');
    const ext = (/\.([a-z0-9]{1,8})$/i.exec(media.name)?.[1] ?? 'bin').toLowerCase();
    const path = join(MEDIA_DIR, sha1 + '.' + ext);
    if (!existsSync(path)) {
      writeFileSync(path, media.data);
      written += 1;
      bytes += media.data.length;
    }
    byName.set(media.name, sha1);
    release.run(media.name, sha1);
    insert.run(sha1, media.name, ext, media.data.length, MIME[ext] ?? 'application/octet-stream');
  }
  return { written, bytes, byName };
}

function importDeck(
  ankiDeckId: number,
  ankiDeckName: string,
  notes: ParsedPackage['notes'],
  notetypes: Map<number, ParsedNotetype>,
  packageMedia: Map<string, string>,
): ImportReport {
  const db = getDb();
  const now = Date.now();
  const warnings: string[] = [];

  // The same deck is one that shares a card with this one, or has none yet. Its id
  // and name are not enough: everybody's Anki has a deck 1 called Default, and
  // taking a stranger's for yours would hide every card you have.
  const guids = new Set(notes.map((n) => n.guid));
  const guidsIn = db.prepare('select guid from notes where deck_id = ?').pluck();
  const candidates = db
    .prepare('select id, name from decks where anki_deck_id = @id or name = @name order by anki_deck_id = @id desc, id')
    .all({ id: ankiDeckId, name: ankiDeckName }) as { id: number; name: string }[];
  const held = candidates.map((d) => ({ ...d, guids: guidsIn.all(d.id) as string[] }));
  let deck: { id: number; name: string } | undefined =
    held.find((d) => d.guids.some((g) => guids.has(g))) ?? held.find((d) => d.guids.length === 0);

  const nameTaken = db.prepare('select 1 from decks where name = ?');
  if (!deck) {
    let name = ankiDeckName;
    for (let n = 2; nameTaken.get(name); n += 1) name = ankiDeckName + ' ' + n;
    const info = db
      .prepare('insert into decks(anki_deck_id, name, new_per_day, paused, priority, created_at) values(?,?,?,0,0,?)')
      .run(ankiDeckId, name, CONFIG.defaultNewPerDay, now);
    deck = { id: Number(info.lastInsertRowid), name };
  } else {
    if (deck.name !== ankiDeckName && !nameTaken.get(ankiDeckName)) deck.name = ankiDeckName;
    db.prepare('update decks set anki_deck_id = ?, name = ? where id = ?').run(ankiDeckId, deck.name, deck.id);
  }

  // What this file calls its clips comes first. The names already held are for an
  // export made without its media.
  const mediaByFilename = new Map([
    ...(db.prepare('select sha1, filename from media').all() as { sha1: string; filename: string }[]).map(
      (m) => [m.filename, m.sha1] as const,
    ),
    ...packageMedia,
  ]);

  const existing = db
    .prepare('select id, guid, deck_id, content_hash, hidden_at, notetype_name, field_names from notes')
    .all() as {
    id: number; guid: string; deck_id: number; content_hash: string; hidden_at: number | null;
    notetype_name: string; field_names: string;
  }[];
  // Across every deck: a note moved to another one in Anki is still that note,
  // and keeps its progress.
  const byGuid = new Map(existing.map((n) => [n.guid, n]));

  // A field rename is refused rather than remapped by ordinal. Silent ordinal
  // remapping is how you end up reviewing romaji as though it were English for
  // three weeks before noticing.
  for (const note of notes) {
    const nt = notetypes.get(note.notetypeId);
    if (!nt) {
      throw new ApkgError('Note ' + note.guid + ' references note type ' + note.notetypeId + ', which is not in this export.');
    }
    const prior = byGuid.get(note.guid);
    if (prior && prior.notetype_name === nt.name) {
      const before: string[] = JSON.parse(prior.field_names);
      const after = nt.fieldNames;
      if (before.length !== after.length || before.some((f, i) => f !== after[i])) {
        throw new ApkgError(
          'Note type "' + nt.name + '" changed its fields since the last import.\n' +
            '  before: ' + before.join(', ') + '\n' +
            '  now:    ' + after.join(', ') + '\n' +
            'Refusing rather than remapping by position, which would silently mis-render every card. ' +
            'Rename the fields back in Anki, or delete the deck in onki and import it fresh.',
        );
      }
    }
  }

  const insertNote = db.prepare(
    'insert into notes(guid, deck_id, notetype_name, field_names, fields, sort_field, prompt, answer_parts, audio_sha1, content_hash, created_at, updated_at) ' +
      'values(@guid,@deckId,@notetypeName,@fieldNames,@fields,@sortField,@prompt,@answerParts,@audioSha1,@contentHash,@now,@now)',
  );
  const updateNote = db.prepare(
    'update notes set deck_id=@deckId, fields=@fields, field_names=@fieldNames, notetype_name=@notetypeName, sort_field=@sortField, ' +
      'prompt=@prompt, answer_parts=@answerParts, audio_sha1=@audioSha1, content_hash=@contentHash, ' +
      'updated_at=@now, hidden_at=null where id=@id',
  );
  const insertCard = db.prepare(
    "insert into cards(note_id, kind, state, created_at) values(?, 'production', 'new', ?) on conflict(note_id, kind) do nothing",
  );
  const linkMedia = db.prepare('insert into note_media(note_id, sha1) values(?, ?) on conflict do nothing');
  const clearMedia = db.prepare('delete from note_media where note_id = ?');

  let created = 0;
  let updated = 0;
  let unchanged = 0;
  let noQuestion = 0;
  let noAnswer = 0;
  const seen = new Set<string>();

  for (const note of notes) {
    const nt = notetypes.get(note.notetypeId)!;
    const rendered = renderNote(nt, note.fields);
    // A blank screen is not a question. A card already here stays, with its history.
    if (!rendered.prompt && !byGuid.has(note.guid)) {
      noQuestion += 1;
      continue;
    }
    if (rendered.answerParts.length === 0) noAnswer += 1;
    const contentHash = createHash('sha256')
      .update(nt.name + ' ' + nt.fieldNames.join('|') + ' ' + note.fields.join('|'))
      .digest('hex');

    const audioSha1 = rendered.audioFilenames.map((f) => mediaByFilename.get(f)).find(Boolean) ?? null;
    for (const filename of rendered.audioFilenames) {
      if (!mediaByFilename.has(filename)) warnings.push('Missing media file referenced by a note: ' + filename);
    }

    const params = {
      guid: note.guid,
      deckId: deck.id,
      notetypeName: nt.name,
      fieldNames: JSON.stringify(nt.fieldNames),
      fields: JSON.stringify(note.fields),
      sortField: rendered.prompt.slice(0, 200),
      prompt: rendered.prompt,
      answerParts: JSON.stringify(rendered.answerParts),
      audioSha1,
      contentHash,
      now: Date.now(),
    };

    seen.add(note.guid);
    const prior = byGuid.get(note.guid);
    if (!prior) {
      const info = insertNote.run(params);
      const noteId = Number(info.lastInsertRowid);
      insertCard.run(noteId, Date.now());
      for (const filename of rendered.audioFilenames) {
        const sha1 = mediaByFilename.get(filename);
        if (sha1) linkMedia.run(noteId, sha1);
      }
      created += 1;
    } else if (prior.content_hash !== contentHash || prior.hidden_at !== null || prior.deck_id !== deck.id) {
      updateNote.run({ ...params, id: prior.id });
      insertCard.run(prior.id, Date.now());
      clearMedia.run(prior.id);
      for (const filename of rendered.audioFilenames) {
        const sha1 = mediaByFilename.get(filename);
        if (sha1) linkMedia.run(prior.id, sha1);
      }
      updated += 1;
    } else {
      unchanged += 1;
    }
  }

  // Notes gone from upstream are hidden, never deleted. Deleting would destroy
  // accumulated Burned items to reflect a tidy-up in Anki, which would feel
  // awful. The cost is ghosts; they are invisible and cheap.
  let hidden = 0;
  const hide = db.prepare('update notes set hidden_at = ? where id = ?');
  for (const prior of existing) {
    if (prior.deck_id === deck.id && !seen.has(prior.guid) && prior.hidden_at === null) {
      hide.run(now, prior.id);
      hidden += 1;
    }
  }

  const cards = (n: number) => n + (n === 1 ? ' card' : ' cards');
  if (noAnswer > 0) warnings.unshift(cards(noAnswer) + ' with no text in the answer: onki does not show pictures.');
  if (noQuestion > 0) warnings.unshift(cards(noQuestion) + ' left out, with no text in the question: onki does not show pictures.');

  return {
    deckName: deck.name,
    notesCreated: created,
    notesUpdated: updated,
    notesUnchanged: unchanged,
    notesHidden: hidden,
    mediaWritten: 0,
    mediaBytes: 0,
    warnings: [...new Set(warnings)].slice(0, 20),
  };
}

export { ApkgError };
