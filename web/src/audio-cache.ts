/**
 * The offline audio store, shared by the app and the service worker.
 *
 * One cache, one name, written from two places: the service worker fills it a
 * clip at a time as you review, and the Settings screen can fill it in one go
 * before you get on a plane. Both must agree on the string, so it lives here
 * rather than in either of them.
 *
 * Why bother at all: `/media/<sha1>` is content-addressed and immutable, the
 * clips average 15 KB, and the same ones repeat for months. Cached, a year of
 * reviews costs one download per card. Uncached, it costs one per review — on
 * whatever connection you happen to be on.
 */

export const AUDIO_CACHE = 'onki-audio-v1';

/**
 * Which clip paths are already on the device. Empty if storage is unavailable,
 * which is the honest answer: private mode and a disabled cache both mean
 * nothing is held, and the app should offer to fetch rather than claim to have.
 */
export async function cachedPaths(): Promise<Set<string>> {
  try {
    const cache = await caches.open(AUDIO_CACHE);
    const keys = await cache.keys();
    return new Set(keys.map((request) => new URL(request.url).pathname));
  } catch {
    return new Set();
  }
}

/**
 * Downloads everything not already held, a few at a time.
 *
 * Sequential would take minutes over a slow link and all-at-once would open
 * hundreds of sockets; six in flight is the shape that finishes quickly without
 * making the phone unusable. A clip that fails is skipped rather than aborting
 * the run — the service worker will pick it up the next time that card comes
 * round.
 */
export async function saveAll(
  urls: string[],
  onProgress: (done: number, total: number) => void,
): Promise<{ saved: number; failed: number }> {
  const cache = await caches.open(AUDIO_CACHE);
  const have = await cachedPaths();
  const missing = urls.filter((url) => !have.has(url));

  let done = 0;
  let failed = 0;
  const CONCURRENCY = 6;
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= missing.length) return;
      const url = missing[index]!;
      try {
        const response = await fetch(url);
        if (response.ok && response.status === 200) await cache.put(url, response);
        else failed += 1;
      } catch {
        failed += 1;
      }
      done += 1;
      onProgress(done, missing.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, worker));
  return { saved: done - failed, failed };
}

export async function forgetAll(): Promise<void> {
  try {
    await caches.delete(AUDIO_CACHE);
  } catch {
    /* nothing cached, or storage is disabled */
  }
}
