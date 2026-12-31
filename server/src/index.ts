import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { existsSync, createReadStream } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDb, getSetting, setSetting, getDayConfig, getGlobalNewPerDay, getSessionSize, getNewCardOrder } from './db.js';
import { PORT, MEDIA_DIR, SNAPSHOT_DIR, DB_PATH, IS_PROD, CONFIG } from './config.js';
import { hasValidSession, issueSession, clearSession, verifyPassword, loginAllowed, passwordHash, sessionSecret, fromThisComputer } from './auth.js';
import { buildSession, buildOfflinePack, applyGrade, undoLast, attemptStands, NoSuchCard, stageCounts, notStartedCount, dueCount, nextSession, newBudget, snapshotStages, newRemainingToday, AVAILABLE_SQL, IN_ROTATION_SQL, availableAt, resurrect } from './scheduler.js';
import { progressState } from './stats.js';
import { importApkg, ApkgError } from './importer.js';
import { publicKey, saveSubscription, removeSubscription, sendDailyReminder, reminderTitle } from './push.js';
import { dayKey } from './day.js';
import { stageForStability, levelForStability, type HomeState, type Grade, type NewCardOrder } from '../../shared/types.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Resolved rather than hardcoded: under tsx the entry is server/src, after tsc
 * it is server/dist/server/src, and in the container it is /app/web/dist.
 */
const WEB_ROOT =
  [
    process.env.ONKI_WEB_ROOT,
    join(HERE, '../../web/dist'),
    join(HERE, '../../../web/dist'),
    join(HERE, '../../../../web/dist'),
  ].find((candidate): candidate is string => Boolean(candidate) && existsSync(join(candidate!, 'index.html'))) ?? '';

const PASSWORD_HASH = passwordHash();
const SESSION_SECRET = sessionSecret();
const INTERNAL_TOKEN = process.env.ONKI_INTERNAL_TOKEN ?? '';

const app = Fastify({ logger: { level: IS_PROD ? 'info' : 'warn' }, bodyLimit: 256 * 1024 * 1024 });

await app.register(cookie);
await app.register(multipart, { limits: { fileSize: 512 * 1024 * 1024 } });

// ------------------------------------------------------------------- guards

const PUBLIC_PATHS = new Set(['/api/login', '/api/health', '/api/push/key']);

app.addHook('onRequest', async (request, reply) => {
  // The router decodes path segments before matching. Guard the matched route
  // so an encoded prefix cannot bypass auth; keep the raw path for SPA misses.
  const route = request.routeOptions.url;
  const url = route && route !== '/*' ? route : request.url.split('?')[0]!;
  if (url.startsWith('/internal/')) {
    if (!INTERNAL_TOKEN || request.headers['x-onki-token'] !== INTERNAL_TOKEN) {
      return reply.code(404).send({ error: 'Not found' });
    }
    return;
  }
  if (!url.startsWith('/api/') && !url.startsWith('/media/')) return; // static assets
  if (PUBLIC_PATHS.has(url)) return;
  if (!PASSWORD_HASH) {
    if (fromThisComputer(request)) return;
    return reply.code(403).send({ error: 'This onki has no password, so it opens only on the computer it runs on.' });
  }
  if (!hasValidSession(request, SESSION_SECRET)) {
    return reply.code(401).send({ error: 'Not signed in' });
  }
});

// A shared deck is a stranger's file: nothing in it is ever guessed to be a page.
app.addHook('onSend', async (_request, reply) => {
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('X-Frame-Options', 'DENY');
});

// --------------------------------------------------------------------- auth

app.get('/api/health', async () => ({ ok: true }));

app.post<{ Body: { password?: string } }>('/api/login', async (request, reply) => {
  if (!loginAllowed(request.ip)) {
    return reply.code(429).send({ error: 'Too many attempts. Wait fifteen minutes.' });
  }
  const password = request.body?.password ?? '';
  if (!PASSWORD_HASH || !verifyPassword(password, PASSWORD_HASH)) {
    return reply.code(401).send({ error: 'That password is not right.' });
  }
  issueSession(reply, SESSION_SECRET, IS_PROD);
  return { ok: true };
});

app.post('/api/logout', async (_request, reply) => {
  clearSession(reply);
  return { ok: true };
});

// --------------------------------------------------------------------- home

/**
 * The home screen is four numbers and a sentence, and it is now built as such.
 *
 * It used to assemble a per-deck breakdown and then reduce it back down to the
 * two totals it actually showed, because the deck list lived on this screen.
 * That list is in Settings now, served by /api/settings with its own live
 * counts, so the breakdown here was a payload nobody read and a second place
 * for the new-card budget to be summed.
 */
function homeState(): HomeState {
  const total = getDb()
    .prepare('select count(*) as n from cards c join notes n on n.id = c.note_id where n.hidden_at is null')
    .get() as { n: number };

  const upcoming = nextSession();
  return {
    stages: stageCounts(),
    notStarted: notStartedCount(),
    dueNow: dueCount(),
    newRemaining: newRemainingToday(),
    newPerDay: getGlobalNewPerDay(),
    sessionSize: getSessionSize(),
    nextSession: upcoming
      ? { at: new Date(upcoming.at).toISOString(), reviews: upcoming.reviews, newCards: upcoming.newCards }
      : null,
    totalCards: total.n,
  };
}

app.get('/api/home', async () => {
  snapshotStages();
  return homeState();
});

// ------------------------------------------------------------------ reviews

app.get<{ Querystring: { limit?: string } }>('/api/session', async (request) => {
  const sessionSize = getSessionSize();
  const limit = Math.min(100, Math.max(1, Number(request.query.limit) || sessionSize));
  return { cards: buildSession(limit), sessionSize };
});

app.post<{
  Body: {
    cardId: number; grade: Grade; durationMs?: number; practice?: boolean; attemptId?: string; sessionId?: string;
    ageMs?: number;
  };
}>(
  '/api/review',
  async (request, reply) => {
    const { cardId, grade, durationMs = 0, practice = false, attemptId, sessionId, ageMs } = request.body ?? ({} as never);
    if (!cardId || !['forgot', 'got_it', 'easy'].includes(grade)) {
      return reply.code(400).send({ error: 'cardId and a valid grade are required' });
    }
    try {
      return applyGrade(cardId, grade, Math.max(0, Math.min(600_000, durationMs)), practice, {
        attemptId: clientId(attemptId),
        sessionId: clientId(sessionId),
        // How long ago, not when: the phone's clock and this one need not agree,
        // and an age survives the difference where a timestamp would carry it.
        answeredAt: typeof ageMs === 'number' && ageMs > 0 ? Date.now() - ageMs : undefined,
      });
    } catch (err) {
      // Gone, not missing: 404 is also what a proxy says when the app is down,
      // and the phone drops an answer only when this server tells it to.
      if (err instanceof NoSuchCard) return reply.code(410).send({ error: err.message });
      throw err;
    }
  },
);

/** Optional, and absent from older cached clients: anything unusable is simply not recorded. */
function clientId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : null;
}

app.post<{ Body: { attemptId?: string } | null }>('/api/undo', async (request) => {
  const attemptId = clientId(request.body?.attemptId);
  const undone = undoLast(attemptId);
  // An undo sent again finds nothing to take back, and that is success.
  return { undone, stands: attemptId !== null && attemptStands(attemptId) };
});

/** The next few days' cards, for the phone to keep. See `buildOfflinePack`. */
app.get('/api/offline', async () => buildOfflinePack());

/**
 * The two counts, and nothing else.
 *
 * Exists for the service worker, which re-asks this the moment a push arrives
 * rather than trusting the number the notification was built with. A push is
 * queued, not delivered: iOS holds one for hours on a sleeping phone, so a
 * notification composed at 07:00 could surface at lunchtime saying fifteen were
 * waiting when the answer had been zero since breakfast. /api/home would do the
 * job but it writes a stage snapshot on every call, and a notification is not a
 * reason to write to the database.
 */
app.get('/api/waiting', async () => {
  const due = dueCount();
  const fresh = newRemainingToday();
  // The sentence comes with the counts, from the same function the daily call uses,
  // so the worker never has to compose one of its own.
  return { due, new: fresh, total: due + fresh, title: reminderTitle(due, fresh) };
});

/**
 * Practice mode: unlimited, over already-introduced cards, and it writes
 * nothing to FSRS. That is the whole reason it can be unlimited — extra NEW
 * cards create debt that lands on days you have not lived yet, which is what
 * the daily ceiling exists to prevent. Practice has no future cost.
 *
 * Burned cards are a pool of their own, asked for by name. They have left the
 * schedule (see `IN_ROTATION_SQL`), so turning up in a random practice run
 * would read as the retirement not having happened; asked for, they are the one
 * way left to check a word is still there.
 */
app.get<{ Querystring: { limit?: string; pool?: string } }>('/api/practice', async (request) => {
  const sessionSize = getSessionSize();
  const limit = Math.min(100, Math.max(1, Number(request.query.limit) || sessionSize));
  const burned = request.query.pool === 'burned';
  const now = Date.now();
  const rows = (
    burned
      ? getDb()
          .prepare(
            /*
             * Most likely forgotten first. FSRS's forgetting curve depends on
             * elapsed time and stability only through t/S, so ordering by that
             * ratio is ordering by retrievability, lowest first, without
             * evaluating the curve. A card at S=400 untouched for 300 days
             * comes before one at S=900 untouched for 400, which "longest
             * unseen first" would get backwards.
             *
             * t runs from the last time the card was *shown*, practice
             * included, not from its last graded review. Practice writes
             * nothing to the card, so measured from the graded review the same
             * twenty cards would head every run for ever; and having just seen
             * the answer is a real refresh, even if not one FSRS is told about.
             */
            `select c.id, c.note_id, c.state, c.stability, n.prompt, n.answer_parts, n.audio_sha1, d.name as deck_name
             from cards c join notes n on n.id = c.note_id join decks d on d.id = n.deck_id
             where n.hidden_at is null and c.burned_at is not null
             order by (? - coalesce((select max(r.reviewed_at) from reviews r where r.card_id = c.id), c.last_review_at, c.burned_at))
                      / c.stability desc, c.id asc
             limit ?`,
          )
          .all(now, limit)
      : getDb()
          .prepare(
            `select c.id, c.note_id, c.state, c.stability, n.prompt, n.answer_parts, n.audio_sha1, d.name as deck_name
             from cards c join notes n on n.id = c.note_id join decks d on d.id = n.deck_id
             where n.hidden_at is null and c.state != 'new' and c.burned_at is null
             order by random() limit ?`,
          )
          .all(limit)
  ) as {
    id: number; note_id: number; state: string; stability: number | null;
    prompt: string; answer_parts: string; audio_sha1: string | null; deck_name: string;
  }[];
  return {
    cards: rows.map((r) => ({
      cardId: r.id,
      noteId: r.note_id,
      prompt: r.prompt,
      promptScript: 'latin',
      answerParts: JSON.parse(r.answer_parts),
      audioUrl: r.audio_sha1 ? '/media/' + r.audio_sha1 : null,
      state: r.state,
      isNew: false,
      deckName: r.deck_name,
      stage: stageForStability(r.stability),
      level: levelForStability(r.stability),
      // Practice labels every card "Practice" and moves none of them, so there
      // is no pace to report.
      slowed: false,
    })),
    sessionSize,
  };
});

// ----------------------------------------------------------------- progress

app.get('/api/progress', async () => {
  snapshotStages();
  return progressState();
});

// ----------------------------------------------------------------- settings

app.get('/api/settings', async () => {
  const cfg = getDayConfig();
  const db = getDb();
  const decks = db
    .prepare(
      `select d.id, d.name, d.new_per_day, d.paused,
              (select count(*) from notes n join cards c on c.note_id = n.id
                where n.deck_id = d.id and n.hidden_at is null) as total_cards
       from decks d order by d.priority desc, d.id asc`,
    )
    .all() as { id: number; name: string; new_per_day: number; paused: number; total_cards: number }[];

  // The deck list moved off the home screen, so its live numbers have to travel
  // with it: a deck you are switching on or capping is one you want to see the
  // effect of, and "12 cards" alone does not tell you whether it is doing
  // anything today.
  const budget = newBudget(dayKey(Date.now(), cfg));
  const dueByDeck = db.prepare(
    `select count(*) as n from cards c join notes n on n.id = c.note_id
     where n.deck_id = ? and ${IN_ROTATION_SQL} and n.hidden_at is null
       and c.state != 'new' and c.due_at is not null and ${AVAILABLE_SQL}`,
  );

  return {
    globalNewPerDay: getGlobalNewPerDay(),
    sessionSize: getSessionSize(),
    sessionSizeRange: { min: CONFIG.minSessionSize, max: CONFIG.maxSessionSize },
    newCardOrder: getNewCardOrder(),
    rolloverHour: cfg.rolloverHour,
    anchorOffsetMinutes: cfg.anchorOffsetMinutes,
    decks: decks.map((d) => ({
      id: d.id, name: d.name, newPerDay: d.new_per_day, paused: d.paused === 1, totalCards: d.total_cards,
      dueCount: (dueByDeck.get(d.id, ...availableAt(Date.now())) as { n: number }).n,
      newAvailable: budget.get(d.id) ?? 0,
    })),
    // What this server is set up for, so the screen offers nothing that cannot work.
    password: PASSWORD_HASH !== '',
    reminders: publicKey() !== null,
    // Shown read-only, so the numbers behind the schedule are never a mystery.
    scheduler: {
      desiredRetention: CONFIG.desiredRetention,
      leechThreshold: CONFIG.leechThreshold,
    },
  };
});

app.patch<{ Body: { globalNewPerDay?: number; sessionSize?: number; newCardOrder?: NewCardOrder; rolloverHour?: number; anchorOffsetMinutes?: number } }>(
  '/api/settings',
  async (request) => {
    const body = request.body ?? {};
    if (body.newCardOrder === 'first' || body.newCardOrder === 'mixed' || body.newCardOrder === 'last') {
      setSetting('new_card_order', body.newCardOrder);
    }
    if (typeof body.globalNewPerDay === 'number') {
      setSetting('global_new_per_day', String(Math.max(0, Math.min(200, Math.round(body.globalNewPerDay)))));
    }
    if (typeof body.sessionSize === 'number') {
      const size = Math.max(CONFIG.minSessionSize, Math.min(CONFIG.maxSessionSize, Math.round(body.sessionSize)));
      setSetting('session_size', String(size));
    }
    if (typeof body.rolloverHour === 'number') {
      setSetting('rollover_hour', String(Math.max(0, Math.min(23, Math.round(body.rolloverHour)))));
    }
    if (typeof body.anchorOffsetMinutes === 'number') {
      setSetting('anchor_offset_minutes', String(Math.max(-840, Math.min(840, Math.round(body.anchorOffsetMinutes)))));
    }
    return { ok: true };
  },
);

app.patch<{ Params: { id: string }; Body: { newPerDay?: number; paused?: boolean } }>(
  '/api/decks/:id',
  async (request) => {
    const id = Number(request.params.id);
    const body = request.body ?? {};
    if (typeof body.newPerDay === 'number') {
      getDb().prepare('update decks set new_per_day = ? where id = ?').run(Math.max(0, Math.min(200, Math.round(body.newPerDay))), id);
    }
    if (typeof body.paused === 'boolean') {
      getDb().prepare('update decks set paused = ? where id = ?').run(body.paused ? 1 : 0, id);
    }
    return { ok: true };
  },
);

app.post<{ Body: { cardId: number } }>('/api/unsuspend', async (request) => {
  getDb().prepare('update cards set suspended_at = null, lapses = 0 where id = ?').run(request.body.cardId);
  return { ok: true };
});

/** A burned card back in rotation. `resurrected: false` means it already was. */
app.post<{ Body: { cardId: number } }>('/api/resurrect', async (request, reply) => {
  const cardId = Number(request.body?.cardId);
  if (!cardId) return reply.code(400).send({ error: 'cardId is required' });
  const result = resurrect(cardId);
  return { resurrected: result !== null, stage: result?.stageAfter ?? null };
});

// ------------------------------------------------------------------- import

app.post<{ Querystring: { offsetMinutes?: string } }>('/api/import', async (request, reply) => {
  const file = await request.file();
  if (!file) return reply.code(400).send({ error: 'Attach an .apkg file.' });
  const bytes = await file.toBuffer();
  try {
    const offset = Number(request.query.offsetMinutes ?? NaN);
    return { reports: importApkg(new Uint8Array(bytes), Math.abs(offset) <= 840 ? offset : undefined) };
  } catch (err) {
    if (err instanceof ApkgError) return reply.code(422).send({ error: err.message });
    throw err;
  }
});

// --------------------------------------------------------------------- push

app.get('/api/push/key', async () => ({ publicKey: publicKey() }));

app.post<{ Body: { endpoint: string; keys: { p256dh: string; auth: string } } }>('/api/push/subscribe', async (request) => {
  const { endpoint, keys } = request.body;
  saveSubscription(endpoint, keys.p256dh, keys.auth);
  return { ok: true };
});

app.post<{ Body: { endpoint: string } }>('/api/push/unsubscribe', async (request) => {
  removeSubscription(request.body.endpoint);
  return { ok: true };
});

// ----------------------------------------------------------------- internal

/** Called once a day by whatever schedules it. */
app.post('/internal/notify', async () => sendDailyReminder());

/**
 * Produces a consistent snapshot for restic.
 *
 * Whatever makes the backup reads the volume and would otherwise copy a live
 * SQLite file mid-write. VACUUM INTO writes a clean, self-consistent database,
 * and we verify it opens and passes an integrity check before reporting
 * success — because the lesson from the backup-db postmortem is to verify the
 * artifact, not the exit code.
 */
app.post('/internal/snapshot', async (_request, reply) => {
  const { rmSync } = await import('node:fs');
  const target = join(SNAPSHOT_DIR, 'onki-snapshot.db');
  if (existsSync(target)) rmSync(target);
  getDb().prepare('vacuum into ?').run(target);

  const Database = (await import('better-sqlite3')).default;
  const check = new Database(target, { readonly: true });
  try {
    const result = check.pragma('integrity_check', { simple: true });
    const notes = check.prepare('select count(*) as n from notes').get() as { n: number };
    const reviews = check.prepare('select count(*) as n from reviews').get() as { n: number };
    if (result !== 'ok') return reply.code(500).send({ error: 'integrity_check failed: ' + result });
    const { statSync } = await import('node:fs');
    return { ok: true, bytes: statSync(target).size, notes: notes.n, reviews: reviews.n, source: DB_PATH };
  } finally {
    check.close();
  }
});

// -------------------------------------------------------------------- media

/**
 * Every audio clip the collection can ask for, and what it weighs.
 *
 * Exists for one reason: a data plan. The clips are content-addressed and
 * immutable, the whole set is a few megabytes, and a review sitting replays the
 * same handful of files for months — so the client can pull the lot once over
 * wi-fi and never spend a byte on audio again. Hidden notes are excluded; there
 * is no point paying for a clip that will never be shown.
 */
app.get('/api/media/manifest', async () => {
  const rows = getDb()
    .prepare(
      `select m.sha1, m.bytes from media m
       where exists (select 1 from notes n where n.audio_sha1 = m.sha1 and n.hidden_at is null)
       order by m.sha1`,
    )
    .all() as { sha1: string; bytes: number }[];
  return {
    clips: rows.map((r) => ({ url: '/media/' + r.sha1, bytes: r.bytes })),
    totalBytes: rows.reduce((sum, r) => sum + r.bytes, 0),
  };
});

app.get<{ Params: { sha1: string } }>('/media/:sha1', async (request, reply) => {
  const sha1 = request.params.sha1.replace(/[^a-f0-9]/gi, '');
  const row = getDb().prepare('select ext, mime from media where sha1 = ?').get(sha1) as
    | { ext: string; mime: string }
    | undefined;
  if (!row) return reply.code(404).send({ error: 'Not found' });
  const path = join(MEDIA_DIR, sha1 + '.' + row.ext);
  if (!existsSync(path)) return reply.code(404).send({ error: 'Not found' });
  // Content-addressed names make this safe to cache forever.
  reply.header('Cache-Control', 'public, max-age=31536000, immutable');
  reply.type(row.mime);
  return reply.send(createReadStream(path));
});

// ------------------------------------------------------------- static / SPA

if (existsSync(WEB_ROOT)) {
  await app.register(fastifyStatic, { root: WEB_ROOT, index: ['index.html'] });
  app.setNotFoundHandler((request, reply) => {
    // A script from another release is missing, not a page. Answered with the
    // page and a 200, a service worker installing across a deploy would file the
    // HTML under the script's name and open blank the next time it is offline.
    if (['/api/', '/media/', '/assets/'].some((prefix) => request.url.startsWith(prefix))) {
      return reply.code(404).send({ error: 'Not found' });
    }
    return reply.sendFile('index.html');
  });
}

// In a container nothing can tell this computer from the rest of the world.
if (!PASSWORD_HASH && IS_PROD) {
  console.error(
    'onki has no password, and will not run on a server without one.\n' +
      'Set it once, with the same /data volume: node server/dist/server/src/set-password.js\n' +
      'or give its hash in ONKI_PASSWORD_HASH. README.md, "On a server".',
  );
  process.exit(1);
}

try {
  await app.listen({ port: PORT, host: PASSWORD_HASH ? '0.0.0.0' : '127.0.0.1' });
} catch (err) {
  if ((err as { code?: string }).code !== 'EADDRINUSE') throw err;
  console.error('Port ' + PORT + ' is already in use. Is onki already running? If not, set PORT to another number.');
  process.exit(1);
}
if (IS_PROD) app.log.info('onki listening on ' + PORT);
else {
  console.log('\nonki is running: http://localhost:' + PORT);
  console.log(
    PASSWORD_HASH
      ? 'It has a password, so other devices on your network can open it too.\n'
      : 'It has no password, so only this computer can open it. To use it from anywhere else: npm run set-password\n',
  );
}
