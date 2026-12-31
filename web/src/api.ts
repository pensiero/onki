import type {
  HomeState, QueueCard, GradeResult, ProgressState, OfflinePack, NewCardOrder, StageName,
} from '../../shared/types';
import type { Answer } from './outbox';

export class ApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

/**
 * How long a request may hang before it is called a failure.
 *
 * The server answers in single-digit milliseconds, so nothing legitimate comes
 * near this. What does is a phone that loses signal mid-flight: `fetch` does not
 * reject then, it simply never settles — and a grade that never settles leaves
 * the review screen with its buttons disabled, no message, and no way out but
 * force-quitting the app. A deadline turns that silence into an error the
 * screen can say something about.
 */
const TIMEOUT_MS = 10_000;

/**
 * A grade gives up sooner, because it has somewhere else to go: unanswered, it
 * is kept on the phone and sent again (see outbox.ts). On a wifi that leads
 * nowhere this is how long the first card takes to find that out.
 */
const GRADE_TIMEOUT_MS = 4_000;

/**
 * Whether the last request actually reached the server.
 *
 * `navigator.onLine` answers a weaker question — it is true on a phone attached
 * to a hotel wifi with no route out, which is exactly where this app gets used.
 * So reachability is what really happened to real requests, and screens hear
 * about it through a plain window event: a subscription mechanism for one
 * boolean read by one component would be machinery.
 */
export const REACHABILITY_EVENT = 'onki:reachable';

let reachable = true;

export function isReachable(): boolean {
  return reachable;
}

/** The best guess available without asking: worth a request, or straight to what the phone holds. */
export function isOnline(): boolean {
  return navigator.onLine && reachable;
}

function setReachable(next: boolean): void {
  if (next === reachable) return;
  reachable = next;
  window.dispatchEvent(new Event(REACHABILITY_EVENT));
}

/**
 * An identifier nothing else will mint.
 *
 * `crypto.randomUUID` exists only in a secure context, and a phone pointed at a
 * laptop's LAN address over plain http is not one. Uniqueness is all the server
 * asks of these, so the fallback need not be a UUID, only unlikely to repeat.
 */
export function newId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
}

async function request<T>(path: string, init?: RequestInit, timeout = TIMEOUT_MS): Promise<T> {
  let response: Response;
  try {
    // Only declare a JSON content-type when there is actually a body: Fastify
    // rejects an empty body sent with application/json, which is what bodyless
    // POSTs like /api/undo are.
    response = await fetch(path, {
      ...init,
      signal: AbortSignal.timeout(timeout),
      headers: { ...(init?.body ? { 'content-type': 'application/json' } : {}), ...(init?.headers ?? {}) },
    });
  } catch {
    // Offline, timed out, DNS, dead route: from here they are one thing —
    // the server was not reached — and status 0 says so without pretending to
    // know which.
    setReachable(false);
    throw new ApiError('Couldn’t reach the server.', 0);
  }
  setReachable(true);
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText }));
    throw new ApiError(body.error ?? 'Something went wrong', response.status);
  }
  return response.json() as Promise<T>;
}

export const api = {
  login: (password: string) => request<{ ok: true }>('/api/login', { method: 'POST', body: JSON.stringify({ password }) }),
  logout: () => request<{ ok: true }>('/api/logout', { method: 'POST' }),

  home: () => request<HomeState>('/api/home'),
  session: (limit?: number) => request<{ cards: QueueCard[]; sessionSize: number }>('/api/session' + (limit ? '?limit=' + limit : '')),
  practice: (pool: 'introduced' | 'burned' = 'introduced') =>
    request<{ cards: QueueCard[]; sessionSize: number }>('/api/practice' + (pool === 'burned' ? '?pool=burned' : '')),
  /** `ageMs` is how long ago the answer was given: zero from the review screen, more from the outbox. */
  grade: ({ cardId, grade, durationMs, practice, attemptId, sessionId }: Answer, ageMs: number) =>
    request<GradeResult>('/api/review', {
      method: 'POST',
      body: JSON.stringify({ cardId, grade, durationMs, practice, attemptId, sessionId, ageMs }),
    }, GRADE_TIMEOUT_MS),
  undo: (attemptId: string) =>
    request<{ undone: { cardId: number } | null; stands: boolean }>(
      '/api/undo', { method: 'POST', body: JSON.stringify({ attemptId }) }, GRADE_TIMEOUT_MS,
    ),
  offline: () => request<OfflinePack>('/api/offline'),

  progress: () => request<ProgressState>('/api/progress'),

  settings: () => request<SettingsPayload>('/api/settings'),
  saveSettings: (patch: Partial<{ globalNewPerDay: number; sessionSize: number; newCardOrder: NewCardOrder; rolloverHour: number; anchorOffsetMinutes: number }>) =>
    request<{ ok: true }>('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  saveDeck: (id: number, patch: { newPerDay?: number; paused?: boolean }) =>
    request<{ ok: true }>('/api/decks/' + id, { method: 'PATCH', body: JSON.stringify(patch) }),
  resurrect: (cardId: number) =>
    request<{ resurrected: boolean; stage: StageName | null }>('/api/resurrect', { method: 'POST', body: JSON.stringify({ cardId }) }),
  unsuspend: (cardId: number) => request<{ ok: true }>('/api/unsuspend', { method: 'POST', body: JSON.stringify({ cardId }) }),

  mediaManifest: () => request<MediaManifest>('/api/media/manifest'),

  pushKey: () => request<{ publicKey: string | null }>('/api/push/key'),
  subscribe: (sub: PushSubscriptionJSON) =>
    request<{ ok: true }>('/api/push/subscribe', { method: 'POST', body: JSON.stringify(sub) }),
  unsubscribe: (endpoint: string) =>
    request<{ ok: true }>('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint }) }),

  async importApkg(file: File): Promise<{ reports: ImportReport[] }> {
    const form = new FormData();
    form.append('file', file);
    // The first import settles when a day starts, by the clock of whoever makes it.
    const response = await fetch('/api/import?offsetMinutes=' + -new Date().getTimezoneOffset(), { method: 'POST', body: form });
    if (!response.ok) {
      const body = await response.json().catch(() => ({ error: response.statusText }));
      throw new ApiError(body.error ?? 'Import failed', response.status);
    }
    return response.json();
  },
};

export interface SettingsPayload {
  globalNewPerDay: number;
  sessionSize: number;
  sessionSizeRange: { min: number; max: number };
  newCardOrder: NewCardOrder;
  rolloverHour: number;
  anchorOffsetMinutes: number;
  decks: {
    id: number; name: string; newPerDay: number; paused: boolean; totalCards: number;
    dueCount: number; newAvailable: number;
  }[];
  scheduler: { desiredRetention: number; leechThreshold: number };
  /** Whether onki asks for a password, and can send the reminder. Absent from settings cached before them. */
  password?: boolean;
  reminders?: boolean;
}

export interface MediaManifest {
  clips: { url: string; bytes: number }[];
  totalBytes: number;
}

export interface ImportReport {
  deckName: string;
  notesCreated: number;
  notesUpdated: number;
  notesUnchanged: number;
  notesHidden: number;
  mediaWritten: number;
  mediaBytes: number;
  warnings: string[];
}
