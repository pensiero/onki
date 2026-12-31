import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Scheduler and session constants.
 *
 * These are deliberately NOT user settings. The brief asked for a small app,
 * and every one of these is a decision that wants making once, carefully, with
 * a simulation behind it — not a dial to fiddle with at 23:50. Changing one is
 * a deploy. The complete list of things that ARE settings lives in `settings`
 * (see db.ts): per-deck new/day and paused, global new/day, session length,
 * where new cards sit in the queue, rollover.
 */
export const CONFIG = {
  /**
   * Above FSRS's documented 0.90 default, deliberately.
   *
   * The published optimum minimises reviews per unit of retained knowledge.
   * That is the wrong objective here: simulated with the exact ts-fsrs build we
   * ship, a 1500-card library settles at ~20 reviews/day at R=0.90 and ~120 at
   * R=0.95. Doubling 300/day would be ruinous; doubling 20/day is the
   * difference between an app that has something for you and one that does not.
   * 0.95 also keeps all five stages populated instead of burning 78% of the
   * collection inside two years, and it drops the miss rate from 1-in-10 to
   * 1-in-20, which matters for an app measured on whether it gets opened.
   */
  desiredRetention: 0.95,

  /**
   * Cards per session, until you change it in Settings.
   *
   * Same total work either way; the queue in front of you looks finite. This is
   * the one number here that IS a setting — see `session_size` in db.ts — because
   * unlike retention or the leech threshold it costs nothing to be wrong about:
   * it changes the size of the batch, never what is owed.
   */
  defaultSessionSize: 20,

  /** Guard rails for the session-length setting. */
  minSessionSize: 5,
  maxSessionSize: 60,

  /**
   * One short step, and it exists for failure only.
   *
   * ts-fsrs ships Anki's historical `1m 10m`, which means a *correct* answer on
   * a new card schedules it ten minutes out — so it comes back in the same
   * sitting, immediately after you have just proved you know it. That reads as a
   * bug, it doubles the length of a new-card session, and it is the weakest
   * thing FSRS does: the algorithm already computes a first interval from the
   * grade, and both the FSRS authors and Anki's own FSRS guidance say learning
   * steps should be few and short, or dropped entirely, precisely because long
   * step ladders fight the model rather than feed it.
   *
   * With a single step the behaviour becomes the one you would describe out
   * loud: got it -> it leaves for a day or more; got it wrong -> it comes back
   * ten minutes later, in this sitting, which is the one case where a same-day
   * second look is worth its cost. Relearning keeps the same shape for the same
   * reason.
   *
   * Changing the *number* of steps changes what `cards.learning_steps` can
   * legally hold, so the value is clamped on read — see `toFsrsCard`.
   */
  learningSteps: ['10m'],
  relearningSteps: ['10m'],

  /**
   * Where new cards sit in a session, until you change it in Settings.
   *
   * 'first' front-loads them, which is when attention is highest and is what
   * you almost always want; 'mixed' spreads them through the reviews; 'last'
   * keeps the day's obligations ahead of the day's new material.
   */
  defaultNewCardOrder: 'first',

  /**
   * How far a remembered card's difficulty climbs back down, per day it is
   * remembered: this fraction of the way to where a clean card sits.
   *
   * FSRS moves difficulty by exactly zero on a Good. One Forgot takes a clean
   * card from 2.1 to 7.4, and from then on only Easy can bring it down — so a
   * card missed once in its first five minutes was shown fourteen times in
   * ninety days against six for a clean one, however often it was remembered
   * afterwards. The review log disagreed with "hard forever": 25% forgotten the
   * day after a miss, 15% after one good day, none of fourteen after two or more.
   * Recovery is real, and it is gradual.
   *
   * A quarter, not a reset and not a half. Simulated with the shipped ts-fsrs
   * build, 0.25 brings that card to ten showings and difficulty 3.0; 0.5 saves
   * one more showing for twice the exposure to those 15–25% miss rates. It
   * corrects itself either way: a card that really is hard fails again, and the
   * Forgot puts the difficulty straight back.
   *
   * FSRS's own lever for this, `w[7]` (mean reversion), was the alternative and
   * is worse: its target is D0(Easy), which is below 1 unclamped, so raising it
   * drags every card — clean ones included — to the floor and lengthens every
   * interval in the collection. This touches only cards above the clean baseline.
   *
   * A deliberate departure from FSRS. If parameters are ever optimised on
   * onki's history, the optimiser replays difficulty by its own rules and this
   * wants re-deciding then. See DECISIONS.md §18.
   */
  difficultyRecovery: 0.25,

  /** Lapses before a card auto-suspends and lands on the trouble list. */
  leechThreshold: 8,

  defaultNewPerDay: 15,
  defaultGlobalNewPerDay: 15,

  defaultRolloverHour: 4,
  /** Until the first import settles it: this machine's own time zone. */
  defaultAnchorOffsetMinutes: -new Date().getTimezoneOffset(),

  maximumInterval: 36500,
} as const;

/**
 * server/data in this repository, wherever the command was run from: started
 * from another folder, onki would otherwise open on an empty collection. The
 * entry is in server/src under tsx and in server/dist/server/src once compiled.
 */
const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = [join(HERE, '..'), join(HERE, '../../..')].find((dir) => existsSync(join(dir, 'package.json'))) ?? process.cwd();

export const DATA_DIR = process.env.ONKI_DATA_DIR ?? join(SERVER, 'data');
export const DB_PATH = join(DATA_DIR, 'onki.db');
export const MEDIA_DIR = join(DATA_DIR, 'media');
export const SNAPSHOT_DIR = join(DATA_DIR, 'snapshot');
export const PORT = Number(process.env.PORT ?? 8080);
export const IS_PROD = process.env.NODE_ENV === 'production';
