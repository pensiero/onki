/// <reference lib="webworker" />
import { cacheNames } from 'workbox-core';
import { precacheAndRoute, cleanupOutdatedCaches, getCacheKeyForURL } from 'workbox-precaching';
import { AUDIO_CACHE } from './audio-cache';

declare const self: ServiceWorkerGlobalScope;

const SHELL = self.__WB_MANIFEST;

/**
 * The app itself, put back if it has gone missing.
 *
 * workbox stores the shell once, when a worker installs, and a worker installs
 * once per release. Anything that empties the caches in between — "Clear cached
 * data" in Settings does exactly that — therefore left an app that opened
 * perfectly with a connection and not at all without one, until the next
 * release, with nothing on screen to say so.
 *
 * Checked on every open, which costs one look at a cache when nothing is wrong.
 * All of it or none: after a release this worker's files are gone from the
 * server, and the new index.html kept beside the old scripts is a blank page.
 *
 * Registered before workbox's own listener, which must stay so: answering a
 * request stops every listener after it, and workbox answers this one.
 */
self.addEventListener('fetch', (event) => {
  if (event.request.mode === 'navigate') event.waitUntil(restoreShell().catch(() => {}));
});

async function restoreShell(): Promise<void> {
  const cache = await caches.open(cacheNames.precache);
  const keys = SHELL.map((entry) => getCacheKeyForURL(typeof entry === 'string' ? entry : entry.url)!);
  const held = new Set((await cache.keys()).map((request) => request.url));
  if (keys.every((key) => held.has(key))) return;
  const files = await Promise.all(keys.map((key) => fetch(key, { cache: 'reload' })));
  if (!files.every((file) => file.ok)) return;
  await Promise.all(files.map((file, i) => cache.put(keys[i]!, file)));
}

cleanupOutdatedCaches();
precacheAndRoute(SHELL);

self.addEventListener('install', () => { void self.skipWaiting(); });
self.addEventListener('activate', (event) => { event.waitUntil(self.clients.claim()); });

/**
 * Audio, cached forever, hand-rolled rather than via a workbox strategy.
 *
 * `/media/<sha1>` is content-addressed: the bytes at a URL can never change, so
 * cache-first is not a staleness trade-off, it is simply correct. It matters
 * because the same clips repeat for months — a card reviewed twenty times over
 * a year downloads its audio once — and because the whole collection is a few
 * megabytes, small enough to carry offline and stop paying roaming for.
 *
 * The cache name is a constant shared with the app (see audio-cache.ts), not
 * workbox's derived runtime name, because the Settings screen writes into this
 * same cache directly when you ask it to save everything ahead of a trip.
 *
 * API responses are deliberately NOT cached here. They are small, they must be
 * fresh (the day's counts change under you), and the last-known state each
 * screen paints from already lives in localStorage.
 */
self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith('/media/')) return;
  event.respondWith(audioFirst(request));
});

async function audioFirst(request: Request): Promise<Response> {
  const cache = await caches.open(AUDIO_CACHE);
  const hit = await cache.match(request);
  if (hit) return hit;
  const response = await fetch(request);
  // Only a real 200 is worth keeping: a 404 or an opaque error would otherwise
  // be pinned forever by the very immutability that makes this safe.
  if (response.ok && response.status === 200) await cache.put(request, response.clone());
  return response;
}

/**
 * The daily nudge, counted at the moment it is drawn rather than the moment it
 * was sent.
 *
 * A push is queued, not delivered: the phone may have been asleep or offline
 * for hours, and the payload carries whatever was true when the server composed
 * it. That produced a notification announcing fifteen cards waiting over an app
 * that had nothing waiting at all — the reviews had been done in between. The
 * payload is now a fallback; the live answer comes from /api/waiting, which is
 * two integers and costs nothing.
 *
 * Every push must show something (iOS revokes the subscription of a service
 * worker that stays silent), so zero is stated rather than swallowed. It reads
 * as reassurance instead of a chore, which is the honest thing for it to say.
 */
self.addEventListener('push', (event) => {
  const data = (() => {
    try { return event.data?.json() ?? {}; } catch { return {}; }
  })() as { title?: string; body?: string; url?: string };

  event.waitUntil(
    (async () => {
      const counts = await liveCounts();
      const title = counts?.title ?? data.title ?? 'Reviews waiting';
      const body =
        counts && counts.total === 0 ? 'Nothing to do — you’re caught up.' : data.body ?? 'Tap to start a session.';
      await self.registration.showNotification(title, {
        body,
        icon: '/icon-192.png',
        badge: '/icon-192.png',
        tag: 'onki-daily',
        data: { url: data.url ?? '/' },
      });
    })(),
  );
});

/**
 * The live counts, and the sentence that describes them.
 *
 * The wording arrives with the numbers rather than being rebuilt here: this
 * worker is deployed as part of the app but composed nothing else, and a second
 * copy of the server's phrasing is one that drifts the first time either side is
 * edited alone. `reminderTitle` in server/src/push.ts is the only author.
 */
async function liveCounts(): Promise<{ due: number; new: number; total: number; title: string } | null> {
  try {
    // Same-origin and cookie-bearing by default; a signed-out or offline phone
    // simply falls back to the payload rather than showing nothing.
    const response = await fetch('/api/waiting', { cache: 'no-store' });
    if (!response.ok) return null;
    return (await response.json()) as { due: number; new: number; total: number; title: string };
  } catch {
    return null;
  }
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data as { url?: string } | undefined)?.url ?? '/';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow(url);
    }),
  );
});
