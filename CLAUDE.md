# CLAUDE.md

Orientation for agents working in this repository. Read this first; it exists
because the expensive facts here are the ones you cannot get from the code.

## What onki is

A review-only spaced-repetition PWA for **one user**. Decks are authored in Anki
desktop and exported as `.apkg`; onki imports the content, **discards the
scheduling**, and runs its own FSRS schedule with a WaniKani-style stage system
on top. Other people run their own copies; each holds one collection.

Success is not scheduling accuracy. It is whether the app gets opened daily.
Decisions throughout the codebase are subordinate to that, and several of them
look wrong until you know it.

## Documents

| File | What it is | When to read it |
|---|---|---|
| `README.md` | For anybody who gets a copy: run it, set a password, environment | Setting up |
| `CLAUDE.md` | This file: architecture, invariants, traps | Always |
| `DEPLOY.md` | How to build and check a release, and what onki needs from any host. Where a copy runs is its host's record, not here | Before any change that must reach the phone |
| `DECISIONS.md` | The decision record — *why*, including four places the first design was wrong | Before changing scheduling, staging, or data model |
| `TRACKER.json` | The owner's list of work, on their computer only: ignored by Git, never published | Starting or finishing any piece of work, if it is there |

## Layout

```
shared/types.ts      types + stage bands shared by both sides
shared/session.ts    how a sitting is put together, on the server or the phone
server/              Fastify: API, SPA host, media, importer, scheduler
  src/apkg/          .apkg reader (zstd + SQLite + protobuf)
  src/scheduler.ts   ts-fsrs, session queue, grading, leeches
  src/day.ts         "what counts as today" — the frozen day anchor
  src/config.ts      scheduler constants that are deliberately NOT settings
web/                 React 19 + Vite PWA
  src/components/    shared pieces; `controls.tsx` is only for Settings, which
                     loads apart from the rest because of its weight
  src/cache.ts       last-known payloads in localStorage, so screens paint at once
  src/audio-cache.ts the offline clip store, shared by the app and the worker
  src/outbox.ts      answers the server has not heard yet, sent in order
  src/offline.ts     the next three days of cards, for a sitting with no signal
scripts/scan.sh      the vulnerability scan an image passes before it is pushed
apkg/                real deck exports for import testing, on the owner's computer
                     only. Bought: ignored by Git, never shared
```

One process serves everything: JSON API, the SPA bundle, and the audio files,
on port 8080. State is SQLite on a volume — **a file, not a service.** There is no
database workload and no sync protocol. The phone is a client, with two
device-side caches that are conveniences rather than state: last-known JSON
payloads in `localStorage` (the offline pack among them), and the audio clips in
a Cache Storage bucket the service worker and the app both write to. The one
piece of state on the phone is the **outbox**: answers given without a
connection, until they are sent.

## Architecture in one paragraph

`phone → HTTPS proxy → one container`, with `/data` holding `onki.db`,
content-addressed `media/<sha1>.<ext>`, and `snapshot/` for backups. Auth is one scrypt-hashed password and an HMAC-signed
cookie; without a password there is no sign-in and only the local computer is
answered. `/internal/*` routes are guarded by a shared token and return **404, not
401**, without it — they should not advertise themselves.

## Invariants — breaking these is silent, not loud

1. **Scheduling is never imported.** The importer reads notes, fields,
   templates, note types, media, and only `nid`/`did`/`ord` from `cards`.
   `revlog` is never opened. Anki owns content; onki owns schedule.

2. **Audio playback is gesture-bound, and a gesture is not enough.** `play()`
   must be the *first* statement in the reveal handler with **no `await` before
   it**, or it fails silently on iPhone while working perfectly on desktop. The
   audio source is attached when the card appears, not when it is revealed. And
   iOS suspends the element while the app is backgrounded: it comes back with
   its `src` intact and unplayable, so `Review` reloads it on `visibilitychange`
   back to visible. Without that, the first card of a resumed session is mute
   and every card after it is fine — each of those gets its own `load()` when it
   appears. Both halves fail by rejecting a promise nobody sees.

3. **`learning_steps` must round-trip, and must be clamped on read.** ts-fsrs
   uses it to know which learning step a card is on. Pinning it to `0` traps
   every card in a ten-minute loop forever — nothing graduates, nothing accrues
   stability. It is persisted on `cards` for exactly this reason. The *number*
   of steps is a deploy-time decision (`CONFIG.learningSteps`, one step today)
   and rows written under a longer ladder outlive it, so `toFsrsCard` folds a
   stored index back onto the last real step: ts-fsrs reads an index past the
   end of the ladder as "no steps apply", which would graduate a card the user
   had just **failed**.

4. **The day anchor is frozen, not live.** `day.ts` derives "today" from an
   offset adopted once at first import, not from the device clock. Following the
   device gives a 30-hour day flying west and a skipped rollover flying east,
   corrupting new-card accounting quietly enough to go unnoticed for weeks.
   Every stored timestamp is absolute UTC ms; day keys are always *derived*.

5. **The new-card ceiling is spent, not tested.** `newBudget()` walks decks in
   priority order and decrements a global remainder as it goes. Asking each deck
   independently whether the ceiling has room lets two decks both claim the same
   fifteen cards — which is exactly how a 15/day cap once reported 30 waiting.

6. **Stage bands are in FSRS *stability*, not interval.** Interval is
   f(stability, retention), so banding on it would reshuffle every card's tier
   whenever retention is tuned.

7. **Grade wire values outlive their labels.** `'forgot' | 'got_it' | 'easy'`
   are written into every row of `reviews`. The button says "Remembered"; the
   database says `got_it`. Do not rename the wire values.

8. **Schema changes must be additive; there is no down-migration.** `migrate()`
   in `server/src/db.ts` creates tables with `create table if not exists`, which
   is a **no-op on an existing database** — a column added to one of those
   `create` statements will never appear in production. New columns follow the
   pattern already in that file: read `pragma table_info(...)`, `alter table …
   add column` whatever is missing, keep it nullable, and let the read path fall
   back when it is null. And because a rollback runs an older image against the
   newer file, every change must stay backwards-compatible. See `DEPLOY.md`.

9. **The app is refreshed on resume, but never during a session.** A phone
   never reloads this: installed to the home screen it stays alive for days, so
   `App` re-fetches home on `visibilitychange` and on `online`. The listener is
   deliberately not registered while `mode.kind === 'review'` — there is nothing
   on the review screen a refresh would improve. A session only sends the outbox
   on those events, which touches nothing on screen.

10. **`reviews` is append-only and never pruned.** It is the heatmap, the
    accuracy number, and the training input if FSRS parameters are ever
    optimised. `counted = 0` rows are practice and intra-session repeats: shown,
    but not scheduling signal.

11. **A grade records everything undo will need, at the moment it happens.**
    `reviews` carries the card's whole pre-grade memory state —
    `stability_before`, `difficulty_before`, `due_before`,
    `learning_steps_before`, `lapses_before`, `burned_at_before`. Undo cannot
    put back what was never written down, and inferring it got a different field
    wrong each time (`burned_at` was the last to be found);
    worst of all, a cleared stability beside a live difficulty is a memory state
    **FSRS rejects outright**, which is a permanent 500 on that card. Stability
    and difficulty are a pair: clear both or neither. If you add a field that
    grading mutates, record its prior value in the same row.

12. **A grade is applied once per showing, however often it is sent.** The
    client mints an `attempt_id` when a card appears and resends it on a retry;
    a unique index on `reviews.attempt_id` and `replayAttempt` answer the retry
    from the row the first request wrote. Without it, a response lost to a
    locked phone turns "tap again" into a second review of the same answer —
    which is what happened, and is how it was found. Never mint the attempt at
    tap time: a retry would then be a new attempt and the guard would do nothing.
    Undo names the attempt it takes back, for the same reason.

13. **Burned is retirement, and every "what is owed" query says so.**
    `IN_ROTATION_SQL` (`suspended_at is null and burned_at is null`) is shared
    by the session, the home count, Settings' per-deck counts, the next-session
    search and the forecast; a new query that decides what is owed must use it
    too, or that query keeps a card the rest have retired. It is deliberately
    not folded into `AVAILABLE_SQL`, which `nextDueAt` negates. Burned cards are
    reachable only through burned practice (`/api/practice?pool=burned`), which
    writes nothing to FSRS, and come back only through `resurrect`, which
    records a counted Forgot. Never clear `burned_at` on its own to resurrect a
    card: its stability is still in the band, and the next Remembered burns it
    again. DECISIONS §21.

14. **Auth guards use the matched route, not the encoded request URL.** Fastify
    decodes path segments before routing, so checking the raw `/api/`, `/media/`
    or `/internal/` prefix lets encoded spellings reach protected handlers.
    Only the static wildcard uses the raw path, to preserve API/media misses.

15. **The wait on a grade button is the wait the tap applies.** Both come from
    `scheduler.repeat`, and they agree only because fuzz is seeded by card id
    and review count rather than by the clock (`GenSeedStrategyWithCardId`,
    which reads `card_id` off `toFsrsCard`). Drop the seed strategy and every
    fuzzed interval quietly disagrees with its button by a day or two. DECISIONS §24.

16. **The outbox is ordered, dated, and not a cache.** While anything waits, every
    later grade and undo goes behind it; sending one directly would apply a
    card's answers out of order. Each is scheduled from when it was tapped
    (`ageMs`), never from when it arrived, and the server's `applyGrade` must
    take every time it uses from that one instant. Its `localStorage` key sits
    outside the `onki.` root on purpose: `clearCache` runs on every 401, and
    sweeping it there would silently lose a sitting. Home flushes it before
    asking for counts or cards, or the server offers what you have just
    answered. DECISIONS §25.

17. **No password means this computer only, and all three checks are needed.**
    The server binds 127.0.0.1, `fromThisComputer` refuses other hosts, other
    origins and forwarded requests, and production does not start. Listening on
    another address without a password, or dropping one check, opens every
    friend's collection with nothing on screen to show it. DECISIONS §27.

18. **This repository is public, and so is everything it ever held.** A later
    commit does not take anything back. No deck, database, work list, personal
    detail or word about the server a copy runs on goes in a file or a commit
    message; a new private file goes in `.gitignore` first. On the owner's
    computer a hook checks this at every commit: fix what it finds, never skip
    it. DECISIONS §27.

## Build notes that look like bugs

- `server/tsconfig.json` sets `rootDir: ".."` so `shared/` compiles too. Output
  therefore nests as `server/dist/server/src/index.js` — which is why the
  Dockerfile's `CMD` looks the way it does.
- The root `package.json` **must** keep `"type": "module"`. Without it,
  `shared/types.ts` compiles to CommonJS while everything else is ESM, and the
  container crashes on boot. `tsx` is lenient and hides this; only the compiled
  artifact shows it. **Run the artifact, not the source.**
- There is no root `tsconfig.json`. The Dockerfile's `COPY tsconfig*.json ./`
  matches nothing and BuildKit tolerates it. Not a bug; do not go looking.
- `glob` is overridden in the root `package.json`, so `npm ls` reports it as
  invalid. It is there for a security fix `workbox-build` has not taken. npm only
  applies an override to a fresh lockfile. DECISIONS §23.
- There are **no tests.** Verification is running the real thing: `npm run
  build`, then the artifact, then the copy that is live.

## Working here

- `npm run build` before anything ships. See `README.md` for the full local
  loop and `DEPLOY.md` for the deploy.
- Comments explain **why**, not what, in full sentences, above the thing they
  justify. The existing block comments are the house style — match their density
  and tone rather than stripping them.
- British spelling in prose (`behaviour`, `optimised`, `minimises`).
- The user is an engineer of ~20 years. Skip tutorials, argue when a decision is
  wrong, and say so before it costs three weeks rather than after.

## Out of scope, permanently

Card editing, a browser/search, custom templates and CSS, filtered decks, custom
study, image occlusion, tags and flags, accounts, cloud sync, AnkiWeb sync. Each
is a doorway through which this becomes a worse second copy of Anki.

Also deliberately absent: **levels** (imported decks have no curriculum, so any
level is arbitrary), **streaks** (they reward pressing "Got it" on a card you
failed; the heatmap records the same thing without punishing a missed day), and
**typed answers** (tap-to-reveal and self-grade is the whole interaction).

Deferred: listening cards (`cards.kind`
exists for them), recognition cards, and FSRS parameter optimisation once
there are ≥6 months of onki's own history.
