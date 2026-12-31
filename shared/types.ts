/** Types and constants shared by the server and the web client. */

export type StageName = 'apprentice' | 'guru' | 'master' | 'enlightened' | 'burned';

/**
 * Stage bands are expressed in FSRS *stability* (days), not in the scheduled
 * interval. The interval is f(stability, desiredRetention), so banding on it
 * would silently reshuffle every card's tier whenever retention is tuned.
 * Stability is the model's estimate of the actual memory half-life — the thing
 * that is genuinely climbing.
 */
export const STAGE_BANDS: { name: StageName; minStability: number }[] = [
  { name: 'burned', minStability: 365 },
  { name: 'enlightened', minStability: 120 },
  { name: 'master', minStability: 30 },
  { name: 'guru', minStability: 5 },
  { name: 'apprentice', minStability: 0 },
];

export const STAGE_ORDER: StageName[] = ['apprentice', 'guru', 'master', 'enlightened', 'burned'];

export const STAGE_LABEL: Record<StageName, string> = {
  apprentice: 'Apprentice',
  guru: 'Guru',
  master: 'Master',
  enlightened: 'Enlightened',
  burned: 'Burned',
};

export function stageForStability(stability: number | null): StageName {
  if (stability == null) return 'apprentice';
  for (const band of STAGE_BANDS) if (stability >= band.minStability) return band.name;
  return 'apprentice';
}

/**
 * Where each numbered step inside a stage begins, in stability days. A stage
 * with one entry has no steps and is never numbered.
 *
 * A step is roughly one remembered review. Stability on a clean card climbs
 * 2.3 → 7.3 → 19.8 → 48 → 107 → 222 → 434, so the boundaries are cut where
 * each of those lands in a step of its own: Apprentice, Guru 1, Guru 2,
 * Master 1, Master 2, Enlightened, Burned. Apprentice, Enlightened and Burned
 * hold one review each on that path, so a number there would only ever read 1.
 * Apprentice was split once, at 2.5, for the lapsed cards that climb back
 * through it (2.7, then 4.8); they are the few, and "Apprentice 1" on nearly
 * every young card was a number that never moved.
 *
 * Display only, like the stages themselves, and banded on stability for the
 * same reason: retention can be retuned without renumbering anything.
 */
export const STAGE_STEPS: Record<StageName, number[]> = {
  apprentice: [0],
  guru: [5, 15],
  master: [30, 60],
  enlightened: [120],
  burned: [365],
};

export interface StageLevel {
  stage: StageName;
  /** 1-based step within the stage; null for a stage that has no steps. */
  step: number | null;
}

export function levelForStability(stability: number | null): StageLevel {
  const stage = stageForStability(stability);
  const starts = STAGE_STEPS[stage];
  if (starts.length < 2) return { stage, step: null };
  let step = 1;
  for (let i = 1; i < starts.length; i++) if ((stability ?? 0) >= starts[i]!) step = i + 1;
  return { stage, step };
}

export function levelLabel(level: StageLevel): string {
  return STAGE_LABEL[level.stage] + (level.step === null ? '' : ' ' + level.step);
}

export type CardState = 'new' | 'learning' | 'review' | 'relearning';

/**
 * Wire values, not labels. `got_it` is written into every row of the reviews
 * table, so it outlives whatever the button happens to say — the button reads
 * "Remembered".
 */
export type Grade = 'forgot' | 'got_it' | 'easy';

/**
 * Where new cards sit in a session's queue. A wire value like `Grade`: it is
 * written into `settings`, so it outlives whatever the Settings screen calls it.
 */
export type NewCardOrder = 'first' | 'mixed' | 'last';

/** Script detection drives typography only: Japanese is set in Gothic, Latin in mono. */
export type Script = 'jp' | 'latin';

export interface AnswerPart {
  field: string;
  text: string;
  script: Script;
}

export interface QueueCard {
  cardId: number;
  noteId: number;
  prompt: string;
  promptScript: Script;
  /** Answer fields in the order the Anki template lists them. Order is preserved exactly. */
  answerParts: AnswerPart[];
  audioUrl: string | null;
  state: CardState;
  isNew: boolean;
  deckName: string;
  stage: StageName;
  level: StageLevel;
  /**
   * Growing more slowly than a clean card would, because a recent miss raised
   * its difficulty. It clears by itself as `difficultyRecovery` walks the
   * difficulty back down: six remembered days after a single miss.
   */
  slowed: boolean;
  /**
   * How long each button would send the card away for, in milliseconds, as of
   * when the card was served. Absent from practice, which sends nowhere, and from
   * any server older than the field.
   */
  nextIn?: Record<Grade, number>;
  /**
   * The grades that bring the card back in this sitting, whose buttons say so
   * instead of quoting a wait: their due date is ten minutes out, and the queue
   * hands the card back at the end of the session, well before that. Optional,
   * not folded into `nextIn`, so a bundle older than the field still reads
   * numbers and a server older than it still sends them.
   */
  thisSession?: Grade[];
}

/**
 * The next few days of cards, kept on the phone so a sitting can happen with no
 * connection. See `buildOfflinePack` on the server and `offline.ts` in the app.
 */
export interface OfflinePack {
  /** When today ends and the new-card allowance refills, as absolute UTC ms. */
  rolloverAt: number;
  sessionSize: number;
  newCardOrder: NewCardOrder;
  /** New cards still allowed today, and on each day after it. */
  newToday: number;
  newPerDay: number;
  /** Soonest due first. */
  reviews: (QueueCard & { availableAt: number })[];
  /** Today's allowance first, then each following day's. */
  fresh: QueueCard[];
}

export interface GradeResult {
  cardId: number;
  /**
   * The grade the server applied. Normally the one you sent; on a retried
   * attempt it is the one the first, lost request already applied, which is
   * what the session tally has to count.
   */
  grade: Grade;
  requeued: boolean;
  /** The card's state after grading. A requeued card is relabelled with it. */
  stateAfter: CardState;
  stageBefore: StageName;
  stageAfter: StageName;
  /** The same two, with the step inside the stage, so the summary can name it. */
  levelBefore: StageLevel;
  levelAfter: StageLevel;
  stageChanged: boolean;
  intervalDays: number | null;
  suspended: boolean;
  /**
   * The buttons' waits for the card as it now stands, set only when it is
   * requeued: it comes back in this sitting from somewhere new, and the waits it
   * was served with describe the place it has just left.
   */
  nextIn?: Record<Grade, number>;
  /** As on `QueueCard`, for the same requeued card. */
  thisSession?: Grade[];
}

export interface HomeState {
  /** Started cards only; a card never shown has no stage. */
  stages: Record<StageName, number>;
  /** Cards not yet shown once. Absent from home cached before it was split out. */
  notStarted?: number;
  dueNow: number;
  newRemaining: number;
  newPerDay: number;
  /** So "Next 20" on the summary says the number the next session will hold. */
  sessionSize: number;
  /**
   * When there is next something to do, and what it will be. Null if nothing
   * ever will be — an empty collection, or every deck switched off.
   *
   * This is the only "when" the home screen has. A bare `nextDueAt` sat beside
   * it for one revision and was a second, quieter answer to the same question
   * that knew about one of the two clocks; two answers to one question is how
   * they drift apart.
   */
  nextSession: NextSession | null;
  totalCards: number;
}

/**
 * The next time the app is worth opening, and the queue as it will stand then.
 *
 * Two clocks feed this, which is why it is a shape rather than a timestamp:
 * reviews arrive when FSRS says they are due, new cards arrive at the day
 * rollover when the allowance refills. Whichever comes first sets `at`. Naming
 * the hour without naming the contents answered the smaller half of the
 * question — whether it is worth opening the app at 4am is not something the
 * number of hours can tell you.
 */
export interface NextSession {
  at: string;
  reviews: number;
  newCards: number;
}

export interface ForecastBucket {
  date: string;
  count: number;
  cumulative: number;
}

export interface HeatmapDay {
  date: string;
  reviews: number;
}

export interface StageHistoryPoint {
  date: string;
  apprentice: number;
  guru: number;
  master: number;
  enlightened: number;
  burned: number;
  /**
   * Cards marked Slowed that day, whatever their stage. Null on days before it
   * was recorded: a fading state cannot be rebuilt from stage counts.
   */
  slowed: number | null;
}

export interface BurnedItem {
  prompt: string;
  japanese: string;
  burnedAt: string;
  daysToBurn: number;
  reviews: number;
  lapses: number;
}

export interface TroubleItem {
  cardId: number;
  prompt: string;
  japanese: string;
  lapses: number;
  suspended: boolean;
  stage: StageName;
}

export interface LifetimeStats {
  totalReviews: number;
  totalMs: number;
  daysStudied: number;
  accuracy30d: number | null;
  accuracyAllTime: number | null;
  firstReviewAt: string | null;
}

export interface ProgressState {
  forecast: ForecastBucket[];
  heatmap: HeatmapDay[];
  stageHistory: StageHistoryPoint[];
  lifetime: LifetimeStats;
  recentlyBurned: BurnedItem[];
  /** Every burned card burned practice can draw on; absent from progress cached before it existed. */
  burnedCount?: number;
  trouble: TroubleItem[];
}
