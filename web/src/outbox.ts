/**
 * Answers the server has not heard yet, kept on the phone and sent in order.
 *
 * A grade used to need the server's word before the next card appeared, so a
 * tunnel ended the sitting. Now an answer that cannot be delivered is written
 * here and the sitting goes on. Order is the whole of the protocol: a card
 * missed and then remembered is a different card if the two arrive the other way
 * round, so while anything is waiting, everything after it waits behind it.
 *
 * There is nothing to merge, because one person answers on one phone, and
 * nothing to fear from sending twice, because each answer carries the attempt it
 * was minted with and the server applies an attempt once. An undo is the same:
 * it names the attempt it takes back, and goes out after it.
 */
import type { Grade, GradeResult, QueueCard } from '../../shared/types';
import { api, ApiError, isOnline } from './api';

export interface Answer {
  cardId: number;
  grade: Grade;
  durationMs: number;
  practice: boolean;
  attemptId: string;
  sessionId: string;
}

type Outgoing =
  | ({ kind: 'grade'; at: number } & Answer)
  | { kind: 'undo'; attemptId: string };

/**
 * Deliberately outside the `onki.` root that `clearCache` sweeps. Everything
 * there can be had again from the server; this is the one thing on the phone
 * that exists nowhere else, and signing out or an expired session must not cost
 * you a sitting.
 */
const KEY = 'onki-outbox';

export const OUTBOX_EVENT = 'onki:outbox';

function read(): Outgoing[] {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? '[]') as Outgoing[];
  } catch {
    return [];
  }
}

/** False when the phone would not keep it, which the caller must not hide. */
function write(entries: Outgoing[]): boolean {
  try {
    localStorage.setItem(KEY, JSON.stringify(entries));
  } catch {
    return false;
  }
  window.dispatchEvent(new Event(OUTBOX_EVENT));
  return true;
}

/** How many answers are waiting, leaving out any that have been taken back since. */
export function waitingAnswers(): number {
  const entries = read();
  const undone = new Set(entries.flatMap((entry) => (entry.kind === 'undo' ? entry.attemptId : [])));
  return entries.filter((entry) => entry.kind === 'grade' && !undone.has(entry.attemptId)).length;
}

/**
 * Whether a failure means "the server did not get to say".
 *
 * Zero is no connection. The 502–530 range is Traefik or Cloudflare speaking for
 * an app that is not there, which is what every deploy looks like for a few
 * seconds. Anything else is an answer, and is treated as one.
 */
function undelivered(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 0 || err.status >= 502);
}

/**
 * Give an answer: to the server if it is there, to the outbox if not.
 *
 * Throws only when neither would take it, so a card that advances has always
 * been recorded somewhere.
 */
export async function submit(answer: Answer, card: QueueCard): Promise<GradeResult> {
  const at = Date.now();
  if (isOnline() && read().length === 0) {
    try {
      return await api.grade(answer, 0);
    } catch (err) {
      // It may have landed all the same. It keeps its attempt, so sending it
      // again is answered from the first one rather than counted twice.
      if (!undelivered(err)) throw err;
    }
  }
  if (!write([...read(), { kind: 'grade', at, ...answer }])) throw new ApiError('This phone could not keep the answer.', 0);
  void flush();
  return unheard(card, answer.grade);
}

/** Take an answer back. False when the server has it and will not let it go. */
export async function takeBack(attemptId: string): Promise<boolean> {
  if (isOnline() && read().length === 0) {
    try {
      const { undone, stands } = await api.undo(attemptId);
      return undone !== null || !stands;
    } catch (err) {
      if (!undelivered(err)) throw err;
    }
  }
  // Behind the answer rather than instead of it. Crossing out an unsent answer
  // is only safe if it was truly never sent, and a request that timed out looks
  // exactly like one that arrived.
  if (!write([...read(), { kind: 'undo', attemptId }])) throw new ApiError('This phone could not keep that.', 0);
  void flush();
  return true;
}

let sending: Promise<ApiError | null> | null = null;

/** Send what is waiting. Null when nothing is left, otherwise what stopped it. */
export function flush(): Promise<ApiError | null> {
  if (sending) return sending;
  if (read().length === 0) return Promise.resolve(null);
  sending = drain();
  return sending;
}

async function drain(): Promise<ApiError | null> {
  try {
    for (let next = read()[0]; next; next = read()[0]) {
      try {
        if (next.kind === 'grade') await api.grade(next, Date.now() - next.at);
        else await api.undo(next.attemptId);
      } catch (err) {
        const status = err instanceof ApiError ? err.status : 0;
        // 400 and 410 are the server saying this can never be applied: the card
        // is gone. Anything else might be, so it stays, and so does what is
        // behind it.
        if (status !== 400 && status !== 410) return err instanceof ApiError ? err : new ApiError(String(err), 0);
      }
      // By identity, not by position: answers are appended while this one is out.
      const { kind, attemptId } = next;
      write(read().filter((entry) => entry.kind !== kind || entry.attemptId !== attemptId));
    }
    return null;
  } finally {
    // In the same breath as the last look at the queue, so an answer given just
    // after it starts a new run instead of joining one that has finished.
    sending = null;
  }
}

/**
 * What is known about a grade nobody has applied yet: whether the card comes
 * back in this sitting, which the server said in advance, and nothing else.
 * Where it moved to is the scheduler's to say, so the stage stays where it was
 * and the summary says why it lists no moves.
 */
function unheard(card: QueueCard, grade: Grade): GradeResult {
  const requeued = card.thisSession?.includes(grade) ?? false;
  return {
    cardId: card.cardId,
    grade,
    requeued,
    stateAfter: requeued ? (card.state === 'new' || card.state === 'learning' ? 'learning' : 'relearning') : card.state,
    stageBefore: card.stage,
    stageAfter: card.stage,
    levelBefore: card.level,
    levelAfter: card.level,
    stageChanged: false,
    intervalDays: null,
    suspended: false,
    // A repeat missed again comes back again; one remembered leaves.
    ...(requeued ? { thisSession: ['forgot'] as Grade[] } : {}),
  };
}
