/**
 * Last-known state, kept on the device.
 *
 * Every screen in this app is one small JSON document behind one round trip to
 * the server. The round trip is not the problem — the server answers in under two
 * milliseconds — but painting *nothing* until it lands is: opening the app or
 * changing tab showed a blank screen or "Loading…" for the whole flight time.
 *
 * So each payload is written here as it arrives and read back synchronously on
 * the next boot. The screen paints immediately from what was true last time and
 * corrects itself when the network answers, which is almost always the same
 * numbers. Storage failures are silent and simply mean the old behaviour.
 */

/**
 * The version is part of the key, and it must be bumped whenever a cached
 * payload's *shape* changes. A screen that paints synchronously from last
 * week's JSON will happily read a field that no longer exists — reaching into
 * a nested object that used to be there is a blank screen on open, which is
 * precisely the failure this cache was built to prevent. Bumping costs one
 * slow first paint and nothing else.
 */
const ROOT = 'onki.';
const PREFIX = ROOT + 'v3.';

export function readCache<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

export function writeCache(key: string, value: unknown): void {
  try {
    localStorage.setItem(PREFIX + key, JSON.stringify(value));
  } catch {
    /* private mode, quota, disabled storage — the app still works */
  }
}

/**
 * Signing out must not leave the next person's first paint showing your deck.
 * Swept on the unversioned root so that payloads written by an older build go
 * with it rather than sitting in storage forever.
 */
export function clearCache(): void {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(ROOT)) localStorage.removeItem(key);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Everything this device is holding on onki's behalf: the last-known payloads
 * above, the offline audio, and the service worker's copy of the app shell.
 *
 * The reason to want this is not tidiness, it is diagnosis. When a screen shows
 * a number that the server disagrees with, or a build behaves like the one
 * before it, the question is always "is this the app or is this the copy of the
 * app on my phone" — and the only way to answer it from a phone is to throw the
 * copy away. Nothing here is state: every byte of it is derived from the server
 * and comes back on the next load, at the cost of one slow paint and, for
 * audio, one re-download. The one thing on the phone that *is* state, answers
 * not yet sent, is kept elsewhere on purpose and survives this (see outbox.ts).
 */
export async function clearDeviceStorage(): Promise<void> {
  clearCache();
  try {
    const names = await caches.keys();
    await Promise.all(names.map((name) => caches.delete(name)));
  } catch {
    /* private mode, or storage disabled — there was nothing held anyway */
  }
}
