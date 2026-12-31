/**
 * The next few days of cards, held on the phone, and the sitting made from them
 * when there is no server to ask.
 *
 * The session fetched ahead of the tap is not enough. The phone last hears from
 * the server at the end of a sitting, when nothing is waiting; what a flight the
 * next morning needs is the sitting that did not exist yet. So the server sends
 * what comes due over the next days, with when, and this picks out what is
 * available at the moment of asking.
 *
 * It schedules nothing. A card answered from here is crossed off and stays off
 * until the server has heard the answer and sent a new pack — so a card missed
 * offline returns within its sitting, but not the next day if the phone is
 * still offline then. Doing better means running FSRS in two places.
 */
import type { OfflinePack, QueueCard } from '../../shared/types';
import { composeSession, sessionLength } from '../../shared/session';
import { api } from './api';
import { saveAll } from './audio-cache';
import { readCache, writeCache } from './cache';

const KEY = 'offline';
const DAY_MS = 86_400_000;

interface Held {
  pack: OfflinePack;
  fetchedAt: number;
  /** Cards answered since, by when: off the pile, and new ones off their day's allowance. */
  answered: Record<number, number>;
}

/** How old the pack may get while nothing has been answered. Its contents change only with grades and the day. */
const STALE_MS = 6 * 3_600_000;

/**
 * Bring the pack up to date, and the audio for it: a card whose clip is missing
 * is half a card. Every clip is one the next days would download anyway, and it
 * is kept for good, so this costs a data plan nothing but the moment it is paid.
 *
 * Skipped while the pack on hand is still right, because this is asked on every
 * return to the app and the pack is by far the largest thing it could fetch.
 * `changed` is for when something other than a grade moved it: a deck switched
 * on, an import.
 */
export async function refreshPack(changed: boolean): Promise<void> {
  const held = readCache<Held>(KEY);
  const now = Date.now();
  const current =
    held && !changed && Object.keys(held.answered).length === 0
    && now - held.fetchedAt < STALE_MS && now < held.pack.rolloverAt;
  const pack = current ? held.pack : await api.offline();
  if (!current) {
    // An answer given while this was in flight is not in it, and must stay crossed off.
    const since = Object.entries(readCache<Held>(KEY)?.answered ?? {}).filter(([, at]) => at >= now);
    writeCache(KEY, { pack, fetchedAt: now, answered: Object.fromEntries(since) } satisfies Held);
  }
  const clips = [...pack.reviews, ...pack.fresh].flatMap((card) => card.audioUrl ?? []);
  await saveAll([...new Set(clips)], () => {});
}

/** Cross a card off once answered, or put it back when that answer is undone. */
export function markAnswered(cardId: number, answered: boolean): void {
  const held = readCache<Held>(KEY);
  if (!held) return;
  if (answered) held.answered[cardId] ??= Date.now();
  else delete held.answered[cardId];
  writeCache(KEY, held);
}

function available(now: number): { reviews: QueueCard[]; fresh: QueueCard[]; pack: OfflinePack } | null {
  const held = readCache<Held>(KEY);
  if (!held) return null;
  const { pack, answered } = held;
  // Days counted from the server's own rollover, so a phone in another time zone
  // agrees with it about which day this is.
  const day = (ms: number) => (ms < pack.rolloverAt ? 0 : 1 + Math.floor((ms - pack.rolloverAt) / DAY_MS));
  const today = day(now);
  const allowance = today === 0 ? pack.newToday : pack.newPerDay;
  const spent = pack.fresh.filter((card) => answered[card.cardId] !== undefined && day(answered[card.cardId]!) === today);
  const open = (card: QueueCard) => answered[card.cardId] === undefined;
  return {
    pack,
    reviews: pack.reviews.filter((card) => card.availableAt <= now && open(card)),
    fresh: pack.fresh.filter(open).slice(0, Math.max(0, allowance - spent.length)),
  };
}

/** The sitting the phone can offer on its own. Empty when it holds nothing available. */
export function heldSession(): QueueCard[] {
  const held = available(Date.now());
  if (!held) return [];
  const { reviews, fresh, pack } = held;
  return composeSession(reviews, fresh, sessionLength(pack.sessionSize, reviews.length + fresh.length), pack.newCardOrder);
}

/** What is waiting by the phone's own reckoning, in the home screen's terms. */
export function heldCounts(): { dueNow: number; newRemaining: number } | null {
  const held = available(Date.now());
  return held && { dueNow: held.reviews.length, newRemaining: held.fresh.length };
}
