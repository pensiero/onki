import { useCallback, useEffect, useState } from 'react';
import { api, type MediaManifest } from '../api';
import { cachedPaths, saveAll, forgetAll } from '../audio-cache';

/**
 * How much of the collection's audio this device holds, and the two things to do
 * about it. Asked again whenever `version` changes, because an import brings
 * clips the last answer did not know of.
 */
export function useOfflineAudio(version = 0) {
  const [manifest, setManifest] = useState<MediaManifest | null>(null);
  const [held, setHeld] = useState<Set<string>>(() => new Set());
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  // The manifest is a list of hashes and sizes, a couple of kilobytes, and the
  // only way to know what "all of it" means.
  useEffect(() => {
    void api.mediaManifest()
      .then(async (next) => { setHeld(await cachedPaths()); setManifest(next); })
      .catch(() => {});
  }, [version]);

  const missing = manifest ? manifest.clips.filter((clip) => !held.has(clip.url)) : [];

  const save = useCallback(async () => {
    if (!manifest) return;
    setError(null);
    setProgress({ done: 0, total: 0 });
    try {
      const { failed } = await saveAll(manifest.clips.map((c) => c.url), (done, total) => setProgress({ done, total }));
      if (failed > 0) setError(failed + ' clips could not be saved. Each is saved when its card comes up.');
      setHeld(await cachedPaths());
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The audio could not be saved.');
    } finally {
      setProgress(null);
    }
  }, [manifest]);

  const remove = useCallback(async () => {
    await forgetAll();
    setHeld(new Set());
  }, []);

  return {
    known: manifest !== null,
    total: manifest?.clips.length ?? 0,
    missing: missing.length,
    // What is still to come, not the size of the whole set.
    size: megabytes(missing.reduce((sum, clip) => sum + clip.bytes, 0)),
    progress, error, save, remove,
  };
}

/** Sizes are quoted in the unit a data plan is sold in. */
function megabytes(bytes: number): string {
  return (bytes / 1048576).toFixed(bytes < 10 * 1048576 ? 1 : 0) + ' MB';
}
