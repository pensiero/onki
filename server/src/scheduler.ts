import {
  fsrs, generatorParameters, GenSeedStrategyWithCardId, Rating, State, StrategyMode,
  type Card as FsrsCard, type Grade as FsrsGrade, type StepUnit,
} from 'ts-fsrs';
import { getDb, getDayConfig, getGlobalNewPerDay, getSessionSize, getNewCardOrder } from './db.js';
import { CONFIG } from './config.js';
import { dayKey, nextRolloverMs } from './day.js';
import { stageForStability, levelForStability, type StageName, type CardState, type Grade, type QueueCard, type GradeResult, type AnswerPart, type OfflinePack } from '../../shared/types.js';
import { composeSession, sessionLength } from '../../shared/session.js';

const LEARNING_STEPS = CONFIG.learningSteps as readonly StepUnit[];

const scheduler = fsrs(
  generatorParameters({
    request_retention: CONFIG.desiredRetention,
    maximum_interval: CONFIG.maximumInterval,
    enable_fuzz: true,
    enable_short_term: true,
    learning_steps: LEARNING_STEPS,
    relearning_steps: CONFIG.relearningSteps as readonly StepUnit[],
  }),
).useStrategy(
  /*
   * Fuzz seeded by the card and its review count, not by the clock.
   *
   * ts-fsrs seeds it with the review time to the millisecond by default, so the
   * wait printed on a button when the card appeared and the wait the tap then
   * applied were two draws: "12d" under Remembered, and the card back in 13.
   * Seeded this way a card draws once per review, whenever it is asked, and the
   * spread across cards — the only thing fuzz is for — is unchanged.
   */
  StrategyMode.SEED,
  GenSeedStrategyWithCardId('card_id'),
);

/**
 * How far ahead a short-term step still counts as "owed now".
 *
 * A card you failed goes onto the ten-minute learning step, and the session
 * hands it back to you long before those ten minutes are up: the client moves it
 * to the end of the queue, which in a three-minute sitting is a minute or two
 * away. The step is spacing within a sitting, not a wait you are being made to
 * serve — which is why its button says "this session" and never "10m".
 *
 * So the wait must not appear the moment the sitting ends. Ending a session used
 * to retract every unanswered repeat until its due time arrived — three cards
 * you had just got wrong, and a home screen showing one — because the queue that
 * owed them to you lived only in the client and died with it. What you can
 * answer cannot depend on whether a session object happens to exist, so this
 * window is read on both sides of that boundary: it decides `requeued` during a
 * session, and it decides what is available after one.
 */
const REPEAT_WINDOW_MS = 30 * 60 * 1000;

/**
 * Whether a card left in this state, due then, comes back in the sitting that
 * graded it. One predicate, because three places ask: grading decides
 * `requeued` with it, a retried grade decides it again, and the buttons decide
 * which of them to label "this session" — and a button that promised a repeat
 * the grade then failed to requeue would be the "10m" problem over again.
 */
function returnsThisSitting(state: CardState, dueAt: number, now: number): boolean {
  return (state === 'learning' || state === 'relearning') && dueAt - now < REPEAT_WINDOW_MS;
}

/**
 * "Available to answer", as one clause, because four queries have to agree.
 *
 * The home count, the session builder, the per-deck counts in Settings and the
 * search for the next unlock all ask this same question, and a repeat that is
 * owed by one of them and not the others is exactly the disagreement that made
 * the home screen and the session it started show different numbers. Bind it
 * with `availableAt(instant)`, which supplies both parameters in order; every
 * caller keeps its own `c.due_at is not null`, so the clause stays safely
 * negatable for the one caller that wants the cards this excludes.
 */
export const AVAILABLE_SQL = `(c.due_at <= ? or (c.state in ('learning','relearning') and c.due_at <= ?))`;

/**
 * "Still owed reviews at all": not suspended as a leech, and not retired at
 * Burned.
 *
 * Burned is where a card leaves the schedule for good, as on WaniKani, and the
 * Summary tells you so. FSRS would keep scheduling it — roughly every 9 to 11
 * months at R=0.95, out to a 100-year cap — so retirement has to be said in
 * every query that decides what is owed, or the home count, the session, the
 * per-deck numbers in Settings, the forecast and the next-session search start
 * disagreeing about a card that one of them has quietly kept. It is separate
 * from `AVAILABLE_SQL` because that clause is negated by one caller, and a
 * negated "not burned" would hand that caller every burned card instead.
 * Burned cards are still reachable on purpose, through burned practice.
 */
export const IN_ROTATION_SQL = `c.suspended_at is null and c.burned_at is null`;

/** The two values `AVAILABLE_SQL` binds, for a given instant. */
export function availableAt(asOf: number): [number, number] {
  return [asOf, asOf + REPEAT_WINDOW_MS];
}

const STATE_TO_FSRS: Record<CardState, State> = {
  new: State.New,
  learning: State.Learning,
  review: State.Review,
  relearning: State.Relearning,
};
const FSRS_TO_STATE: Record<State, CardState> = {
  [State.New]: 'new',
  [State.Learning]: 'learning',
  [State.Review]: 'review',
  [State.Relearning]: 'relearning',
};
const GRADE_TO_RATING: Record<Grade, FsrsGrade> = {
  forgot: Rating.Again,
  got_it: Rating.Good,
  easy: Rating.Easy,
};

interface CardRow {
  id: number;
  note_id: number;
  state: CardState;
  stability: number | null;
  difficulty: number | null;
  due_at: number | null;
  last_review_at: number | null;
  elapsed_days: number;
  scheduled_days: number;
  reps: number;
  lapses: number;
  learning_steps: number;
  introduced_at: number | null;
  burned_at: number | null;
  suspended_at: number | null;
}

function toFsrsCard(row: CardRow, now: number): FsrsCard {
  // A new card has no memory state, and FSRS enforces that: a stability of zero
  // paired with any non-zero difficulty is rejected outright rather than
  // coerced. Rows like that exist — undo used to make them — so the pairing is
  // normalised here rather than trusted, which keeps one bad row from becoming
  // a card that can never be graded again.
  const fresh = row.state === 'new';
  // Clamped, because the number of learning steps is a deploy-time decision and
  // rows written under a longer ladder outlive it. ts-fsrs treats a step index
  // at or past the end of the ladder as "no steps apply", which would graduate a
  // card the user had just failed; folding it back onto the last real step keeps
  // those cards behaving like every other card instead of like history.
  const step = Math.max(0, Math.min(row.learning_steps, LEARNING_STEPS.length - 1));
  return {
    due: new Date(row.due_at ?? now),
    stability: fresh ? 0 : row.stability ?? 0,
    difficulty: fresh ? 0 : row.difficulty ?? 0,
    elapsed_days: row.elapsed_days,
    scheduled_days: row.scheduled_days,
    reps: row.reps,
    lapses: row.lapses,
    state: STATE_TO_FSRS[row.state],
    last_review: row.last_review_at ? new Date(row.last_review_at) : undefined,
    learning_steps: step,
    // Read by the fuzz seed, and by nothing else in ts-fsrs.
    card_id: row.id,
  } as FsrsCard;
}

/**
 * How long each button would send the card away for, from `now`.
 *
 * The same scheduler call grading makes, so the number on the button is the
 * one the tap applies — fuzz included, now that it is seeded by the card. The
 * difficulty adjustments in `settleDifficulty` do not enter into it: they move
 * where the *next* review starts from, never the interval this one sets.
 */
function nextIn(row: CardRow, now: number): Pick<QueueCard, 'nextIn' | 'thisSession'> {
  const outcomes = scheduler.repeat(toFsrsCard(row, now), new Date(now));
  const grades: Grade[] = ['forgot', 'got_it', 'easy'];
  const wait = (grade: Grade) => outcomes[GRADE_TO_RATING[grade]].card.due.getTime() - now;
  // A grade that brings the card back in this sitting has no wait worth quoting:
  // its due date is ten minutes out, and the queue hands the card back long
  // before that. The leech check mirrors `applyGrade`, which does not requeue a
  // card that miss has just suspended.
  const thisSession = grades.filter((grade) => {
    const next = outcomes[GRADE_TO_RATING[grade]].card;
    return next.lapses < CONFIG.leechThreshold && returnsThisSitting(FSRS_TO_STATE[next.state], next.due.getTime(), now);
  });
  return { nextIn: { forgot: wait('forgot'), got_it: wait('got_it'), easy: wait('easy') }, thisSession };
}

// ------------------------------------------------------------- daily new cap

export function newIntroducedToday(deckId: number, todayKey: string): number {
  const row = getDb()
    .prepare('select new_introduced from day_counts where day_key = ? and deck_id = ?')
    .get(todayKey, deckId) as { new_introduced: number } | undefined;
  return row?.new_introduced ?? 0;
}

function totalNewToday(todayKey: string): number {
  const row = getDb()
    .prepare('select coalesce(sum(new_introduced), 0) as n from day_counts where day_key = ?')
    .get(todayKey) as { n: number };
  return row.n;
}

/**
 * How many new cards each deck may still introduce today, deck id to count.
 *
 * Per-deck limits sum, which is the trap: five decks at 10/day each is fifty
 * new cards a day and several hundred steady-state reviews, so adding a third
 * deck would silently triple the load. The global ceiling wins.
 *
 * The ceiling has to be *spent* as the decks are walked, not merely tested
 * against once per deck. Asking each deck independently whether the ceiling
 * has room lets two decks both answer yes to the same fifteen cards — which is
 * exactly how a 15/day cap reported 30 waiting the day a second deck arrived.
 * Decks are served in priority order and the budget runs down as it goes, so
 * the totals on the home screen, in the session and in the reminder are the
 * same number.
 */
export function newBudget(todayKey: string): Map<number, number> {
  return walkBudget((deckId) => newIntroducedToday(deckId, todayKey), totalNewToday(todayKey));
}

/**
 * The walk itself, with what has already been spent passed in.
 *
 * Two callers want the same priority order and the same running remainder over
 * different starting points: today, which has had cards taken out of it, and a
 * day that has not happened yet, which has not. Asking the second question by
 * hand would duplicate the decrement, and duplicating the decrement is how the
 * ceiling got double-counted the first time.
 */
function walkBudget(spentByDeck: (deckId: number) => number, spentOverall: number): Map<number, number> {
  const db = getDb();
  const decks = db
    .prepare('select id, new_per_day, paused from decks order by priority desc, id asc')
    .all() as { id: number; new_per_day: number; paused: number }[];

  let globalLeft = Math.max(0, getGlobalNewPerDay() - spentOverall);
  const budget = new Map<number, number>();

  for (const deck of decks) {
    if (deck.paused === 1) {
      budget.set(deck.id, 0);
      continue;
    }
    const unseen = db
      .prepare(
        `select count(*) as n from cards c join notes n on n.id = c.note_id
         where n.deck_id = ? and n.hidden_at is null and c.suspended_at is null and c.state = 'new'`,
      )
      .get(deck.id) as { n: number };
    const take = Math.min(
      Math.max(0, deck.new_per_day - spentByDeck(deck.id)),
      unseen.n,
      globalLeft,
    );
    budget.set(deck.id, take);
    globalLeft -= take;
  }
  return budget;
}

/** How many new cards a day that has not started yet would hand out. */
function freshDayNewTotal(): number {
  let total = 0;
  for (const take of walkBudget(() => 0, 0).values()) total += take;
  return total;
}

// ------------------------------------------------------------ session queue

interface QueueRow extends CardRow {
  prompt: string;
  answer_parts: string;
  audio_sha1: string | null;
  deck_name: string;
}

function toQueueCard(row: QueueRow, now: number): QueueCard {
  const answerParts: AnswerPart[] = JSON.parse(row.answer_parts);
  return {
    cardId: row.id,
    noteId: row.note_id,
    prompt: row.prompt,
    promptScript: 'latin',
    answerParts,
    audioUrl: row.audio_sha1 ? '/media/' + row.audio_sha1 : null,
    state: row.state,
    isNew: row.state === 'new',
    deckName: row.deck_name,
    stage: stageForStability(row.stability),
    level: levelForStability(row.stability),
    slowed: row.state !== 'new' && row.difficulty !== null && row.difficulty > SLOWED_ABOVE,
    ...nextIn(row, now),
  };
}

const QUEUE_SELECT = `
  select c.id, c.note_id, c.state, c.stability, c.difficulty, c.due_at, c.last_review_at,
         c.elapsed_days, c.scheduled_days, c.reps, c.lapses, c.learning_steps, c.introduced_at, c.burned_at, c.suspended_at,
         n.prompt, n.answer_parts, n.audio_sha1, d.name as deck_name
  from cards c
  join notes n on n.id = c.note_id
  join decks d on d.id = n.deck_id
`;

export function buildSession(requested: number = getSessionSize()): QueueCard[] {
  const now = Date.now();
  const budget = newBudget(dayKey(now, getDayConfig()));
  let newAvailable = 0;
  for (const take of budget.values()) newAvailable += take;

  const limit = sessionLength(requested, dueCount() + newAvailable);
  return composeSession(dueRows(now, limit), newRows(budget), limit, getNewCardOrder())
    .map((row) => toQueueCard(row, now));
}

/** Reviews available by `asOf`, soonest due first. */
function dueRows(asOf: number, limit: number): QueueRow[] {
  return getDb()
    .prepare(
      QUEUE_SELECT +
        ` where ${IN_ROTATION_SQL} and n.hidden_at is null and d.paused = 0
            and c.state != 'new' and c.due_at is not null and ${AVAILABLE_SQL}
          order by c.due_at asc limit ?`,
    )
    .all(...availableAt(asOf), limit) as QueueRow[];
}

/**
 * The cards a new-card budget pays for, in deck priority order.
 *
 * `taken` is how many of each deck's unseen cards an earlier day's budget has
 * already spoken for, and is updated as it goes: the phone is handed several
 * days at once, and without it every one of them would be the same cards.
 */
function newRows(budget: Map<number, number>, taken: Map<number, number> = new Map()): QueueRow[] {
  const rows: QueueRow[] = [];
  const unseen = getDb().prepare(
    QUEUE_SELECT +
      ` where c.suspended_at is null and n.hidden_at is null and d.id = ?
          and c.state = 'new'
        order by c.id asc limit ? offset ?`,
  );
  // `newBudget` walks the decks in priority order, and a Map keeps it.
  for (const [deckId, take] of budget) {
    if (take <= 0) continue;
    const skip = taken.get(deckId) ?? 0;
    rows.push(...(unseen.all(deckId, take, skip) as QueueRow[]));
    taken.set(deckId, skip + take);
  }
  return rows;
}

/**
 * How far past now the phone's own copy reaches.
 *
 * The phone last hears from the server at the end of a sitting, when by
 * definition nothing is waiting; what it needs is the *next* one, which is
 * tomorrow's. Three days covers a long weekend without signal, and stays a few
 * dozen cards.
 */
const AHEAD_DAYS = 3;

/**
 * What the phone holds so that a sitting needs no connection: every review that
 * comes due in the next few days, with when, and the new cards those days would
 * introduce. The phone picks the sitting out of it with `composeSession`, as
 * the server would.
 *
 * It carries no waits. The number on a grade button is the wait the tap applies,
 * and that depends on when the tap happens, which nobody knows yet; a button
 * with no number is better than one with the wrong one. `thisSession` does
 * travel, because a miss comes back in the sitting whenever it happens, and it
 * is all the phone needs to requeue a card without being told.
 */
export function buildOfflinePack(): OfflinePack {
  const now = Date.now();
  const cfg = getDayConfig();
  const ahead = (row: QueueRow): QueueCard => ({ ...toQueueCard(row, now), nextIn: undefined });

  const taken = new Map<number, number>();
  const today = newRows(newBudget(dayKey(now, cfg)), taken);
  const later: QueueRow[] = [];
  for (let day = 0; day < AHEAD_DAYS; day++) later.push(...newRows(walkBudget(() => 0, 0), taken));

  return {
    rolloverAt: nextRolloverMs(now, cfg),
    sessionSize: getSessionSize(),
    newCardOrder: getNewCardOrder(),
    newToday: today.length,
    newPerDay: freshDayNewTotal(),
    // -1 is SQLite's "no limit": the horizon is the bound here.
    reviews: dueRows(now + AHEAD_DAYS * 86_400_000, -1).map((row) => ({
      ...ahead(row),
      // A repeat owed from a sitting is available ahead of its due time, by the
      // same window `AVAILABLE_SQL` allows it.
      availableAt: row.state === 'review' ? row.due_at! : row.due_at! - REPEAT_WINDOW_MS,
    })),
    fresh: [...today, ...later].map(ahead),
  };
}

/** Reviews due by `asOf` — now by default, a future instant when costing the next session. */
export function dueCount(asOf: number = Date.now()): number {
  const row = getDb()
    .prepare(
      `select count(*) as n from cards c join notes n on n.id = c.note_id join decks d on d.id = n.deck_id
       where ${IN_ROTATION_SQL} and n.hidden_at is null and d.paused = 0
         and c.state != 'new' and c.due_at is not null and ${AVAILABLE_SQL}`,
    )
    .get(...availableAt(asOf)) as { n: number };
  return row.n;
}

/**
 * New cards still available today, across every unpaused deck, respecting both
 * the per-deck limit and the global ceiling.
 */
export function newRemainingToday(): number {
  let total = 0;
  for (const take of newBudget(dayKey(Date.now(), getDayConfig())).values()) total += take;
  return total;
}

/**
 * When new cards next become available, or null if none ever will.
 *
 * New cards are not gated by FSRS, they are gated by the day boundary: the
 * per-day allowance refills at the rollover and not a minute before. So on an
 * evening whose allowance is spent, the honest answer to "when is there more to
 * do" is often the rollover rather than the next scheduled review — and the home
 * screen said "in 18 hours" while the real answer was "at 4am" because the
 * rollover was not a clock anything looked at.
 *
 * Null when today still has allowance left (there is new material *now*, so
 * there is nothing to wait for), when the collection has no unseen cards behind
 * an unpaused deck, or when the limits are set to zero and no rollover will
 * change that.
 */
function nextNewUnlockAt(): number | null {
  const db = getDb();
  const now = Date.now();
  if (newRemainingToday() > 0) return null;
  if (getGlobalNewPerDay() <= 0) return null;

  const decks = db.prepare('select id, new_per_day from decks where paused = 0').all() as {
    id: number; new_per_day: number;
  }[];
  for (const deck of decks) {
    if (deck.new_per_day <= 0) continue;
    const unseen = db
      .prepare(
        `select count(*) as n from cards c join notes n on n.id = c.note_id
         where n.deck_id = ? and n.hidden_at is null and c.suspended_at is null and c.state = 'new'`,
      )
      .get(deck.id) as { n: number };
    if (unseen.n > 0) return nextRolloverMs(now, getDayConfig());
  }
  return null;
}

/**
 * When there is next something to do, and what will be there.
 *
 * "Next batch in 18 hours" was the wrong shape of answer twice over. It read
 * one clock — the review schedule — when new cards run on the other one, the
 * day rollover; and having named a time it said nothing about what that time
 * holds, which is the only reason to want the time at all. Whether it is worth
 * opening the app at 4am is not a question the number of hours can answer.
 *
 * So: the earliest instant at which anything becomes available, and the queue as
 * it will stand at that instant. Reviews are counted at the moment itself rather
 * than over the day that follows, which understates rather than overstates —
 * more will trickle in behind them, and a promise that turns out low is the
 * harmless direction for a nudge to be wrong in. In practice they arrive
 * together anyway: reviews come due at the clock time they were last answered,
 * and this app is answered in one sitting a day.
 *
 * A consequence worth knowing before it looks like a bug: the two counts rarely
 * appear together, because whichever clock strikes first *is* `at`. Reviews
 * landing before the rollover set `at` to their own hour, when the allowance has
 * not refilled yet; a rollover reached first sets `at` to 4am, when those
 * reviews are not due yet. That is the schedule being reported accurately, not a
 * count being missed — and it is why the sentence names what is coming instead
 * of only when.
 */
export function nextSession(): { at: number; reviews: number; newCards: number } | null {
  const due = nextDueAt();
  const unlock = nextNewUnlockAt();
  if (due === null && unlock === null) return null;

  const at = due === null ? unlock! : unlock === null ? due : Math.min(due, unlock);

  // Costed against the rollover itself, not against `unlock` — which is null
  // whenever new cards are available *now*, and would then have quoted today's
  // leftover allowance for a moment on the far side of a reset that clears it.
  const rollover = nextRolloverMs(Date.now(), getDayConfig());
  const newCards = at >= rollover ? freshDayNewTotal() : newRemainingToday();
  return { at, reviews: dueCount(at), newCards };
}

/** Internal, like `nextNewUnlockAt`: `nextSession` is the one answer anything outside asks for. */
function nextDueAt(): number | null {
  const row = getDb()
    .prepare(
      `select min(c.due_at) as t from cards c join notes n on n.id = c.note_id join decks d on d.id = n.deck_id
       where ${IN_ROTATION_SQL} and n.hidden_at is null and d.paused = 0
         and c.state != 'new' and c.due_at is not null and not ${AVAILABLE_SQL}`,
    )
    .get(...availableAt(Date.now())) as { t: number | null };
  return row.t;
}

// ----------------------------------------------------------------- grading

/** Its own type so the route can say "that card is gone", which is the one answer a phone must not retry. */
export class NoSuchCard extends Error {
  constructor(cardId: number) { super('No card ' + cardId); }
}

export interface GradeAttempt {
  /** One showing of one card; a retry of it is answered from the row it already wrote. */
  attemptId: string | null;
  sessionId: string | null;
  /**
   * When the answer was given, if that was not now: one kept on the phone
   * without a connection arrives minutes or days after the tap, and scheduling
   * it from its arrival would credit the memory with time it was never tested
   * over, and book the review to the wrong day.
   */
  answeredAt?: number;
}

export function applyGrade(
  cardId: number,
  grade: Grade,
  durationMs: number,
  practice = false,
  attempt: GradeAttempt = { attemptId: null, sessionId: null },
): GradeResult {
  const db = getDb();

  const row = db.prepare('select * from cards where id = ?').get(cardId) as CardRow | undefined;
  if (!row) throw new NoSuchCard(cardId);

  if (attempt.attemptId) {
    const replayed = replayAttempt(attempt.attemptId, row, Date.now());
    if (replayed) return replayed;
  }

  // The moment of the answer, which everything below is reckoned from. Never in
  // the future, and never before the card's last review: FSRS has no meaning for
  // negative elapsed time, and a card answered on another device in between is
  // the one way to get there.
  const now = Math.max(Math.min(attempt.answeredAt ?? Date.now(), Date.now()), row.last_review_at ?? 0);
  const today = dayKey(now, getDayConfig());

  const stageBefore = stageForStability(row.stability);

  // Practice mode is unlimited precisely because it has no future cost: it is
  // recorded for the activity heatmap and nothing else. No FSRS call, no
  // interval movement, no debt landing on a day you have not lived yet.
  if (practice) {
    db.prepare(
      `insert into reviews(card_id, reviewed_at, day_key, grade, duration_ms, state_before,
        stability_before, difficulty_before, due_before, learning_steps_before, lapses_before,
        stability_after, difficulty_after, due_after, stage_before, stage_after, attempt_id, session_id, burned_at_before, counted)
       values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`,
    ).run(
      cardId, now, today, grade, durationMs, row.state,
      row.stability, row.difficulty, row.due_at, row.learning_steps, row.lapses,
      row.stability, row.difficulty, row.due_at, stageBefore, stageBefore, attempt.attemptId, attempt.sessionId,
      row.burned_at,
    );
    return {
      cardId, grade, requeued: false, stateAfter: row.state, stageBefore, stageAfter: stageBefore,
      levelBefore: levelForStability(row.stability), levelAfter: levelForStability(row.stability),
      stageChanged: false, intervalDays: null, suspended: false,
    };
  }

  const wasNew = row.state === 'new';
  const rating = GRADE_TO_RATING[grade];
  const next = scheduler.repeat(toFsrsCard(row, now), new Date(now))[rating].card;

  const stateAfter = FSRS_TO_STATE[next.state];
  const stabilityAfter = next.stability;
  const difficultyAfter = settleDifficulty(row, grade, next.difficulty, today);
  const stageAfter = stageForStability(stabilityAfter);
  const dueAt = next.due.getTime();

  // A leech is a retention feature wearing a scheduling feature's clothes:
  // without it, a handful of items you fundamentally do not understand appear
  // in every session forever and you come to hate the app.
  const suspend = next.lapses >= CONFIG.leechThreshold;

  const burnedAt = stageAfter === 'burned' && row.burned_at === null ? now : stageAfter === 'burned' ? row.burned_at : null;

  // One transaction, because the card row and the review row are one fact: a
  // card moved without the row that records where it came from is a grade undo
  // can no longer reverse, and the attempt index is exactly the constraint that
  // could fail between the two.
  db.transaction(() => {
    db.prepare(
      `update cards set state=?, stability=?, difficulty=?, due_at=?, last_review_at=?,
         elapsed_days=?, scheduled_days=?, reps=?, lapses=?, learning_steps=?,
         introduced_at=coalesce(introduced_at, ?), burned_at=?, suspended_at=?
       where id=?`,
    ).run(
      stateAfter, stabilityAfter, difficultyAfter, dueAt, now,
      next.elapsed_days, next.scheduled_days, next.reps, next.lapses,
      (next as unknown as { learning_steps?: number }).learning_steps ?? 0,
      wasNew ? now : row.introduced_at, burnedAt,
      suspend ? now : row.suspended_at, cardId,
    );

    // The card's memory state as it stood a moment ago, written alongside the
    // grade. This row is the only thing undo has to work from.
    db.prepare(
      `insert into reviews(card_id, reviewed_at, day_key, grade, duration_ms, state_before,
        stability_before, difficulty_before, due_before, learning_steps_before, lapses_before,
        stability_after, difficulty_after, due_after, stage_before, stage_after, attempt_id, session_id, burned_at_before, counted)
       values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
    ).run(
      cardId, now, today, grade, durationMs, row.state,
      row.stability, row.difficulty, row.due_at, row.learning_steps, row.lapses,
      stabilityAfter, difficultyAfter, dueAt, stageBefore, stageAfter, attempt.attemptId, attempt.sessionId,
      row.burned_at,
    );

    if (wasNew) {
      const deck = db
        .prepare('select d.id from decks d join notes n on n.deck_id = d.id where n.id = ?')
        .get(row.note_id) as { id: number };
      db.prepare(
        `insert into day_counts(day_key, deck_id, new_introduced) values(?,?,1)
         on conflict(day_key, deck_id) do update set new_introduced = new_introduced + 1`,
      ).run(today, deck.id);
    }
  })();

  const requeued = !suspend && returnsThisSitting(stateAfter, dueAt, now);
  return {
    cardId,
    grade,
    requeued,
    ...(requeued ? nextIn(db.prepare('select * from cards where id = ?').get(cardId) as CardRow, now) : {}),
    // The client relabels the card with this when it comes back, so a new card
    // returning at the end of the session reads "Learning" rather than "New" a
    // second time.
    stateAfter,
    stageBefore,
    stageAfter,
    levelBefore: levelForStability(row.stability),
    levelAfter: levelForStability(stabilityAfter),
    stageChanged: stageBefore !== stageAfter,
    intervalDays: next.scheduled_days > 0 ? next.scheduled_days : null,
    suspended: suspend,
  };
}

/** Where a card that has never been forgotten sits: the difficulty FSRS gives a first-sight Good. */
const CLEAN_DIFFICULTY = scheduler.init_difficulty(Rating.Good);

/**
 * Where the review screen starts calling a card slowed: a full point of
 * difficulty above clean.
 *
 * Each review multiplies stability by a factor proportional to (11 - D), so a
 * point above the 2.1 baseline is about an eleventh off every step, and the 7.4
 * one Forgot leaves behind is about sixty percent off. Below a point the mark
 * would light up on cards whose pace is indistinguishable from clean. At a
 * quarter of the way back per remembered day, a card one miss made hard drops
 * under the line on its sixth good day, so the mark is a thing that visibly
 * fades rather than a label a card wears for good.
 */
const SLOWED_ABOVE = CLEAN_DIFFICULTY + 1;

/**
 * Difficulty after a grade: FSRS's number, with the four departures this app
 * makes from it. They are the same argument made at four points in a card's
 * life and never more than one applies, so they are answered in one place — a
 * card still being introduced is held at the clean baseline, a mature card's
 * first lapse leaves difficulty where it was (see `isExpectedLapse`), a missed
 * same-sitting repeat is not charged on top of the lapse it repeats (see
 * `isRepeatMiss`), and a graduated card that was remembered climbs back down
 * towards it.
 *
 * The introduction clamp exists because on a *new* card FSRS does not adjust
 * difficulty at all: it initialises it from the grade, and with the shipped
 * parameters that is 2.12 for a first-sight Remembered against 6.41 for a
 * first-sight Forgot. So the most consequential grade in a card's life is the
 * one pressed on a card that has never been read — where Forgot is the honest
 * answer nearly every time, and what it measures is whether you happened to
 * know the word already rather than how hard it will be to keep. Anki's own
 * SM-2 never charged for this: ease moves on lapses in review, and a miss
 * during learning costs nothing lasting. FSRS made the first sight permanent
 * because across a population it predicts something; across one deck, for one
 * person who did not author it, it predicts prior exposure.
 *
 * Simulated with the shipped ts-fsrs build, a card failed twice at introduction
 * and remembered thereafter graduates at difficulty 2.11 rather than 8.79, and
 * its stability a day later is 3.08 days against 0.84 — seven showings in
 * ninety days against eight, where a clean card takes six. The one extra is the
 * ten-minute repeat itself, which is the part that should cost something.
 *
 * Only the ceiling moves. Easy still starts a card *below* the baseline,
 * because "I already know this" is real signal; stability is untouched, so a
 * missed card still comes back in ten minutes and still has to be proved; and
 * the grace ends at graduation, so tomorrow's miss is charged in full. Note
 * that `relearning` is not covered by this clamp — that is a card that once
 * knew better, and its lapse is charged; only its repeat is not.
 */
function settleDifficulty(row: CardRow, grade: Grade, difficulty: number, today: string): number {
  if (row.state === 'new' || row.state === 'learning') return Math.min(difficulty, CLEAN_DIFFICULTY);
  if (isExpectedLapse(row, grade) || isRepeatMiss(row, grade, today)) return row.difficulty ?? difficulty;
  return recoverDifficulty(row, grade, difficulty, today);
}

/**
 * A Forgot on the same-sitting repeat of a card that has just lapsed: the same
 * miss, seen twice, not a second one.
 *
 * The lapse ten minutes earlier has already been charged. Charging the repeat as
 * well made one bad minute cost two steps of difficulty, and FSRS's steps are
 * large near the top: 7.4 → 9.1 for the lapse, 9.1 → 9.7 for the repeat. The
 * production log found the one deck's cards stuck at 9.1–9.9 were exactly the
 * ones that had also missed a repeat (DECISIONS §24). It was also one-sided:
 * `recoverDifficulty` already refuses to credit a same-day Remembered, on the
 * grounds that one sitting proves nothing, and that argument does not change
 * with the button pressed.
 *
 * Same day only, which is the same test recovery uses. A relearning card that
 * waited overnight and is missed again has failed across a night, and that is
 * charged. Stability still falls as FSRS says, so the card still comes back in
 * ten minutes; only difficulty is held.
 */
function isRepeatMiss(row: CardRow, grade: Grade, today: string): boolean {
  return (
    grade === 'forgot' &&
    row.state === 'relearning' &&
    row.last_review_at !== null &&
    dayKey(row.last_review_at, getDayConfig()) === today
  );
}

/**
 * A Forgot that is the miss the retention target budgets for, not evidence the
 * card is hard: the first lapse of a card that had climbed past Apprentice.
 *
 * At R=0.95 a card the model has exactly right is still forgotten one review in
 * twenty, at every stage — about a quarter of perfectly ordinary cards lapse
 * once somewhere in their first six reviews. The log agrees that the model is
 * right there: Guru and Master cards were forgotten 4.6% and 5.6% of the time,
 * against 13.5% at Apprentice (DECISIONS §20). Yet FSRS charges that one expected
 * miss as heavily as any other, 2.1 to 7.4, which takes some sixty percent off
 * every step of the climb back and wore the Slowed mark for two to three months.
 *
 * The lapse itself is not waived. Stability falls exactly as FSRS says — it is
 * computed from the difficulty as it stood, before this function runs — so a
 * Guru or Master card drops to Apprentice and comes back tomorrow. That drop is
 * the penalty, and it is the part of FSRS fitted on the most data. Only the
 * second charge, the one that keeps slowing the card after it has re-proved
 * itself, is withheld.
 *
 * Apprentice misses stay charged, because that is where misses run at nearly
 * three times the target and say something about the card. So does any lapse
 * after the first: two misses where one in twenty is expected is the signal
 * difficulty exists to carry, and a card that kept lapsing at Guru for free
 * would climb at clean speed into every one of them until the leech threshold
 * caught it. A resurrection from Burned goes through here too, and is the same
 * case — one miss after a year away.
 */
function isExpectedLapse(row: CardRow, grade: Grade): boolean {
  return (
    grade === 'forgot' &&
    row.state === 'review' &&
    row.lapses === 0 &&
    row.difficulty !== null &&
    stageForStability(row.stability) !== 'apprentice'
  );
}

/**
 * Difficulty after a grade, with the recovery FSRS does not do. See
 * `CONFIG.difficultyRecovery` for why it exists and why a quarter.
 *
 * Only a remembered card in review, and only on a new day since it was last
 * answered: a same-sitting repeat is the learning step doing its job, not
 * evidence that the card got easier, and counting it would let one sitting
 * undo a miss that has not yet survived a night. The stability FSRS computed
 * this grade from is left alone — it was derived from the difficulty as it
 * stood, which is correct; only what the next review starts from changes.
 * Never below the clean baseline, so a card that was never hard is untouched.
 */
function recoverDifficulty(row: CardRow, grade: Grade, difficulty: number, today: string): number {
  if (grade === 'forgot' || row.state !== 'review' || difficulty <= CLEAN_DIFFICULTY) return difficulty;
  if (row.last_review_at !== null && dayKey(row.last_review_at, getDayConfig()) === today) return difficulty;
  return difficulty - CONFIG.difficultyRecovery * (difficulty - CLEAN_DIFFICULTY);
}

/**
 * The answer to a grade that has already been applied, or null if it has not.
 *
 * A retry is not a second review. The first request reached the server and
 * moved the card; only its response was lost, so the phone still shows the card
 * and says the answer did not save. Grading again would record a review that
 * never happened and move the card a second time from where the first grade
 * left it. So the retry is answered from what the first one wrote.
 *
 * The result is rebuilt from the card as it stands. That is the right reading
 * because nothing else can have graded this card in between: the retry comes
 * from the one screen still holding it. `requeued` is asked of the present, not
 * of the moment the grade landed — a card failed forty minutes ago whose
 * ten-minute step has since passed is owed now, which is exactly when the retry
 * arrives. If the retry carries a different grade than the lost request, the
 * first one stands, and undo is the way to change it.
 */
function replayAttempt(attemptId: string, card: CardRow, now: number): GradeResult | null {
  const done = getDb()
    .prepare(
      `select card_id, grade, stage_before, stage_after, stability_before, stability_after, counted
       from reviews where attempt_id = ?`,
    )
    .get(attemptId) as
    | {
        card_id: number; grade: Grade; stage_before: StageName; stage_after: StageName;
        stability_before: number | null; stability_after: number | null; counted: number;
      }
    | undefined;
  if (!done || done.card_id !== card.id) return null;

  const requeued =
    done.counted === 1 && card.suspended_at === null && returnsThisSitting(card.state, card.due_at ?? now, now);
  return {
    cardId: card.id,
    grade: done.grade,
    requeued,
    ...(requeued ? nextIn(card, now) : {}),
    stateAfter: card.state,
    stageBefore: done.stage_before,
    stageAfter: done.stage_after,
    levelBefore: levelForStability(done.stability_before),
    levelAfter: levelForStability(done.stability_after),
    stageChanged: done.stage_before !== done.stage_after,
    intervalDays: done.counted === 1 && card.scheduled_days > 0 ? card.scheduled_days : null,
    suspended: done.counted === 1 && card.suspended_at !== null,
  };
}

/**
 * Put a retired card back on the schedule, as the lapse it is.
 *
 * Clearing `burned_at` alone would not do it: stability is still above the
 * Burned band, so the next Remembered would burn the card again on the spot and
 * it would be back out of rotation after one showing. A resurrection is the user
 * telling us what burned practice found — the word has gone — so it is recorded
 * as exactly that: a counted Forgot, through the ordinary grading path, at the
 * real elapsed time. FSRS then does what it would have done had the card never
 * left: post-lapse stability, relearning, back in ten minutes. `applyGrade`
 * clears `burned_at` because the stage falls, writes the pre-grade state undo
 * needs, and counts the lapse toward the leech threshold like any other.
 *
 * It is also the long-interval lapse DECISIONS §21 regretted losing, so it belongs in
 * the counted history rather than beside it. Only a burned card can be
 * resurrected, which makes a second tap of the button a no-op rather than a
 * second lapse.
 */
export function resurrect(cardId: number): GradeResult | null {
  const row = getDb().prepare('select burned_at from cards where id = ?').get(cardId) as
    { burned_at: number | null } | undefined;
  if (!row || row.burned_at === null) return null;
  return applyGrade(cardId, 'forgot', 0);
}

/**
 * One level of undo, always available: mis-taps on a phone are constant.
 *
 * Named by its attempt, it takes back that answer and no other, so it can be
 * resent like a grade can: "undo the last one", asked twice because the first
 * reply was lost, would have taken back two. The card's later answers, if there
 * are any, block it — the row can only restore the card to the moment before
 * itself. Unnamed is what a client older than this sends.
 */
export function undoLast(attemptId: string | null = null): { cardId: number } | null {
  const db = getDb();
  const last = (attemptId
    ? db
        .prepare(
          `select * from reviews r where r.attempt_id = ? and r.counted = 1
             and not exists (select 1 from reviews l where l.card_id = r.card_id and l.counted = 1 and l.id > r.id)`,
        )
        .get(attemptId)
    : db.prepare('select * from reviews where counted = 1 order by id desc limit 1').get()) as
    | {
        id: number; card_id: number; day_key: string; state_before: CardState;
        stability_before: number | null; difficulty_before: number | null;
        due_before: number | null; learning_steps_before: number | null; lapses_before: number | null;
        burned_at_before: number | null;
      }
    | undefined;
  if (!last) return null;

  const prior = db
    .prepare('select * from reviews where card_id = ? and id < ? and counted = 1 order by id desc limit 1')
    .get(last.card_id, last.id) as { reviewed_at: number } | undefined;

  const undo = db.transaction(() => {
    const card = db.prepare('select * from cards where id = ?').get(last.card_id) as CardRow;
    const reps = Math.max(0, card.reps - 1);

    /*
     * Every field comes from the recorded row where there is one, and from the
     * old inference where there is not — `??` picks the fallback precisely when
     * the column is null, which is either a pre-migration row or a value that
     * was genuinely null at the time (a new card's due date and difficulty), and
     * both want the same answer.
     *
     * Stability and difficulty in particular are a pair: a cleared stability
     * beside a live difficulty is a memory state FSRS refuses, so a card that
     * was new goes back to having no memory state at all rather than half of one.
     */
    const difficultyBefore = last.difficulty_before ?? (last.state_before === 'new' ? null : card.difficulty);
    const dueBefore = last.due_before ?? (prior ? card.due_at : null);
    const stepsBefore = last.learning_steps_before ?? (last.state_before === 'new' ? 0 : card.learning_steps);
    // Null is also the honest "was not burned", so the fallback is the old
    // inference only where the recorded stability says the card was burned.
    const burnedBefore =
      last.burned_at_before ?? (stageForStability(last.stability_before) === 'burned' ? card.burned_at : null);
    const lapsesBefore =
      last.lapses_before ??
      Math.max(0, card.lapses - (last.stability_before !== null && card.state === 'relearning' ? 1 : 0));

    db.prepare(
      `update cards set state=?, stability=?, difficulty=?, due_at=?, last_review_at=?,
        reps=?, lapses=?, learning_steps=?, suspended_at=null, burned_at=?, introduced_at=?
       where id=?`,
    ).run(
      last.state_before,
      last.stability_before,
      difficultyBefore,
      dueBefore,
      prior?.reviewed_at ?? null,
      reps,
      lapsesBefore,
      stepsBefore,
      burnedBefore,
      reps === 0 ? null : card.introduced_at,
      last.card_id,
    );
    if (last.state_before === 'new') {
      const deck = db
        .prepare('select d.id from decks d join notes n on n.deck_id = d.id join cards c on c.note_id = n.id where c.id = ?')
        .get(last.card_id) as { id: number } | undefined;
      if (deck) {
        db.prepare(
          'update day_counts set new_introduced = max(0, new_introduced - 1) where day_key = ? and deck_id = ?',
        ).run(last.day_key, deck.id);
      }
    }
    db.prepare('delete from reviews where id = ?').run(last.id);
  });
  undo();
  return { cardId: last.card_id };
}

/** Whether an answer is still on the books: what tells an undo that was refused from one already done. */
export function attemptStands(attemptId: string): boolean {
  return getDb().prepare('select 1 from reviews where attempt_id = ? and counted = 1').get(attemptId) !== undefined;
}

/**
 * Cards in each stage, counting only cards that have been started.
 *
 * A card never shown has no stage. Counting it as Apprentice made Apprentice
 * whatever the import size happened to be: on 31 October, 265 of the 290
 * "Apprentice" cards were one deck's cards nobody had seen, and the bar could
 * not tell being learned from not begun. Those are `notStartedCount` now.
 */
export function stageCounts(): Record<StageName, number> {
  const rows = getDb()
    .prepare(
      `select c.stability from cards c join notes n on n.id = c.note_id
       where n.hidden_at is null and c.suspended_at is null and c.state != 'new'`,
    )
    .all() as { stability: number | null }[];
  const counts: Record<StageName, number> = { apprentice: 0, guru: 0, master: 0, enlightened: 0, burned: 0 };
  for (const row of rows) counts[stageForStability(row.stability)] += 1;
  return counts;
}

/** Cards still waiting for their first showing, by the predicate `stageCounts` leaves out. */
export function notStartedCount(): number {
  const row = getDb()
    .prepare(
      `select count(*) as n from cards c join notes n on n.id = c.note_id
       where n.hidden_at is null and c.suspended_at is null and c.state = 'new'`,
    )
    .get() as { n: number };
  return row.n;
}

/**
 * Cards the review screen would mark Slowed, by the rule `toQueueCard` uses.
 * Only cards still in rotation: a leech is on the trouble list instead, and a
 * burned card is never shown with the mark.
 */
function slowedCount(): number {
  const row = getDb()
    .prepare(
      `select count(*) as n from cards c join notes n on n.id = c.note_id
       where ${IN_ROTATION_SQL} and n.hidden_at is null and c.state != 'new' and c.difficulty > ?`,
    )
    .get(SLOWED_ABOVE) as { n: number };
  return row.n;
}

export function snapshotStages(): void {
  const counts = stageCounts();
  const today = dayKey(Date.now(), getDayConfig());
  getDb()
    .prepare(
      `insert into stage_snapshots(day_key, apprentice, guru, master, enlightened, burned, slowed)
       values(?,?,?,?,?,?,?)
       on conflict(day_key) do update set apprentice=excluded.apprentice, guru=excluded.guru,
         master=excluded.master, enlightened=excluded.enlightened, burned=excluded.burned, slowed=excluded.slowed`,
    )
    .run(today, counts.apprentice, counts.guru, counts.master, counts.enlightened, counts.burned, slowedCount());
}
