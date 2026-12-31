/**
 * How a sitting is put together, in one place because two sides now do it: the
 * server, from the database, and the phone, from the cards it holds when there
 * is no server to ask. A session that came out a different length, or in a
 * different order, depending on the signal would be two apps.
 */
import type { NewCardOrder } from './types.js';

/**
 * How many cards the next sitting holds, given what is waiting.
 *
 * The last batch of the day absorbs the stub rather than leaving it. A session
 * length is a comfortable batch size, not a boundary anything real sits on: 25
 * new cards against a 20-card session left five stranded behind a second tap,
 * and being handed a five-card session reads as a bug even when it is
 * arithmetic. So when everything still waiting would overrun the batch by no
 * more than a quarter, the batch stretches to swallow it and the day is done in
 * one sitting. Anything larger is genuinely more than one sitting and is left
 * to batch normally — the point of a finite queue is that it ends.
 */
export function sessionLength(requested: number, waiting: number): number {
  return waiting > requested && waiting <= longestSession(requested) ? waiting : requested;
}

/** The most a sitting of this length can stretch to. Why Settings says "about". */
export function longestSession(requested: number): number {
  return requested + Math.ceil(requested / 4);
}

/**
 * The sitting itself, from what is available: reviews soonest due first, new
 * cards in deck priority order, already cut to the day's allowance.
 *
 * A quarter of the session is reserved for new cards when there is a backlog,
 * but new material may fill the whole session when there is nothing due —
 * otherwise day one shows five cards instead of the day's allowance.
 *
 * Except under 'last', which reserves nothing. "Last" means after the day's
 * reviews, not after this batch's: with 60 due and a 20-card session, a
 * reservation put five new cards at the tail of every batch, so new material
 * arrived in the first sitting while forty reviews were still owed — the
 * opposite of what Settings promises. New cards now only fill whatever room the
 * remaining reviews leave, so they appear once the backlog is cleared. A backlog
 * that is never cleared therefore introduces nothing, which is the preference
 * being expressed.
 */
export function composeSession<T>(reviews: T[], fresh: T[], limit: number, mode: NewCardOrder): T[] {
  const reserved = mode === 'last' ? 0 : Math.max(1, Math.floor(limit / 4));
  const room = Math.min(limit, Math.max(reserved, limit - reviews.length));
  const chosen = fresh.slice(0, room);
  return order(reviews.slice(0, Math.max(0, limit - chosen.length)), chosen, mode);
}

/**
 * Where the new cards sit relative to the reviews.
 *
 * 'first' is the default and the reason this is a setting at all: interleaving
 * was the only behaviour, so a new card could turn up after twenty reviews, at
 * the point in a sitting where attention is lowest and where meeting unfamiliar
 * material is most expensive. Front-loading spends the freshest attention on the
 * only cards that have no memory to fall back on. The other two orders exist
 * because the opposite preference is legitimate — clear the debt first — and
 * because neither costs anything but a branch.
 */
function order<T>(reviews: T[], fresh: T[], mode: NewCardOrder): T[] {
  if (mode === 'first') return [...fresh, ...reviews];
  if (mode === 'last') return [...reviews, ...fresh];
  return interleave(reviews, fresh);
}

/** Spreads new cards evenly through the review cards rather than clumping them. */
function interleave<T>(reviews: T[], fresh: T[]): T[] {
  if (fresh.length === 0) return reviews;
  if (reviews.length === 0) return fresh;
  const out: T[] = [];
  const gap = (reviews.length + fresh.length) / fresh.length;
  let nextNew = 0;
  let r = 0;
  let f = 0;
  for (let i = 0; i < reviews.length + fresh.length; i++) {
    if (f < fresh.length && i >= nextNew) {
      out.push(fresh[f]!);
      f += 1;
      nextNew += gap;
    } else if (r < reviews.length) {
      out.push(reviews[r]!);
      r += 1;
    } else if (f < fresh.length) {
      out.push(fresh[f]!);
      f += 1;
    }
  }
  return out;
}
