/**
 * "What counts as today".
 *
 * Anki stores the day boundary as an offset frozen at collection creation, not
 * as a live timezone, and onki keeps that behaviour: the boundary does NOT
 * follow the device. Following the device means flying west gives a 30-hour day
 * and flying east skips a rollover, which corrupts new-card accounting quietly
 * enough that you would not notice for weeks. The cost of a frozen anchor is
 * that a 3am session in Tokyo counts as the previous day. That is the better
 * trade.
 *
 * Every timestamp in the database is absolute UTC milliseconds. A day key is
 * always DERIVED, never stored as the only representation of when something
 * happened.
 */

export interface DayConfig {
  rolloverHour: number;
  anchorOffsetMinutes: number;
}

const DAY_MS = 86_400_000;

/** Milliseconds since the epoch, shifted into the anchor's local frame. */
function shifted(ms: number, cfg: DayConfig): number {
  return ms + cfg.anchorOffsetMinutes * 60_000 - cfg.rolloverHour * 3_600_000;
}

/** The onki day index — integer days since the epoch in the anchored frame. */
export function dayIndex(ms: number, cfg: DayConfig): number {
  return Math.floor(shifted(ms, cfg) / DAY_MS);
}

/** `YYYY-MM-DD` for the onki day containing `ms`. */
export function dayKey(ms: number, cfg: DayConfig): string {
  return keyFromIndex(dayIndex(ms, cfg));
}

export function keyFromIndex(index: number): string {
  return new Date(index * DAY_MS).toISOString().slice(0, 10);
}

export function indexFromKey(key: string): number {
  return Math.floor(Date.parse(`${key}T00:00:00Z`) / DAY_MS);
}

/** Absolute UTC ms at which the given onki day begins. */
export function dayStartMs(index: number, cfg: DayConfig): number {
  return index * DAY_MS - cfg.anchorOffsetMinutes * 60_000 + cfg.rolloverHour * 3_600_000;
}

/** Absolute UTC ms of the next rollover after `ms`. */
export function nextRolloverMs(ms: number, cfg: DayConfig): number {
  return dayStartMs(dayIndex(ms, cfg) + 1, cfg);
}

export function addDays(key: string, n: number): string {
  return keyFromIndex(indexFromKey(key) + n);
}
