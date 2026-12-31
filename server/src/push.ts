import webpush from 'web-push';
import { getDb } from './db.js';
import { dueCount, newRemainingToday } from './scheduler.js';

/**
 * One notification a day: "34 reviews waiting".
 *
 * This is the mechanism the brief named as the thing that actually works, so it
 * is not a nice-to-have. Three iOS constraints worth knowing, each of which is
 * usually discovered the hard way:
 *
 *   1. Push only reaches a PWA that has been installed to the Home Screen. A
 *      Safari tab will never receive it.
 *   2. The permission prompt must be triggered by a real user gesture.
 *   3. Subscriptions expire silently. A 410 or 404 means the endpoint is dead;
 *      mark it and let the client re-subscribe on next open.
 */

let configured = false;

export function pushConfigured(): boolean {
  if (configured) return true;
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  const subject = process.env.VAPID_SUBJECT ?? 'mailto:onki@localhost';
  if (!publicKey || !privateKey) return false;
  webpush.setVapidDetails(subject, publicKey, privateKey);
  configured = true;
  return true;
}

export function publicKey(): string | null {
  return process.env.VAPID_PUBLIC_KEY ?? null;
}

export function saveSubscription(endpoint: string, p256dh: string, auth: string): void {
  getDb()
    .prepare(
      `insert into push_subscriptions(endpoint, p256dh, auth, created_at) values(?,?,?,?)
       on conflict(endpoint) do update set p256dh = excluded.p256dh, auth = excluded.auth, failed_at = null`,
    )
    .run(endpoint, p256dh, auth, Date.now());
}

export function removeSubscription(endpoint: string): void {
  getDb().prepare('delete from push_subscriptions where endpoint = ?').run(endpoint);
}

/**
 * The sentence, in one place.
 *
 * Composed here and read from two: the daily call that sends the push, and
 * /api/waiting, which the service worker asks for the live counts before it
 * draws anything. Both must say the same thing about the same numbers — the
 * worker had its own copy of this for one revision, which is a wording that
 * drifts the first time either side is edited alone.
 */
export function reminderTitle(due: number, fresh: number): string {
  if (due === 0 && fresh === 0) return 'All caught up';
  if (due > 0 && fresh > 0) {
    return due + (due === 1 ? ' review' : ' reviews') + ' and ' + fresh + ' new waiting';
  }
  if (due > 0) return due + (due === 1 ? ' review waiting' : ' reviews waiting');
  return fresh + (fresh === 1 ? ' new card waiting' : ' new cards waiting');
}

export async function sendDailyReminder(): Promise<{ sent: number; pruned: number; due: number; fresh: number }> {
  // Count what the home screen counts. Counting only overdue reviews means no
  // nudge at all on a day whose work is entirely new cards — which is most of
  // the first three weeks, exactly the habit-forming window.
  const due = dueCount();
  const fresh = newRemainingToday();
  const total = due + fresh;
  if (total === 0 || !pushConfigured()) return { sent: 0, pruned: 0, due, fresh };

  const db = getDb();
  const subs = db
    .prepare('select id, endpoint, p256dh, auth from push_subscriptions where failed_at is null')
    .all() as { id: number; endpoint: string; p256dh: string; auth: string }[];

  const payload = JSON.stringify({ title: reminderTitle(due, fresh), body: 'Tap to start a session.', url: '/' });

  /*
   * Four hours, not twelve.
   *
   * A push is queued, not delivered. iOS holds one for a sleeping or offline
   * phone until the TTL runs out, so a notification composed at 07:00 could
   * surface at teatime announcing fifteen waiting when the answer had been zero
   * since breakfast — which is exactly what it did. Two defences, because
   * neither is enough alone: a stale nudge now expires rather than arriving
   * (there is no value in a *yesterday* reminder for a once-a-day habit), and
   * the service worker re-asks the server for the real counts before it draws
   * anything. This one keeps the wrong number from ever reaching the phone; the
   * other keeps it from being shown if it does.
   */
  const TTL = 4 * 3600;

  let sent = 0;
  let pruned = 0;
  for (const sub of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
        payload,
        { TTL },
      );
      sent += 1;
    } catch (err) {
      const status = (err as { statusCode?: number }).statusCode;
      if (status === 404 || status === 410) {
        db.prepare('update push_subscriptions set failed_at = ? where id = ?').run(Date.now(), sub.id);
        pruned += 1;
      }
    }
  }
  return { sent, pruned, due, fresh };
}
