import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { DATA_DIR, DB_PATH, MEDIA_DIR, SNAPSHOT_DIR, CONFIG } from './config.js';
import type { DayConfig } from './day.js';
import type { NewCardOrder } from '../../shared/types.js';

let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (db) return db;
  mkdirSync(DATA_DIR, { recursive: true });
  mkdirSync(MEDIA_DIR, { recursive: true });
  mkdirSync(SNAPSHOT_DIR, { recursive: true });
  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  migrate(db);
  return db;
}

function migrate(d: Database.Database) {
  d.exec(`
    create table if not exists settings (
      key   text primary key,
      value text not null
    );

    create table if not exists decks (
      id           integer primary key autoincrement,
      anki_deck_id integer,
      name         text    not null unique,
      new_per_day  integer not null,
      paused       integer not null default 0,
      priority     integer not null default 0,
      created_at   integer not null
    );

    create table if not exists notes (
      id            integer primary key autoincrement,
      guid          text    not null unique,
      deck_id       integer not null references decks(id),
      notetype_name text    not null,
      field_names   text    not null,
      fields        text    not null,
      sort_field    text    not null,
      -- Rendered at import from the Anki template, in the template's own field
      -- order. Re-import re-renders, so Anki stays the source of truth for
      -- content while queries stay trivial.
      prompt        text    not null,
      answer_parts  text    not null,
      audio_sha1    text,
      content_hash  text    not null,
      created_at    integer not null,
      updated_at    integer not null,
      hidden_at     integer
    );

    -- One row per reviewable card. 'kind' exists so that listening cards
    -- (audio -> meaning) can be added later as a row type rather than a
    -- migration of everything that already has history.
    create table if not exists cards (
      id             integer primary key autoincrement,
      note_id        integer not null references notes(id),
      kind           text    not null default 'production',
      state          text    not null default 'new',
      stability      real,
      difficulty     real,
      due_at         integer,
      last_review_at integer,
      elapsed_days   real    not null default 0,
      scheduled_days real    not null default 0,
      reps           integer not null default 0,
      lapses         integer not null default 0,
      -- Must round-trip. ts-fsrs uses this to know which learning step a card
      -- is on; pinning it to 0 traps every card in a 10-minute loop forever, so
      -- nothing ever graduates or accrues stability.
      learning_steps integer not null default 0,
      introduced_at  integer,
      burned_at      integer,
      suspended_at   integer,
      created_at     integer not null,
      unique(note_id, kind)
    );

    -- Append-only. Never pruned: it is the heatmap, the accuracy number, and
    -- the training input if FSRS parameters are ever optimised.
    create table if not exists reviews (
      id               integer primary key autoincrement,
      card_id          integer not null references cards(id),
      reviewed_at      integer not null,
      day_key          text    not null,
      grade            text    not null,
      duration_ms      integer not null default 0,
      state_before     text    not null,
      stability_before real,
      stability_after  real,
      stage_before     text    not null,
      stage_after      text    not null,
      -- 0 for practice mode and intra-session repeats: shown, but not scheduling signal.
      counted          integer not null default 1
    );

    create table if not exists media (
      sha1     text primary key,
      filename text not null unique,
      ext      text not null,
      bytes    integer not null,
      mime     text not null
    );

    create table if not exists note_media (
      note_id integer not null references notes(id),
      sha1    text    not null,
      primary key (note_id, sha1)
    );

    create table if not exists day_counts (
      day_key        text    not null,
      deck_id        integer not null,
      new_introduced integer not null default 0,
      primary key (day_key, deck_id)
    );

    -- One row per day, written after each session, so the stage-history chart
    -- is a read rather than a replay of the whole review log.
    create table if not exists stage_snapshots (
      day_key      text primary key,
      apprentice   integer not null,
      guru         integer not null,
      master       integer not null,
      enlightened  integer not null,
      burned       integer not null
    );

    create table if not exists push_subscriptions (
      id         integer primary key autoincrement,
      endpoint   text not null unique,
      p256dh     text not null,
      auth       text not null,
      created_at integer not null,
      failed_at  integer
    );

    create index if not exists idx_cards_due       on cards(due_at) where suspended_at is null;
    create index if not exists idx_cards_note      on cards(note_id);
    create index if not exists idx_notes_deck      on notes(deck_id);
    create index if not exists idx_notes_guid      on notes(guid);
    create index if not exists idx_reviews_day     on reviews(day_key);
    create index if not exists idx_reviews_card    on reviews(card_id, reviewed_at);
    create index if not exists idx_note_media_sha  on note_media(sha1);
  `);

  /*
   * Added after the fact: the reviews table recorded only enough of a card's
   * prior state to undo *some* of a grade. Everything else was inferred, and
   * every inference was wrong in a different way — difficulty was left at the
   * graded value (which pairs with a cleared stability into a memory state FSRS
   * rejects outright, a permanent 500 on that card), the due date was left
   * eleven days out so an undone review quietly vanished from the queue, and
   * learning steps and lapses were guessed from the card's current row.
   *
   * Undo cannot put back what was never written down. So it is written down.
   * These columns are nullable and rows that predate them stay null: undo falls
   * back to exactly the old inference for those, which is the best that can be
   * said about history that was never recorded.
   */
  const columns = new Set((d.prepare('pragma table_info(reviews)').all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of [
    ['difficulty_before', 'real'],
    ['due_before', 'integer'],
    ['learning_steps_before', 'integer'],
    ['lapses_before', 'integer'],
    /*
     * The other half of the memory state, and who asked for it.
     *
     * `due_after` and `difficulty_after` exist so that "when did this answer
     * send the card, and how hard did it leave it" is a column rather than a
     * replay of the card's whole history — the first real investigation of the
     * schedule had to chain every row into the next to recover them.
     *
     * `attempt_id` is one showing of one card, minted by the client when the card
     * appears and resent unchanged if the answer has to be retried. A grade whose
     * response is lost — the phone locks mid-request — reached the server anyway,
     * and the retry used to be graded a second time as a separate review.
     * `session_id` is one sitting, so a same-day repeat can be told apart from a
     * stale queue without guessing from timestamps. Both are null on rows from
     * older clients, which is also what an installed PWA still running a cached
     * bundle sends.
     */
    ['due_after', 'integer'],
    ['difficulty_after', 'real'],
    ['attempt_id', 'text'],
    ['session_id', 'text'],
    /*
     * When the card had burned, if it had. Grading clears `burned_at` on any
     * grade that drops a card out of the band — a resurrection always does — and
     * undo used to put back whatever the card held *afterwards*, which is null.
     * The card came back with its burned stability and no burn date: in rotation
     * when it should be retired, and re-burned with a new date by the next
     * Remembered. Null here means "not burned", or a row from before the column.
     */
    ['burned_at_before', 'integer'],
  ] as const) {
    if (!columns.has(name)) d.exec(`alter table reviews add column ${name} ${type}`);
  }
  // After the loop, not in the block above: on an existing database the column
  // does not exist until the alter has run.
  d.exec('create unique index if not exists idx_reviews_attempt on reviews(attempt_id) where attempt_id is not null');

  // Slowed is a state cards fade out of, so the stage chart could not show
  // whether misses were piling up or wearing off. Nullable: days snapshotted
  // before the column existed did not count it, and say so by being null.
  const snapshotColumns = new Set(
    (d.prepare('pragma table_info(stage_snapshots)').all() as { name: string }[]).map((c) => c.name),
  );
  if (!snapshotColumns.has('slowed')) d.exec('alter table stage_snapshots add column slowed integer');
}

// ---------------------------------------------------------------- settings

export function getSetting(key: string): string | null {
  const row = getDb().prepare('select value from settings where key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

export function setSetting(key: string, value: string): void {
  getDb().prepare('insert into settings(key, value) values(?, ?) on conflict(key) do update set value = excluded.value').run(key, value);
}

export function getNumberSetting(key: string, fallback: number): number {
  const raw = getSetting(key);
  if (raw === null) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export function getDayConfig(): DayConfig {
  return {
    rolloverHour: getNumberSetting('rollover_hour', CONFIG.defaultRolloverHour),
    anchorOffsetMinutes: getNumberSetting('anchor_offset_minutes', CONFIG.defaultAnchorOffsetMinutes),
  };
}

export function getGlobalNewPerDay(): number {
  return getNumberSetting('global_new_per_day', CONFIG.defaultGlobalNewPerDay);
}

/**
 * How many cards one sitting puts in front of you.
 *
 * Clamped on read as well as on write: a value that predates the guard rails,
 * or one hand-edited into the settings table, must never be able to hand the
 * scheduler a session of zero or of ten thousand.
 */
/**
 * Validated on read rather than trusted, for the same reason as the session
 * size: a value hand-edited into the settings table, or written by a build that
 * knew a fourth mode, must not be able to hand the queue builder something it
 * will silently treat as "mixed" in one place and "first" in another.
 */
export function getNewCardOrder(): NewCardOrder {
  const raw = getSetting('new_card_order');
  return raw === 'first' || raw === 'mixed' || raw === 'last' ? raw : CONFIG.defaultNewCardOrder;
}

export function getSessionSize(): number {
  const raw = getNumberSetting('session_size', CONFIG.defaultSessionSize);
  return Math.max(CONFIG.minSessionSize, Math.min(CONFIG.maxSessionSize, Math.round(raw)));
}
