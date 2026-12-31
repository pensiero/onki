# onki — decisions

> **This is the decision record: why the app is shaped this way, including the
> four places the first version of the plan was wrong.** It is not the
> operational source of truth and it is not kept in step with production — for
> how the app works today see `CLAUDE.md`, and for how to build and check a
> release see `DEPLOY.md`. `TRACKER.json`, where it is mentioned, is the author's
> own list of work; it is not in this repository, and neither are the decks.
>
> It was `PLAN.md` until 2026-12-16. The section numbers did not change, so a
> `PLAN §n` in an old note is §n here.
>
> `onki` = `anki` with its author's initial. Pleasingly, 暗記 (*anki*, "memorisation")
> swapped to 音記 (*onki*) reads as "sound-record" — which, for a deck where
> every single note carries audio, is a better name than it has any right to be.

This document records what was decided and why, including the four places where
the first version of the plan was **wrong** and the real code corrected it.
Those are marked ⚠︎.

---

## 1. What this is

A review-only spaced-repetition PWA for one user, fed by `.apkg` exports
authored in Anki desktop. Anki remains the source of truth for content. onki
owns scheduling and nothing else.

The success criterion is not scheduling accuracy. It is whether the app pulls
its user back daily. Every decision below is subordinate to that.

---

## 2. Architecture, and the reversal behind it

The brief specified all data local to the device, static hosting, fully offline.
That is abandoned, and the reason is that a server was already there.

Local-only existed to avoid standing up infrastructure. But the author already
ran a small server for other things, with HTTPS and nightly backups. Adding onki
to it is a few lines of configuration, not a project.

Given that, local-only buys nothing and costs the thing flagged as the most
likely regret in the whole brief: one IndexedDB database, in one Safari profile,
on one phone, subject to an eviction policy Apple does not document, with no
backup and no recovery path.

**So: server-authoritative. The phone is a client.**

What this deletes is worth more than what it adds. No sync protocol, no merge,
no conflict resolution, no eviction risk — because there is one copy. The
single hardest component of the original design stops existing. It also answers
"where does import happen": from the **desktop browser**, uploading to a server
that does the zstd, SQLite and protobuf work in Node where it is easy. No mobile
file picker, no parsing a zip on an iPhone.

The cost was that offline review did not work. Accepted at first, and restored
with an outbox in December 2026 (§25).

### Shape

```
phone → HTTPS proxy → onki (1 container)
                       ├── Fastify: API + SPA + media
                       └── /data: onki.db + media/ + snapshot/
```

**One container.** A separate nginx could not reach the media on the volume
without sharing it, and this app has no scaling story worth a second process.

**No database service.** SQLite is a file, not a server. It buys atomic
transactions, which write-a-JSON-file does not, and the entire state at five
decks is a few hundred KB plus ~20 MB of audio.

One caveat: never let a backup copy a live SQLite file. The app exposes `/internal/snapshot`, which runs `VACUUM INTO` and then
verifies the result opens and passes `integrity_check` before answering. Whatever
takes the backup should check the file again (non-empty, over 16 KiB, the
`SQLite format 3` magic). Verify the artifact, not the exit code.

### Auth ⚠︎

One password. **scrypt, not argon2id** — corrected during the build. scrypt is
memory-hard, it is RFC 7914, and it is in Node's core crypto, so the image needs
no native module and no musl/glibc prebuild gamble. For a single password behind
a rate limiter guarding a personal review app, that is the right trade.

`POST /api/login` → httpOnly + Secure + SameSite cookie, one-year expiry, HMAC
signed, fixed-window rate limit of 10 attempts per 15 minutes. Not HTTP
Basic Auth in the proxy: the native credential prompt behaves badly inside an installed PWA
and can interfere with manifest and service-worker fetches.

`/internal/*` requires a shared token and returns **404, not 401**, when it is
missing — those routes should not advertise themselves.

### Stack

React 19 + TypeScript + Vite, `vite-plugin-pwa` (Workbox, `injectManifest` so
the service worker can handle push). Fastify + TypeScript on Node 26.
`better-sqlite3` — which conveniently reads *both* the `.apkg` collection and
onki's own store. `ts-fsrs` 5.4.2. `fzstd` and `fflate` for decompression: pure
JS, no native build. ~90 hand-rolled lines of protobuf wire reader; no
`protobufjs`, no `.proto` files.

Client bundle: **69 kB gzipped JS, 3 kB CSS.**

---

## 3. What is actually in the export

Established by inspection, not assumption:

| | |
|---|---|
| Package format | **v3** — `meta` = protobuf `{version:3}`, zstd throughout |
| Collection | `collection.anki21b`, zstd → SQLite **schema 18** |
| `collection.anki2` | **a decoy** — empty schema-11 stub, 0 notes, 0 cards |
| Contents | 314 notes, 314 cards, 1 deck, 1 notetype, 1614 revlog rows, 0 graves |
| Notetype | one, for sentences — fields `Front`, `Back`, `Kanji` |
| Template | qfmt `{{Front}}` · afmt `{{Front}}<hr id=answer>{{Kanji}}<hr id=answer>{{Back}}` |
| Media | 314 mp3, 3,092,256 bytes, 32 kbps mono 24 kHz, ~2.2 s each |
| Media index | zstd protobuf `MediaEntries`, **not** the legacy JSON map |
| Day anchor | `crt` 2024-04-14 02:00 UTC, `creationOffset` −120 ⇒ **04:00 UTC+2** |

All 314 notes scanned for anything that would force real template work:
**0 HTML tags, 0 images, 0 cloze, 0 furigana, 0 `{{type:}}`, 0 conditionals.**
The only markup in the corpus is 108 × `&#x27;` and one `[sound:]` per note,
always in `Back`.

Four traps, all confirmed by hitting them:

1. **The decoy.** Third-party parsers read `collection.anki2`, find zero notes,
   and report an empty deck *silently*. onki reads `collection.anki21b` only.
2. **`COLLATE unicase`.** Declared on `notetypes.name`, `fields.name`,
   `decks.name`, `templates.name`. ⚠︎ **`better-sqlite3` has no collation API at
   all** — `createCollation` is undefined, so registering it is impossible in
   Node. In practice every query onki issues plans as a scan or a primary-key
   lookup and never needs it, but that depends on the query planner (the same
   queries *do* throw under Python's SQLite). So the reader probes on open and,
   if the probe throws, rewrites the schema on its throwaway copy to drop the
   collation. The original `.apkg` is never touched.
3. **Orphan rows.** `fields` and `templates` contain rows for six stock note
   types (Basic, Cloze, Image Occlusion) whose parents are *not* in `notetypes`.
   Enumerating from `SELECT DISTINCT ntid FROM fields` hallucinates a Cloze note
   type that does not exist. Enumerate from `notetypes` and inner-join.
4. ⚠︎ **A note carries no deck reference.** The deck lives on `cards.did`. The
   original plan said onki "does not open the `cards` table", which was wrong.
   The accurate rule is below.

---

## 4. Scheduling

### The reset

**No scheduling state is ever imported. Not on first import, not ever.**

Implemented as: the importer reads `notes`, `fields`, `templates`, `notetypes`,
`media`, and **only `nid`, `did` and `ord` from `cards`** — never `type`,
`queue`, `due`, `ivl`, `factor`, `reps`, `lapses` — and never opens `revlog`.

Justification: FSRS was never enabled upstream (no `fsrs` key in config, SM-2
`factor` values, no memory state) while the deck preset carries 21 non-default
FSRS parameters someone optimised and the scheduler then ignored — a plausible
source of the erratic intervals. More decisively, the last review was
2026-07-04 against a maximum interval of 73 days. Whatever that history
described has since decayed by an unmeasured amount, so replaying it would
produce confident numbers about knowledge that is probably gone, and week one
would be 232 cards scheduled as "you know this" that mostly fail.

This deleted the most error-prone component in the project, and dissolved the
232-card day-one wall without a backlog-spreading special case. It is also
reversible: the `.apkg` is on disk, so replaying history later is a batch job
against a working app rather than a risk in the import path.

### Configuration

**Decisions, not settings.** They live in `server/src/config.ts`; changing one
is a deploy. They are surfaced read-only in Settings so the numbers behind the
schedule are never a mystery.

| | | |
|---|---|---|
| Algorithm | FSRS-6 via `ts-fsrs` 5.4.2 | stock parameters |
| Desired retention | **0.95** | see below |
| Grades | Forgot → `Again`, Remembered → `Good`, Easy → `Easy` | three buttons, §14 |
| Learning | one `10m` step, for failure only | a correct answer graduates, §16 |
| Relearning | failed card returns at the end of the session | not tomorrow, §16 |
| Leech | 8 lapses → auto-suspend, listed under "Needs work" | |
| Session size | 20 | summary between |
| Parameter optimisation | not built | needs ≥6 months of real history |

**Why 0.95 and not the documented 0.90.** The FSRS project's optimal-retention
analysis puts the time-efficiency optimum around 0.70–0.90 and warns that going
above 0.90 raises workload steeply. That warning is correct and it protects
against a constraint that does not apply here. Simulated with the exact
`ts-fsrs` build that ships:

| Library | R=0.90 | R=0.95 |
|---|---|---|
| 314 cards, day 90 | 5/day | 36/day |
| 314 cards, day 365 | 4/day | 24/day |
| 1500 cards, day 365 | 20/day | 123/day |
| 1500 cards, stages at 2 years | 78% burned, low tiers empty | all five populated |

Doubling 300/day is ruinous; doubling 20/day is the difference between an app
that has something for you and one that does not. Measured capacity is 73/day
sustained, 147 peak, 10.2 s per card — 123/day is about twenty minutes.

Two supports. WaniKani's fixed ladder grows ×2–2.5 per step where FSRS at 0.90
grows ×3, so the system that demonstrably works on this user already runs
tighter than the default. And at 0.90 one card in ten fails versus one in twenty
at 0.95; for an app measured on whether it gets opened, feeling competent is a
feature.

**The honest caveat:** at the full five-deck library this is ~20 minutes a day
rather than ~3. If that proves too much, the lever is retention (one line), not
the new-card cap — steady-state load is a function of library size and
retention, not of how fast cards were introduced.

**And the finding that matters more than the knob:** WaniKani's daily volume
comes from ~9,000 items of *inflow* over one to two years, not from mature
reviews. Under any retention setting, mature review load on a small library
decays. 0.95 buys years, not permanence. The real lever is content — which makes
**import ergonomics an engagement feature, not plumbing.**

### The rule that is easy to get wrong ⚠︎

The original plan said "only the first grade of a card in a session reaches
FSRS." That is not right, and implementing it would have broken relearning:
every grade must reach FSRS, because the short-term scheduler is how learning
steps graduate and how a lapsed card climbs back.

The accurate rule is narrower: **`lapses` must increment once per failure
episode, not once per failed press.** `ts-fsrs` handles this internally on the
review→relearning transition; onki persists the library's own counter rather
than incrementing its own. Getting this wrong is what makes a leech threshold
fire spuriously and is the mechanism behind ease-hell.

### The new-card ceiling

The brief said the limit "must be a real ceiling I cannot exceed by wanting to."
That survives, but there are two things inside "extra study" and only one is
dangerous:

- **Extra new cards create debt.** Twenty extra today is twenty extra reviews
  forever, landing on days not yet lived. **There is no "ten more now" button.**
  The dial is freely configurable and a change applies at the **next rollover**,
  so the decision gets made calmly rather than at 23:50 with momentum.
- **Practice over already-introduced cards has zero future cost.** So practice
  mode is unlimited and **writes nothing to FSRS** — recorded for the activity
  heatmap, and nothing else. No grades, no interval movement, no debt.

Caps **sum across decks**: five decks at 10/day each is 50 new cards a day and
several hundred steady-state reviews, so adding a third deck would silently
triple the load. Therefore per-deck limits **plus a global ceiling that wins**.
Defaults: global 15, per-deck 15.

At 15/day the deck is fully introduced in 21 days, peaking around 77 reviews/day
for a fortnight — above the 73/day average, under the 147 peak.

### Day rollover

Anki stores the day boundary as an offset frozen at collection creation, not a
live timezone. This export says **04:00 anchored to UTC+2**, and onki adopts it
on first import — once, then never again, so a later export from a different
machine cannot move "what counts as today" underneath existing history.

The boundary does **not** follow the device. Following it means flying west
gives a 30-hour day and flying east skips a rollover, which corrupts new-card
accounting quietly enough to go unnoticed for weeks. Cost: a 3am session in
Tokyo counts as the previous day. Accepted.

Every timestamp is stored absolute UTC; the day key is always *derived*.

---

## 5. Data model

```sql
decks(id, anki_deck_id, name, new_per_day, paused, priority, created_at)
notes(id, guid UNIQUE, deck_id, notetype_name, field_names, fields, sort_field,
      prompt, answer_parts, audio_sha1, content_hash, created_at, updated_at, hidden_at)
cards(id, note_id, kind, state, stability, difficulty, due_at, last_review_at,
      elapsed_days, scheduled_days, reps, lapses, introduced_at, burned_at,
      suspended_at, created_at)
reviews(id, card_id, reviewed_at, day_key, grade, duration_ms, state_before,
        stability_before, stability_after, stage_before, stage_after, counted)
media(sha1 PK, filename, ext, bytes, mime)
note_media(note_id, sha1)
day_counts(day_key, deck_id, new_introduced)
stage_snapshots(day_key, apprentice, guru, master, enlightened, burned)
push_subscriptions(id, endpoint, p256dh, auth, created_at, failed_at)
```

`prompt` / `answer_parts` are rendered at import from the Anki template, in the
template's own field order — so Anki stays the source of truth for content while
queries stay trivial. Re-import re-renders.

`cards.kind` is `production` for now, and exists so listening cards can be added
later as a row type rather than a migration of everything that already has
history.

`reviews` is append-only and never pruned: it is the heatmap, the accuracy
numbers, and the training input if FSRS parameters are ever optimised. At
75/day it reaches ~27k rows a year, which SQLite finds funny.

### Re-import merge

Matched on `notes.guid`, stable across exports. Media filenames are HyperTTS
content-addressed SHA-256, so they are stable too.

| Situation | Behaviour |
|---|---|
| GUID exists, fields changed | update fields + media, **keep all scheduling** |
| GUID exists, unchanged | no-op (compare `content_hash`) |
| GUID new | create note + card, enters the new queue |
| GUID absent from export | **hide, keep history** — set `hidden_at`, never delete |
| Note type field names changed | **refuse the import**, show a field-level diff |
| `cards` scheduling columns / `revlog` | never read |

Hiding rather than deleting means upstream tidying cannot destroy accumulated
Burned items. The cost is ghosts; they are invisible and cheap.

Refusing on field renames is deliberate: silent ordinal remapping is how you
review romaji as though it were English for three weeks before noticing.

---

## 6. Progression and the stage system ⚠︎

Five named tiers, WaniKani's vocabulary, and a display layer over the
scheduler with one exception: **reaching Burned retires a card from the
schedule** (§21). Apprentice through Enlightened never feed back into it.

**Banded on FSRS stability, not on the scheduled interval.** The interval is
`f(stability, retention)`, so banding on it means changing desired retention
silently reshuffles every card's tier without any memory having changed.
Stability is the model's estimate of the actual half-life — the thing genuinely
climbing.

**The boundaries in the first version of this plan (1 / 7 / 30 / 180) were
wrong.** They were derived from a hand-rolled approximation of FSRS-6 whose
default parameters differ from the ones `ts-fsrs` actually ships. Against the
real library at R=0.95, they put a card at Guru after one day and Burned after
74 — far too cheap, and Apprentice would have sat permanently empty.

Re-derived against the shipping library:

| Stage | Stability | Colour |
|---|---|---|
| Apprentice | < 5 days | `#DD0093` |
| Guru | 5–30 d | `#882D9E` |
| Master | 30–120 d | `#294DDB` |
| Enlightened | 120–365 d | `#0093DD` |
| **Burned** | ≥ 365 d | `#434343` |

The numbers echo WaniKani's own ladder — 30 is its Master interval, 120 its
Enlightened — and **Burned now means "the model thinks you would still recall
this in a year."**

A never-failed card, verified against `ts-fsrs`:

```
review on day:    0      1      4     12     31     74    163
stability:       2.3    7.3   19.8   48.2  106.6  222.1  434.0
stage:      Apprentice  Guru   Guru  Master Master  Enli  BURNED
```

**Seven reviews, first Burned around day 163.** WaniKani: eight steps, day 174.

Simulated distribution at R=0.95 with the measured 13.8% failure rate, 314
cards — all five tiers stay populated at every horizon, which was the point:

```
day  90:  App  29  Guru  65  Mast 102  Enli 118  BURN   0
day 180:  App  25  Guru  55  Mast  63  Enli  63  BURN 108
day 365:  App  23  Guru  49  Mast  69  Enli  63  BURN 110
day 730:  App  24  Guru  47  Mast  57  Enli  54  BURN 132
```

Apprentice stays populated because new cards and every lapse churn through it —
the same reason WaniKani's five counters always look alive instead of showing
four zeros.

The palette is WaniKani's own SRS-stage colours; for a private single-user app
that is fine. Burned inverts to bone in dark mode, because near-black is
invisible on a dark ground.

---

## 7. Statistics and the interface

### What is on each screen

**Today.** The number waiting, as the hero. Start reviewing. Practice. Then the
**stage bar** — the signature object: one proportional strip carrying all five
stages, the only place colour appears at scale. Watching the dark Burned band
widen from the right *is* the achievement mechanic; five equal-weight counters
would bury it among four numbers that barely move.

**Progress.** Four visualisations and two lists:

1. **Coming up** — 14-day forecast. The queue is visibly finite.
2. **Activity** — 26-week heatmap. The deliberate replacement for a streak: a
   streak creates an incentive to press "Got it" on a card you failed at 23:50
   to protect a number, corrupting the exact data the scheduler depends on.
3. **How the collection has moved** — stacked area of the five tiers over time.
   The migration made legible.
4. **Lifetime** — reviews, time studied, accuracy at 30 days and all time.
5. **Recently burned** — what most recently reached Burned and **how many days
   it took**. This is the WK-Stats-flavoured number that makes progress feel
   earned, and the closest non-arbitrary analogue to "days spent on a level".
6. **Needs work** — items with the most lapses, and suspended leeches with a
   one-tap "Bring back". Actionable, not decorative.

This is past the brief's "heatmap only" line, deliberately, because the payoff
screens are the mechanic. **Explicitly not built:** accuracy trend charts,
time-of-day analysis, per-card detail pages, retention graphs, true-retention
calculations. Each is a doorway to a worse second copy of Anki's stats.

**No levels**, per the brief. Imported decks have no curriculum, so any level
would be arbitrary. There is no non-arbitrary progression axis available here
that the stage system does not already provide.

### Visual direction

**Two faces.** Japanese is set in its own reading face, a Gothic (§17 is why it
is not Mincho), everything else in the system's. Script is detected per field,
so this holds for any future deck. Size and weight say what matters. Until
December 2026 labels and numbers were small, monospaced and in capitals; that
was hard to read and is gone (§26).

**Colour is rationed.** Warm paper ground, near-black ink, and one interactive
accent: 朱色 *shu-iro*, the vermilion of a hanko seal. The five stage colours mean
a stage and nothing else: at scale in the stage bar and the history, and as a dot
beside a stage's name.

**Motion is one thing.** Under the revealed answer, a hairline **audio trace**
runs the exact length of the clip — so you can see how long the recording is and
whether a replay is worth it. Motion serving the subject rather than decorating
it. Everything else is a 260ms rise on reveal.

Full dark mode. Reduced-motion respected. Visible keyboard focus.

---

## 8. Notifications ⚠︎

**Real Web Push from day one.** The plan originally proposed badges; that was
dropped because a badge can only be updated while the app is running — no
Periodic Background Sync in Safari, no timer wake for a service worker — so the
naive version reads `0` all night while 40 cards are due, which is worse than no
badge. Since the server already runs scheduled jobs for the backup, push costs a VAPID
keypair and one more.

Subscription row in SQLite, a scheduled call at 07:00 UTC (09:00 in the anchor zone,
after the 04:00 rollover). onki decides whether anything is due; nothing due
means nothing sent.

Three iOS constraints, each usually discovered the hard way: push reaches only a
PWA **installed to the Home Screen**; the permission prompt must come from a
real user gesture; and subscriptions expire silently, so `410`/`404` marks the
row `failed_at` and the client re-subscribes on next open.

---

## 9. Cards, rendering and the audio trap

**One direction: English → Japanese + audio**, matching the existing template
exactly, including Kanji before romaji on the answer side. Direction is a
property of the deck fixed at import, **not a setting** — a global toggle would
be incoherent, since the card you know in EN→JA is not the card you know in
JA→EN.

**Rendered:** field substitution, `[sound:…]` extraction, HTML entity decoding,
tag stripping. That is the complete set this corpus uses. `{{FrontSide}}` is
read as nothing to add, since 31 December 2026: it means "repeat the front", and
the review screen keeps the question above the answer anyway. Refusing it had
refused Anki's own standard card. Pictures are not shown, so a card whose
question has no text is left out, and the import says how many were.

**Refused loudly at import, by name:** cloze (`{{cN::…}}`), `{{type:}}`,
conditionals, and filters including `{{furigana:}}`. Cloze is
refused rather than half-supported — one-note-many-cards-by-ordinal is either
right or wrong, with no useful middle.

### The iOS audio trap

Autoplay on reveal is a hard requirement, and iOS grants playback only inside a
user gesture — which survives only a *synchronous* call. A single `await` before
`play()` loses it, and it fails silently on iPhone while working perfectly in
desktop Safari.

So: the audio source is attached when the card appears, never in the reveal
handler, and `audioRef.current?.play()` is the **first statement** of that
handler, before any state update. The next card's audio preloads during the
current one. A manual replay control is always present.

A desktop browser cannot reproduce the failure, so this was verified on a real
iPhone (§13).

There is a second half to the trap, found in use rather than in review, and it
is in §17: a gesture is necessary but not sufficient. An element that was loaded
before the app went into the background is not playable when it comes back.

---

## 10. Risks and how each is handled

| Risk | Handling | State |
|---|---|---|
| Package format ambiguity | v3 only; `collection.anki2` never read; anything else refused | verified |
| `unicase` collation | probe on open, schema-strip fallback on a throwaway copy | verified |
| Orphan `fields`/`templates` rows | enumerate from `notetypes`, inner-join | verified |
| Template dialect creep | explicit allowlist; everything else refused by name | verified |
| Cloze | unsupported and refused, not half-supported | verified |
| iOS audio gesture loss | synchronous `play()`, source attached ahead of time | verified on the device, §13 |
| PWA storage eviction | eliminated: server is authoritative | by design |
| Day rollover / travel | frozen anchor, absolute timestamps, derived day key | verified |
| iOS push quirks | Home-Screen install, gesture-triggered prompt, `410` → re-subscribe | prompt verified on the device, §13 |
| SQLite backup consistency | `VACUUM INTO` + `integrity_check` before the copy; the backup checks the artifact again | verified, §13 |
| Backup that silently does nothing | verify the artifact, not the exit code; restore drill required | restore verified, §13 |
| Library too small to sustain the habit | real; retention 0.95 buys time, import ergonomics is the actual fix | accepted |
| Single password on the public internet | scrypt, rate-limited, long-lived cookie; data is not sensitive | accepted |

---

## 11. What was built

The build phases and the release records are in git history. Since 2026-12-16
the record of finished work is in `TRACKER.json`.

---

## 12. Not building, and why

**Out, permanently** — each is a doorway through which this becomes a worse
second copy of Anki: card editing, browser and search, custom templates and CSS,
filtered decks, custom study, image occlusion, tags and flags, accounts, cloud
sync, two-way AnkiWeb sync.

**Out, on the brief's reasoning:**

- **Levels.** Imported decks have no curriculum, so any level is arbitrary.
- **Streaks.** They create an incentive to press "Got it" on a card you failed.
  The heatmap records the same information without punishing a missed day.
- **Typed answers.** Tap-to-reveal and self-grade is the whole interaction.
- **Four grading buttons.** Three: Forgot, Remembered, Easy (§14). Worth being precise:
  binary grading being *nearly as good* as four-button is well supported in FSRS
  community analysis; strictly better is not. The measured 14% Hard rate folds
  into "Remembered", so early intervals may run slightly long.

**Deferred**, each a draft in `TRACKER.json` with its reasoning: listening cards
(`listening-cards`), recognition cards (`recognition-cards`) and FSRS parameter
optimisation (`fsrs-optimisation`). The offline outbox was one until §25. The
review of 0.95 against real load is a to-do there (`retention-by-stage`).

---

## 13. Deployment, and what it taught

The first deck went in as 314 notes, 314 media files, 3,092,256 bytes, in eight
seconds over HTTPS.

**Backup and restore are verified, not assumed.** The snapshot restores, and the
restored database passes `integrity_check` with all 314 notes, cards and media
rows intact.

Two things only the real deployment could surface:

1. ⚠︎ **`shared/types.ts` compiled to CommonJS.** It has no `package.json` of its
   own, so under `module: NodeNext` it inherited the root — which had no
   `"type": "module"` — while every other file compiled to ESM. Node then could
   not see its named exports and the container crashed on boot. Invisible under
   `tsx`, which is lenient; only the compiled artifact shows it. Fixed by
   declaring `"type": "module"` at the root. **Lesson: run the artifact, not the
   dev server.**
2. **The daily reminder counted only overdue reviews**, so on a day whose work is
   entirely new cards — most of the first three weeks, exactly the
   habit-forming window — it would have sent nothing. It now counts what the
   home screen counts, and says so ("20 reviews and 15 new waiting").

### Verified on the device

Both iOS-only checks passed once onki was added to the Home Screen: **audio
plays on reveal**, and **the permission prompt appeared** when notifications
were turned on. The gesture-context discipline in `Review.tsx` and the
Home-Screen requirement for push are both confirmed, not assumed.

## 14. Second deck, and what it broke

A second deck is not a bigger version of one deck. It is the first time several
of these rules interact, and one of them was wrong.

### ⚠︎ The global ceiling was tested, not spent

`newAllowance(deck)` asked, per deck, *is there room under the global cap?* —
and with two decks both got the same yes. Two decks at 15/day under a ceiling
of 15 reported **30 new waiting** on the home screen, and `buildSession` would
have dealt 20 new cards against a cap of 15. Invisible with one deck, where the
per-deck limit and the ceiling are the same number.

`newBudget(dayKey)` replaces it: one pass over the decks in priority order,
running the ceiling down as it goes, returning deck to allowance. The home
screen, the session builder and the push reminder all read that one map, so
they cannot disagree. Per-deck numbers are now how you *split* the day; the
global number is only the roof.

The split is strict priority, and it is visible: with both decks at 15 and a
ceiling of 15, the home screen shows deck IV `15 new` and deck V `0 new`.
To draw from both, set them to 8 and 7.

### The settings that read as one thing

Four numbers were on one screen and two of them looked like the same number.
*Cards per session* (20) is the length of a sitting; *Across all decks* (15) is
how much new material enters per day. Fixed by separation and by wording, not
by a tooltip:

- **Decks** is now its own section. Each deck is a block — name, card count,
  on/off — with *New cards a day* as a labelled sub-row that collapses when the
  deck is off, since it does nothing then. The global ceiling sits last in the
  same section, where the relationship is legible.
- *Cards per session* is now **Session length**, with the sentence that was
  missing: not a daily limit, just the size of the batch.
- Deck on/off was always there — `paused` already excluded a deck from
  sessions, counts and the reminder — but it was an unlabelled switch inside
  *Daily new cards*, which read as "pause new cards". The mechanism did not
  change; the presentation did.
- **A new day starts at** is a 24-hour list, `00:00`–`23:00`. It was a bare
  number, which does not say hours.

### Words and marks

- **Got it → Remembered.** Paired with *Forgot*, it asks what actually
  happened to the memory rather than inviting a verdict on the answer. The wire
  value stays `got_it`: it is written into every row of `reviews`, and a label
  is not worth a data migration.
- **Three icons, tab bar only.** Everywhere else the interface says what it
  means in words — a settings row explained by a pictogram is a puzzle, not a
  shortcut. One stroke weight, no fill, `currentColor`.
- **The app icon is a hanko.** 音 — sound, the first half of the name and the
  thing every card in this collection carries — cut out of a vermilion seal
  pressed onto paper. The ragged edge is a turbulence displacement filter, not
  a drawn effect, so it survives every size; at 32px it still reads as a stamp.
  It replaces three white bars on a red square, which could have belonged to
  anything.

### ⚠︎ Easy had no button

Easy was bound to `onContextMenu` — a long-press on the Remembered button — and
iOS Safari does not fire that event, so on the only device this app runs on the
grade did not exist. Everything graded as Good.

It matters most exactly where this collection sits. Measured with the shipped
ts-fsrs build at R=0.95:

| card | Good | Easy |
|---|---|---|
| new | stability 2.3, stays in Learning, back this session | stability 8.3, **graduates immediately**, 3 days |
| stability 5d | 7 days | 11 days |
| stability 30d | 34 days | 54 days |
| stability 120d | 119 days | 180 days |

On a mature card Easy is a ~1.5× interval and a small difficulty cut. On a
**new** card it is categorical: it skips the learning steps outright. For 614
sentences that were drilled by ear before onki existed, a large share
are known on sight, and Good makes each of them come back twice in the same
sitting before earning a single day. That is the grind Easy is for.

So: three buttons — Forgot · Remembered · Easy — left to right in increasing
ease, the common one in the middle where the thumb already is, and slightly
wider so it stays the obvious default.

## 15. Why it felt slow, and it was not the server

The complaint was that changing page felt slow. The instinct is to look at the
database; the measurement says otherwise. Server-side, with both decks loaded:

| endpoint | server time | payload |
|---|---|---|
| `/api/home` | 1.7 ms | 452 B |
| `/api/settings` | 0.8 ms | 376 B |
| `/api/progress` | 1.4 ms | 14 KB |
| `/api/session` | 1.0 ms | 6.5 KB |

Nothing on the server takes longer than two milliseconds, the bundle is served
brotli-compressed and cached at the edge, and the logs agree. **Every
millisecond a screen waited was a network round trip to the other side of the world, and the app
spent them one after another while painting nothing.**

Four fixes, none of them to the server:

1. **`/api/me` is gone.** Boot was `me` *then* `home` — two serial trips before
   the first pixel of content. `/api/home` is now the auth probe as well: a 401
   means show the login screen. One whole trip removed from every cold start.
2. **Last known state is kept on the device** (`web/src/cache.ts`, localStorage).
   Home, Progress and Settings paint immediately from what was true last time
   and correct themselves when the network answers — which is almost always the
   same numbers. Settings is remounted on every visit, so it used to show
   "Loading…" *every single time*; now it never does.
3. **Everything is fetched in parallel at boot**, including Settings, which is
   not on screen yet.
4. **The next session is prefetched.** `buildSession` only reads, so asking
   early costs nothing and Start reviewing opens on the first card rather than
   on a wait. It is re-fetched whenever the home count changes, so it can never
   deal a card that was just graded.

Measured in a phone-sized browser with **400 ms of latency injected on every
request**:

| moment | before | after |
|---|---|---|
| cold start, 950 ms in | blank | `15` |
| Settings, 120 ms after the tap | "Loading…" | deck list |
| Progress, 120 ms after the tap | blank | statistics |
| first card, 150 ms after Start | blank | the card |

The round trips still happen. They are no longer in front of the content.

## 16. The same-session repeat, and three things it was hiding

Reported from the phone: *"if I hit Remembered on a new card, why am I reviewing
it again in the same session? Shouldn't at least ten minutes pass?"* The answer
was that ten minutes had passed on paper and about ninety seconds in fact, and
that the design being defended was not one anybody had chosen.

### ⚠︎ ts-fsrs ships Anki's learning ladder, and it was never questioned

`generatorParameters()` defaults to `learning_steps: ['1m', '10m']`. Nothing in
this repository set them, so a **correct** answer on a new card scheduled it ten
minutes out in state Learning, `applyGrade` saw a due date inside the
thirty-minute same-session window and re-queued it ten cards later — which on a
twenty-card session is a minute or two, not ten. Three consequences, all of
which had been rationalised rather than examined:

- Every new card was answered twice, so a session of new material was double
  the length the setting said. The Settings copy explained this, the progress
  bar reserved marks for it, and both were documenting a default rather than a
  decision.
- The second look arrived immediately after you had just proved you knew the
  card, which is the point at which another look teaches least.
- "Remembered" therefore meant *come back in ninety seconds*, while "Forgot"
  meant the same thing. The two most-pressed buttons in the app had the same
  short-term consequence.

Learning steps are now `['10m']`, relearning likewise. A correct answer
graduates to an FSRS-computed interval — a day for Good, two for Easy, measured
against the shipped build — and a wrong answer comes back in ten minutes, in
this sitting, which is the one case where a same-day second look pays for
itself. This is what both the FSRS authors and Anki's own FSRS guidance say to
do: steps few and short, or none, because a long step ladder overrides the model
instead of feeding it.

Changing the *number* of steps changes what `cards.learning_steps` may legally
hold, and rows written under the two-step ladder outlive it. ts-fsrs treats a
step index at or past the end of the ladder as "no steps apply", which would
graduate a card the user had just **failed**; `toFsrsCard` therefore clamps the
stored index onto the last real step. Invariant 3 is unchanged — the column must
still round-trip — it is now merely bounded on read.

The progress bar reserves nothing any more. There is no honest way to reserve
marks for mistakes not yet made, so the total holds still while you are right
and grows by one when you are not. That is also the only version of the bar a
correct answer can shorten.

⚠︎ The step then said "10m" on the Forgot button and meant nothing of the kind.
The client spliced the card ten cards on, about ninety seconds, and the
thirty-minute repeat window made it available at once if you left, so the ten
minutes held nowhere a person could observe. Three ways out: real ten-minute
waits, which in a three-minute once-a-day sitting means tomorrow and so no
relearning step at all; the same splice with an honest label; or the end of the
session with an honest label. The last was chosen. It is the longest gap a sitting
can give, and it is what Anki's learn-ahead does in a session this short. The
server marks which grades return the card this sitting (`thisSession`, from the
same `returnsThisSitting` predicate that sets `requeued`), and those buttons say
"this session". A shorter step would change nothing you could see: inside a
sitting the queue position decides when the card returns, and outside one the
window does.

### New cards were spread through the session, and that was the only option

`interleave()` was the whole ordering policy, so a new card could arrive after
twenty reviews — the point in a sitting where attention is lowest and where
unfamiliar material is most expensive. New cards now come **first** by default,
with `mixed` and `last` available in Settings (`new_card_order`, a wire value
like `Grade`). Front-loading spends the freshest attention on the only cards
with no memory to fall back on; the opposite preference — clear the debt first —
is legitimate and costs a branch.

⚠︎ It cost a second branch, found later. `buildSession` reserves a quarter of
every batch for new cards when there is a backlog, and `last` only sorted that
reservation to the tail of the batch. With 60 due and a 20-card session, the
first sitting ended in five new cards while forty reviews were still owed: last
in the batch, not last in the day, which is not what Settings says. Under `last`
the reservation is now zero, so new cards fill only the room the remaining
reviews leave. They arrive once the backlog is cleared. If it never is, none are
introduced, and that is the preference being stated, not a starvation bug.

### ⚠︎ "Next batch in 18 hours" was reading one clock out of two, and answering half a question

Reviews arrive when FSRS says they are due. New cards arrive at the **day
rollover**, because that is when the daily allowance refills — a fact `day.ts`
has always known and the home screen had no way to see. So an evening that had
spent its allowance reported the next *review*, eighteen hours out, while the
next thing to actually do was at 4am.

The second fault was subtler and worse. An hour count alone cannot say whether
opening the app then is worth it: three reviews and fifteen new cards are the
same eighteen hours and completely different mornings. `nextSession()` now
returns the earliest instant anything becomes available **and the queue as it
will stand at that instant**, and the screen states both — *"Next session in 12
hours — 15 new."*

Two details that will otherwise read as bugs:

- **Reviews are counted at the moment itself**, not across the day that follows.
  That understates, which is the harmless direction for a nudge: more trickles
  in behind. In practice it barely understates at all, because reviews come due
  at the clock time they were last answered and this app is answered in one
  sitting a day.
- **The two counts rarely appear together**, because whichever clock strikes
  first *is* `at`. Reviews landing before the rollover set `at` to their own
  hour, when the allowance has not refilled; a rollover reached first sets `at`
  to 4am, when those reviews are not due yet. That is the schedule reported
  accurately.

`newBudget()` was split so the same priority walk can be asked about a day that
has not started yet (`freshDayNewTotal`) — a second hand-written walk is exactly
how the ceiling got double-counted in §14. The new-card count is costed against
the rollover rather than against `nextNewUnlockAt()`, which is null whenever new
cards are available *now* and would otherwise have quoted today's leftover
allowance for a moment on the far side of the reset that clears it.

### ⚠︎ A notification announcing fifteen cards over an empty app

A push is queued, not delivered. The payload was composed by the scheduled call at
07:00 UTC and carried a `TTL` of twelve hours, so a sleeping or offline phone
could surface it at teatime still claiming fifteen were waiting when the answer
had been zero since breakfast. Two defences, because neither is sufficient
alone: the TTL is now four hours, so a stale nudge expires rather than arrives —
there is no value in a *yesterday* reminder for a once-a-day habit — and the
service worker re-asks `/api/waiting` before it draws anything, falling back to
the payload only when offline. Every push must show something (a service worker
that stays silent loses its subscription), so zero is now stated plainly rather
than dressed up as work.

### The rest of it

- **Decks left the home screen.** A deck is configured once and then forgotten,
  and its counts are a breakdown of a number the hero digit already states.
  Management and live per-deck counts now live in Settings, where the rest of
  the management is.
- **"Practice — doesn't affect scheduling"** gave equal weight to the name of
  the thing and to a footnote about it, and the footnote was the longer half.
  The caveat is now set as a caveat.
- **Buttons became a system of four.** The vermilion solid is the single action
  a screen exists for; the plain outline is a secondary action; `--undo`
  recedes for removals that cost only time to undo; `--danger` is the hollow
  accent, for signing out. "Save the remaining 314 clips" and "Sign out" used to
  be the same grey box in the same column.
- **`.replay` had reserved a 7px gap for an icon nobody had drawn**, so its
  label sat off-centre beside a hole. It now carries the Undo stroke with a play
  head in it — hearing a clip again and un-answering a card are both *go back*.
- **Settings can throw away everything the device is holding**: cached payloads,
  saved audio, and the service worker's copy of the app shell. None of it is
  state. It exists so that "is this the app or is this my phone's copy of the
  app" can be answered from the phone.

### Three duplications closed while the lid was off

Each of these was one edit away from a silent divergence, and all three were
created or exposed by the work above:

- **The reminder sentence had two authors.** The service worker composed its own
  copy of the server's phrasing so it could re-count on delivery. `/api/waiting`
  now returns the sentence along with the numbers, from the same
  `reminderTitle()` the daily call uses. The worker composes nothing.
- **The learning step was typed into the interface twice**, as "ten minutes" in
  one hint and "10 min" in one value, and both would have gone on saying it
  after the ladder changed. Settings now quotes
  `scheduler.repeatAfterMinutes`, converted from the ladder by ts-fsrs's own
  parser.
- **`requeueGap` sat in `server/src/config.ts` read by nothing**, beside a
  `REQUEUE_GAP` in `Review.tsx` doing the actual work — the more dangerous half
  of a duplicated constant is the copy that looks authoritative and is not. The
  dead one is gone; the live one says why it lives on the client.

`HomeState` lost `decks` and `nextDueAt` in the same pass: the first became a
payload nobody read when the deck list moved to Settings, and `homeState()` was
building a per-deck breakdown only to reduce it back to two totals — a second
place for the new-card budget to be summed, which §14 is the story of. The
second was a quieter answer to the question `nextSession` now answers properly,
and two answers to one question is how they drift. `nextDueAt()` and
`nextNewUnlockAt()` are internal to the scheduler; `nextSession()` is what the
rest of the app asks.

---

## 17. Six things the phone said

A few weeks of daily use, and the list that came back was one complaint wearing
six coats: **what the phone was showing and what the server knew had drifted
apart, and the app never said so.** Stale counts, a summary that corrected
itself, a silent clip, a screen that had simply stopped. None of it is a
scheduling bug. All of it is the difference between a page and an app you keep
open for a month.

### ⚠︎ The summary corrected itself under your eyes

The end of a session did two things at once: fire `/api/home` and show the
summary. So "what's left" painted with the counts from *before* the session —
the fifteen you had just finished — and rewrote itself a moment later. The
correction was the part you noticed, which is the worst possible outcome for a
screen whose whole job is to say the work landed.

The fix is to wait for the number before stating it, and to cover the wait with
something honest. The review screen no longer blanks when its queue runs out: it
holds the card you just answered, with its buttons spent, until App has the
counts. On a dead connection the wait is capped at 1.2s and a slightly stale
summary wins — an answered card that will not leave the screen is worse than a
number that is one session behind.

### Mincho was the wrong face for the one thing this app is for

"Language content set like a book" was a good sentence and a bad decision. A
Mincho's stroke modulation and its hooked, tapered terminals are what a fluent
reader skims past and what a learner has to decode: the shapes drift from the
ones taught, written, and shown everywhere else. Gothic is the standard face for
study material for exactly that reason, and this is study material.

`--font-jp` is now a Gothic stack (`Hiragino Sans` first). Mincho survives as
`--font-jp-mark`, used by one thing: the 音記 wordmark, where nobody is reading
anything. It is a seal, not a sentence.

### ⚠︎ The first card after a resume was silent

Leave the app mid-session, come back, reveal — nothing. Every card after it was
fine. The gesture rule in §9 was being obeyed perfectly.

iOS suspends the media element while the page is in the background. The source
is still attached when you return, and `play()` still returns a promise; the
promise is rejected, silently, because a rejected promise is the entire error
report. The reason the *second* card always worked is the reason the first one
did not: every card runs `load()` when it appears, and only the first card of a
resumed session had done its loading before the interruption. So the element is
reloaded on `visibilitychange` back to visible, before the reveal that needs it.

A gesture is necessary and not sufficient. Both halves of this trap are silent,
iOS-only, and invisible in desktop Safari.

### ⚠︎ A dying connection does not fail, it hangs

`fetch` on a phone that loses signal mid-flight does not reject. It never
settles. A grade that never settles left the buttons disabled with no message
and no way out but force-quitting the app — which is what "I get stuck on the
review page" means, and it is not a freeze, it is a promise nobody will ever
resolve.

Every request now carries a 10s deadline, and everything on the far side of it —
offline, timeout, DNS, dead route — arrives as one thing: `ApiError` with status
`0`, the server was not reached. That turns silence into an error the screen can
speak about, and the screen already had the words.

Above it sits the app's only alert. `navigator.onLine` alone would lie — it is
true on a hotel wifi with no route out — so the banner is driven by what
actually happened to real requests as well as by what the OS claims. It is in
the page on the tabs and floats over the review screen, which has no room to
push into. Reload is offered everywhere except inside a session, where it would
throw away cards you have not answered; there the way back is the grade button
you already have, and the next one that goes through clears the banner. That is
the confirmation you wanted anyway.

**Not an outbox** (until §25). Grades are not queued and replayed. This is
the app saying what is happening, which is the cheap 90% of it.

### A phone never reloads this app

Installed to the home screen, onki is a page that stays alive for days. Come
back to it and every number is as old as the last time you opened it — "next
session in 25 minutes" long after that session came and went — and the only
cure was to force-quit, because a standalone PWA has no address bar to pull
down. Coming back to the front and coming back onto a network are the same
question asked twice; both are answered by asking the server again.

Never during a session, and that is the user's own line, not an implementation
detail: the queue in front of you is the one thing on the device the server does
not know about, and there is nothing on the review screen a refresh would
improve.

### One card replaced another in the same frame

The last of the six, and the smallest. Grading swapped the entire face of the
screen instantly — the answer you were reading and the next prompt occupied one
frame — which is the only moment in the app that felt like a page of results
rather than a deck of cards. The card is now keyed on its id, so each one enters
on the same 190ms rise the answer already uses, the queue ticks cross-fade
rather than snap, and a grade waiting on the network dims under your thumb on a
transition longer than a healthy round trip. Feedback that scales itself to the
connection without anything having to measure it.

## 18. Eleven days of the review log, read

"I press Remembered and the same cards come back every day" was checked against
the production database rather than argued from the code. The scheduler was
doing what it was built to do. Three things were underneath the impression, and
one of them was a bug.

### The old learning ladder, already gone

Until 5 September a correct answer on a new card still came back minutes later
(§16). That happened 33 times in the first three days, which is when the
impression formed. None since.

### ⚠︎ A retried answer was graded twice

A grade whose response is lost — the phone locks mid-request — reached the
server anyway. The screen said the answer did not save, the tap was retried, and
the retry was a second review: card 142, graded twice within the hour, with
a ten-minute `duration_ms` (the clamp), on a card already due tomorrow.

The client now mints an `attempt_id` when a card appears and resends it on retry;
a unique index and `replayAttempt` answer the retry from the row the first
request wrote. Still not an outbox (that came in §25), only a grade that
cannot land twice. `reviews` also gained `due_after`, `difficulty_after` and
`session_id`, because this investigation had to rebuild the first two by
chaining each row into the next.

### ⚠︎ One Forgot made a card hard forever

FSRS moves difficulty by exactly zero on a Good, and one Forgot takes a clean card
from 2.1 to 7.4. Only Easy lowers it again. So a card missed twice in its first
five minutes — card 7 — sat at difficulty 8.7 after five Remembereds in a row and
was shown on five of ten days. Simulated, such a card is shown 14 times in 90
days against 6 for a clean one. High-difficulty cards were 14% of the collection
and 30% of the reviews.

The log did not support "hard forever", and it did not support a reset either:

| After a Forgot (reviews when due) | Forgotten again |
|---|---|
| never forgotten | 5% |
| the next day | 25% |
| after one good day | 15% |
| after two or more | 0 of 14 |

So `CONFIG.difficultyRecovery = 0.25`: each remembered review on a new day moves
difficulty a quarter of the way back to the clean baseline, never below it.
Simulated: that card falls from 14 showings to 10 and difficulty 3.0; clean
cards are untouched; a genuinely hard card fails again and the Forgot puts the
difficulty straight back. Half was one showing cheaper and twice as exposed to
those miss rates. Raising FSRS's `w[7]` was rejected because its target sits
below the difficulty floor, so it flattens every card in the collection, clean
ones included.

This is a departure from FSRS. Parameter optimisation (§12) replays difficulty by
its own rules; when that happens this rule wants re-deciding, not carrying.

### Retention 0.95 halves the early gaps, and stays

A clean card at 0.95 comes back at 1, 3, 8, 19 days; at 0.90 at 2, 11, 46. That
is the trade §4 made on purpose. Left alone until the difficulty change has had
a few weeks to show in the log, since it moves the same number and two changes
at once would be unreadable.

### WaniKani's demotion, considered and deferred

WaniKani drops Enlightened to Guru on a miss. Here a lapse takes Master or
Enlightened to Apprentice — post-lapse stability of 2.7–4.8 days — and earning
the stage back takes 43 and 146 days. The *intervals* after a lapse are FSRS's
estimate of the memory and are not being replaced by a fixed ladder. The *label*
is harsher than it needs to be, but no card has reached Master yet; a demotion
floor or WaniKani's sub-stages would be display-only and can wait until one does.

## 19. The first sight of a card, and a zero worth withholding

Two changes, unrelated to each other except that both are the app asserting
something it has no business asserting.

### ⚠︎ Failing a card you have never read

§18 fixed one Forgot making a card hard forever and got the mechanism half
right. `difficultyRecovery` treats a difficulty that has already been set; it
never asks where the number came from. For a card in `review`, FSRS *adjusts*
difficulty on a lapse. For a **new** card it does no such thing — it
*initialises* it, `D = D0(grade)`, and with the parameters that ship:

| First grade | D0 | S0 |
|---|---|---|
| Forgot | 6.41 | 0.21 d |
| Remembered | 2.12 | 2.31 d |
| Easy | 1 (clamped) | 8.30 d |

So the most consequential grade in a card's life is the one pressed on a card
that has never been read. §18's own evidence said so and it went unread at the
time: card 7 was "missed twice in its first five minutes" — that is the
introduction, not a lapse.

What that grade measures is whether the word happened to be familiar already,
not how hard it will be to keep. Anki's SM-2 never charged for it: ease moves on
lapses in review, and a miss during learning costs nothing lasting. FSRS made
the first sight permanent because across a population it predicts something;
across one deck, for one person who did not author it, it predicts prior
exposure.

So difficulty is held at the clean baseline until a card graduates —
`settleDifficulty`, for `new` and `learning` only, never `relearning`, which is
a card that once knew better. Driven through the shipped build:

| | today | held |
|---|---|---|
| after one Forgot at introduction | D 6.41 | D 2.12 |
| after a second Forgot | D 8.81 | D 2.12 |
| graduating on Remembered | D 8.79 | D 2.11 |
| stability one day later | 0.84 d | 3.08 d |
| showings in 90 days | 8 | 7 |

A clean card takes 6. The one extra is the ten-minute repeat, which is the part
that should cost something.

Only the ceiling moves. Easy still starts a card *below* the baseline, because
"I already know this" is real signal; stability is untouched, so a missed card
still comes back in ten minutes and still has to be proved; and the grace ends
at graduation, where the next miss is charged in full — 2.11 → 7.39, with
`difficultyRecovery` walking it back down as before. Cards introduced under the
old rule keep their number and recover the slow way; there is nothing to migrate.

A second departure from FSRS, carrying §18's caveat unchanged: parameter
optimisation (§12) replays difficulty by its own rules, and both of these want
re-deciding then rather than carrying.

The button stops accusing you, too. On a card that has not graduated it reads
**Not yet**. The wire value is still `forgot`, which is what every row of
`reviews` already says.

### A cached zero is a claim, not a number

Every screen paints from the last payload the device saw (§15), and that is
right for every number but one. Zero is not displayed, it is *acted on*:
"Nothing due", "All caught up" and a dead button are three assertions that the
day is over — made, on the morning open, from a payload written at bedtime when
they were true.

So zero alone is withheld while a refresh is in flight: the hero shows a
placeholder and the button stays live. Everything else paints from cache exactly
as before, because a cached 12 that turns out to be 23 was never a lie about
what to do next. A cold start with nothing cached now gets the shape of the
screen rather than the blank page it used to get.

The placeholders are invisible for their first 200ms — a CSS `animation-delay`,
not a timer that has to be cleared on unmount — so a healthy round trip replaces
them before they have been seen, and only a wait worth explaining ever shows
one. They are cleared when the request *finishes*, not when it succeeds: on a
dead connection there is no better answer coming, and the offline banner says so
better than a placeholder that never resolves.

## 20. A card that says where it stands, and the Anki it is measured against

### Steps inside the stages

§18 deferred WaniKani's sub-stages until a card reached Master. They arrive
earlier for a different reason: the review screen now names the card's stage,
and a bare "Guru" on two consecutive showings of the same card reads as no
progress when the card has in fact climbed from 7 days of stability to 20.

The rule that cuts them is **one step is roughly one remembered review.** A clean
card's stability runs 2.3 → 7.3 → 19.8 → 48 → 107 → 222 → 434, and the
boundaries are placed so each of those lands in a step of its own:

| Stage | Steps (stability, days) |
|---|---|
| Apprentice | unnumbered (was 1: < 2.5 · 2: 2.5–5; see §22) |
| Guru | 1: 5–15 · 2: 15–30 |
| Master | 1: 30–60 · 2: 60–120 |
| Enlightened | unnumbered |
| Burned | unnumbered |

Apprentice 2 is not on the clean path. It is where a lapsed card climbs back
through (2.7, then 4.8), which is also the honest place for it. That split did
not survive contact with the phone: see §22. Enlightened and
Burned hold one review each, so a number there would only ever read 1. Display
only, banded on stability like the stages and for the same reason (§6).

A review card shows its level where it used to say "Review", with the dot in the
stage's colour. New, learning and repeat cards keep their kind label: they have
no standing yet, or have just lost it.

### Slowed

A card more than one point of difficulty above the clean baseline is marked
**Slowed**, in the faintest register the card has. One Forgot leaves 7.4, which
takes about sixty percent off every stability step; `difficultyRecovery` walks it
back under the line on the sixth remembered day. So the mark visibly fades, which
is the point. A permanent label would be the "hard forever" §18 removed, said out
loud.

### Measured against the Anki that came before

The first deck's export carries 1,614 reviews from Anki, over seven weeks, and
they settle what "Anki was less frequent" means:

- It was **SM-2**, not FSRS: `1m 10m` steps, ease 2.5, no memory state on the
  cards.
- Clean cards are close to identical. On time, SM-2 runs 1 → 3 → 8 → 20 days;
  onki at R=0.95 runs 1 → 3 → 8 → 19. The difference was **lateness**. Anki was
  opened on 21 of those 49 days, and SM-2 adds half the delay to the next
  interval, so the review after a 1-day interval averaged 5.4 days rather than
  2.5. A daily habit removes exactly that discount.
- **Hard was pressed on 21% of passing reviews.** onki has no Hard. If those
  become Forgot, each is a lapse: 1 → 2 → 3 → 7 → 14 days at 0.95, against
  2 → 5 → 15 → 46 at 0.90.
- Anki's pass rate at its longer intervals was 91.5%.

The lever looked like `desiredRetention`. §4 chose 0.95 for "something to do",
but its own figures are ~120 against ~20 reviews a day at steady state, which is
six times, not two.

### What onki's own log said (1,146 reviews, 2 Sep – 1 Oct)

It did not support lowering it yet.

| Review cards | Reviews | Forgotten |
|---|---|---|
| Apprentice | 394 | 13.5% |
| Guru | 262 | 4.6% |
| Master | 18 | 5.6% |
| first review after introduction | 265 | 12.1% |
| third or later | 211 | 6.6% |

- **Mature cards hit the target.** Guru and Master sit at 95%, so the model is
  calibrated where it is meant to be, and its intervals there (15 days after a
  Guru card is remembered) are SM-2's.
- **Young cards miss it by a long way**, at 1-day intervals. They are not being
  reviewed too often. They are being reviewed about as rarely as they can bear,
  and 0.90 would double those gaps.
- **Lateness did not hurt:** 10.3% forgotten on time, 8.6% at three or more days
  late. So skipping a day costs nothing in memory, only a pile-up.
- **Per card, the load matches Anki.** A three-to-four-week-old card has had
  about six showings including its introduction, against Anki's ~5 over seven
  weeks.

The volume is the new-card pipeline. 20 study days averaged 57 showings: 15 new,
about 34 reviews and 8 repeats, and 59% of the reviews were Apprentice cards.
That moves with `new_per_day`, which is a setting, and not with retention.
Retention starts to matter once Guru and Master reviews outnumber Apprentice
ones, and should be looked at again then, by stage.

73 of 288 review cards are above the Slowed line on day one of the label. Most
were charged for their first sight before §19 and will fade as they are
remembered.

### Looked at again, 16 December (2,517 reviews)

The condition above is met: since 1 November, Guru and above had 376 reviews and
Apprentice 153. The answer is still 0.95, for a different reason.

- **FSRS is right about this collection.** At the real delays it expected 5.9% of
  Master reviews to be missed, and 7.5% were; Guru 9.1% and 12.8%, Enlightened
  5.5% and none of 43. A worse Master figure in December (10%) follows a
  pause.
- **The risk is too little to do, not too much.** The real collection, played
  forward 180 days with a session every day and 5 new cards a day:

| Target | Reviews a day, month 1 | months 2–3 | months 4–6 | Days under 5 reviews |
|---|---:|---:|---:|---:|
| 0.95 | 23 | 18 | 7 | 23 |
| 0.93 | 21 | 15 | 5 | 45 |
| 0.90 | 18 | 13 | 4 | 65 |
| 0.95, 0.90 from Master up | 22 | 14 | 4 | 67 |

A lower target saves two to five reviews a day while there are plenty, and
empties the app sooner. It does not reduce the number forgotten either (about 190
at 0.95, 200 at 0.90). The 120 a day in §4 was for 1,500 cards; this collection
is 614, and 229 of them are unseen. What fills months 4–6 is another deck.

---

## 21. Burned means retired

The Summary said a burned item was done and "you won't see them again", but
nothing removed one from the schedule. FSRS went on scheduling it: at R=0.95 a
card that has just crossed S=365 comes back in about nine months, one at
S=434 in about 324 days, and the cap is 36,500 days. So the copy promised
WaniKani and the scheduler delivered Anki.

It was settled in WaniKani's favour. **A card leaves the schedule the moment it
reaches Burned** and does not come back by itself. This is the one place the
stage system is an input to the scheduler rather than a picture of it (§6).

What it costs, accepted knowingly:

- **The prediction is no longer checked.** Burned is defined as "the model
  thinks you would still recall this in a year". A retired card that has
  quietly gone stays Burned. Burned practice, below, is the only way to find out.
- **The longest intervals stop producing data.** The reviews that would test
  the tail of the forgetting curve are the ones FSRS parameter optimisation
  (§12) values most, and they will now come only from Enlightened cards.
- **Burned only grows.** Before this, a lapse could take a burned card back
  to Apprentice; now nothing does. The distributions in §6 were simulated
  before this change, and the Burned band will widen faster than they show.

What it saves is small in reviews (well under one a day at §6's library sizes)
and large in meaning: the band on Today becomes a count of things finished.

**One clause, five queries.** `IN_ROTATION_SQL` (`not suspended, not
burned`) is shared by every query that decides what is owed: the session, the
home count, the per-deck counts in Settings, the next-session search and the
forecast. It is kept apart from `AVAILABLE_SQL` because the next-session search
*negates* that one, and a negated "not burned" would hand it every burned card.
Grading and the stage counts are unchanged: `burned_at` is still set and
cleared exactly where it was. Undo was not unchanged. It used to restore
`burned_at` from the card's state *after* the grade, so undoing a grade that had
cleared it left a card at burned stability with no burn date. That card was in
rotation when it should have been retired, and the next Remembered re-burned it
with a new date. Grading did not record the prior value, against the rule in
CLAUDE.md's invariant 11, so every `reviews` row now carries `burned_at_before`.

**Burned practice.** Ordinary practice no longer draws burned cards. Turning up
at random would read as the retirement not having happened. They are a pool of
their own, opened from the Recently burned list on Progress, and like all
practice they write nothing to FSRS.

The order is "most likely forgotten first", which is not the same as "longest
unseen first". FSRS retrievability depends on elapsed time and stability only
through t/S, so the pool is sorted by that ratio, highest first. A card at
S=400 untouched for 300 days (0.75) comes before one at S=900 untouched for 400
(0.44), which an elapsed-time sort gets backwards. The clock runs from the last
time the card was *shown*, practice included. Practice writes nothing to the
card, so measured from the last graded review the same twenty cards would head
every run for ever. Having just seen the answer is also a real refresh, even
though FSRS is never told about it.

**Resurrection.** Forgetting a burned card in practice changes nothing by
itself. Practice never writes to the schedule, and one miss on a tired evening
is not proof that a word has gone. The summary of a burned-practice run lists the
burned cards you missed, each with **Bring back**. That is a deliberate tap, made
with the evidence in front of you.

Bringing a card back is not clearing `burned_at`. Stability would still be above
the band, so the next Remembered would burn the card again on the spot. It is
recorded as what it is: a **counted Forgot**, through the ordinary grading path,
at the real elapsed time. FSRS does what it would have done had the card never
left. It computes post-lapse stability, puts the card in relearning and brings
it back in ten minutes. On the scratch database, a card at S=500 left untouched
for 450 days came back at S=6.5. `burned_at` clears because the stage falls,
undo works because the row records everything, and the lapse counts toward the
leech threshold. It is also the long-interval lapse this section regretted
losing, so it belongs in the counted history. Only a burned card can be
brought back, so a second tap is a no-op rather than a second lapse.

Two side effects. The resurrection writes its own row beside the practice row
that found the miss, so the heatmap counts that showing twice. That is one row
per resurrected card, and it was judged not worth a special case. And the
summary's **Next N**, which is labelled with what is owed, now opens what is
owed after practice too. It used to start another practice run, so the card you
had just brought back was the one thing it would not show you.

The pool's size is on the button: **Practise all N** on Progress, next to the
list. Today's stage bar already carries the same number as its Burned count.

---

## 22. A mature card's first miss, and a number that never moved

### What a Forgot above Apprentice already did

The question was whether a Guru card that is forgotten should be demoted
instead of staying Guru and being marked Slowed. It already is demoted.
Post-lapse stability, on time and with the shipped build:

| Forgotten at | Stability after | Lands in |
|---|---|---|
| Guru (S=7.3) | 1.2 | Apprentice |
| Guru (S=19.8) | 1.9 | Apprentice |
| Master (S=48) | 2.7 | Apprentice |
| Enlightened (S=107) | 3.7 | Apprentice |

The demotion is invisible, though. The ten-minute repeat says "Relearning" and
the summary only lists "Moved up". So the first time the card is seen with its
stage again, it is on the way back up, reading "Guru 1 · Slowed". That looks
like a card that was forgotten at Guru and stayed there.

This is harsher than WaniKani, which drops a card one or two stages per miss
(Master to Guru, roughly). It was kept anyway. Post-lapse stability is the part
of FSRS fitted on the most data, and replacing it with a hand-tuned demotion is
a much larger departure than anything in §18–§19. Overdue cards fall less far:
a resurrected burned card came back at S=6.5 (§21), which is Guru.

### What the second charge cost

FSRS charges a lapse twice. Stability falls, which is the demotion, and
difficulty jumps from 2.1 to 7.4, which slows every step of the climb back.
Simulated with `difficultyRecovery` in place, a card forgotten once at Guru or
Master and remembered afterwards:

| Forgotten at | Showings in 180 days, charged / not | Slowed shown until |
|---|---|---|
| Guru 1 | 9 / 8 | day 56 |
| Guru 2 | 9 / 8 | day 64 |
| Master 1 | 9 / 8 | day 79 |
| Enlightened | 8 / 7 | day 94 |

One extra showing, and a label that stays for two to three months. That is the
wrong way round for an app measured on whether it gets opened.

The evidence it is charged for is thin. At R=0.95 a card the model has exactly
right is still forgotten once in twenty reviews at every stage. About a quarter
of perfectly ordinary cards lapse once in their first six reviews. §20's log
says the model is right above Apprentice: Guru cards were forgotten 4.6% of the
time and Master 5.6%, against 13.5% at Apprentice.

### The rule

**A card's first lapse above Apprentice leaves its difficulty alone.**
`isExpectedLapse` in `scheduler.ts`. Stability falls exactly as FSRS says
(it is computed from the difficulty before the grade), so the card is still
demoted to Apprentice and back tomorrow. Only the charge on the climb back is
waived.

Still charged in full:

- **Any miss at Apprentice.** Misses run at nearly three times the target
  there, so a miss says something about the card.
- **Any lapse after the first.** Two misses where one in twenty is expected is
  the signal difficulty exists to carry. Without this, a card that kept
  lapsing at Guru would climb at clean speed into each new lapse, until the
  leech threshold caught it.
- **A miss in relearning**, as before (§19). Since §24, only one that
  survived a night: a miss on the same-sitting repeat is not charged again.

A resurrection from Burned counts as a first lapse if the card had none. That
is one miss after a year away, which is the same case.

`lapses` is FSRS's count of Forgots in review, so the rule needs no new column.
The change only touches what is written to `difficulty`. Undo already restores
`difficulty_before`, and rolling back to an older image only resumes charging.

### Apprentice loses its number

Apprentice 2 existed for lapsed cards climbing back (§20). Almost everything
else in Apprentice is a young card on its first review, so nearly every
Apprentice card read "Apprentice 1", and the number never moved. Apprentice is
now unnumbered, like Enlightened and Burned. Guru and Master keep their two
steps, which a clean card does pass through one review at a time.

### Saying the demotion out loud

The drop is now named where it happens, in both places a session shows it:

- **The repeat.** A card a Forgot took down a stage comes back saying
  "Guru 2 → Apprentice" where it said "Again", with the same red dot. Only this
  sitting knows the drop, so the client carries it on the requeued card. It
  keeps saying so through a second miss on the repeat.
- **The summary.** A **Moved down** list under **Moved up**, in the same voice
  and layout. Undo takes an entry back off it, as it does for a promotion. Both
  lists show every move, and **Moved up** leads with the highest level reached.
  They were cut at eight in grading order until 0.1.16, so the notice could say
  an item had reached Burned while the list under it did not show one. The cut
  had no recorded reason: a session bounds the list at about twenty rows, and
  with eight the buttons were already below the fold.

A miss that leaves the stage where it was still reads "Again". That happens at
Apprentice, or when a card was overdue and only fell inside Guru.

## 23. Security rebuild — 2026-10-26

Release `0.1.13` raises the Fastify minimum to `^5.12.2` and static plugin to
`^10.1.1`; `npm update` resolves them to 5.12.7 and 10.1.7 and updates the
remaining compatible dependencies, including both brace-expansion versions.
The runtime upgrades Debian packages and removes npm/npx. The pulled Node 22
base contains perl-base `5.36.0-7+deb12u4`.

The static plugin's v9 changes are dependency updates; v10 changes `setHeaders`
to take a Fastify reply, a hook onki does not use. The compiled amd64 image was
checked with a read-only filesystem and throwaway data: all 11 bundled files
(GET, query strings, HEAD, conditional requests), SPA fallbacks, login, API and
all 300 imported audio clips passed.

Those checks also found an auth bypass outside the dependencies: an encoded
prefix could match an API, media or internal route while escaping the raw-URL
guard. The guard now checks Fastify's matched route, retaining the raw path for
the static wildcard. Encoding each letter in all three protected prefixes was
checked against the final image, including valid and invalid credentials.
`0.1.12` was built for testing but never published; the fixed image uses a fresh
tag.

The pre-deployment Trivy 0.76.1 HIGH/CRITICAL scan reports **58 HIGH and 1
CRITICAL package findings, covering 13 distinct CVEs; zero Node findings**.
No findings were suppressed. Trivy supplies no Bookworm fixed version for any
of the remaining findings:

| Source/package family | CVEs | Package findings |
|---|---|---:|
| util-linux | CVE-2026-53613, CVE-2026-53615, CVE-2026-76642, CVE-2026-78408, CVE-2026-78409, CVE-2026-78410 | 48 HIGH |
| gzip | CVE-2026-41992 | 1 HIGH |
| acl | CVE-2026-54369 | 1 HIGH |
| openssl | CVE-2026-84782 | 2 HIGH |
| systemd | CVE-2026-16742 | 2 HIGH |
| ncurses | CVE-2025-69720 | 3 HIGH |
| perl | CVE-2026-9538 | 1 HIGH |
| zlib | CVE-2023-45853 | 1 CRITICAL |

[Debian's zlib tracker](https://security-tracker.debian.org/tracker/CVE-2023-45853)
says Bookworm binaries do not contain the affected MiniZip code.
[Its OpenSSL tracker](https://security-tracker.debian.org/tracker/CVE-2026-84782)
marks the installed `3.0.22-1~deb12u2` as fixed, in disagreement with the scan.
The image has neither Archive::Tar nor systemd-homed, the components described
by the Perl and systemd CVEs. Other findings remain recorded rather than
claiming a clean scan; a distro migration is separate work (`debian-base` in
`TRACKER.json`) and would not clear all of them. Production already runs
non-root, with a read-only root, all capabilities dropped and privilege
escalation disabled.

### Release 0.1.17, 16 December: fewer things to patch

Trixie was to clear the rest. Measured the same day, HIGH and CRITICAL:

| Image | Findings |
|---|---:|
| `0.1.16`, Bookworm | 12 |
| `0.1.16` on Trixie | 48 |
| `0.1.17`, Bookworm, unused packages removed | **3** |
| `0.1.17` on Trixie, the same packages removed | 26 |

Bookworm has fixed the util-linux group that made up 48 of October's 59, and
Trixie has not. Bookworm is supported until June 2028, so it stays.

**What did the work was removal.** Nothing onki runs uses perl, gzip, bash,
ncurses, apt, login or util-linux, so the runtime image no longer has them. They
are purged through dpkg, not deleted behind its back, so the scan still sees
what is really there. CA certificates went too: Node carries its own. `sh` and
`tar` stay: they are how a copy of the database is taken out of the container.

The three left have no fix in Bookworm:

| Package | CVE | Why it is tolerable |
|---|---|---|
| zlib | CVE-2023-45853 | Debian's binary does not contain the affected MiniZip code |
| dpkg | CVE-2026-91094 | Nothing is installed in a running container, whose root is read-only |
| acl | CVE-2026-54369 | Needs a local user to plant a symlink; there is one user and it is the app |
| glibc | CVE-2026-146838 | New in `0.2.0`. Only the `yi_US` locale's character set, which nothing here selects |

**Node 22 to 26.** Support for 22 ends on 30 April 2027, for 26 in April 2029.
`better-sqlite3` went from 11 to 13, whose binary works on any Node version. It
also brings SQLite from 3.49 to 3.54, which matters more than it looks: that copy
is compiled into the package, where no scanner sees its version.

⚠︎ **The new driver broke deck import, and only running it showed that.** Version
13 opens databases in SQLite's defensive mode, which refuses the schema edit the
importer makes on its throwaway copy to drop Anki's `unicase` collation. It is
lifted for that one edit. Both real decks then import to the same 614 notes as
before, byte for byte.

**npm is at zero**, build tools included, from two critical (Vite's development
server) and five moderate. `glob` is overridden in the root `package.json`
because `workbox-build` still asks for a vulnerable version; drop the override
when it stops. `npm ls` calls that invalid, and it is meant. Images are built with
`--ignore-scripts`, so no dependency runs code of its own at build.

`scripts/scan.sh` is now a step of every release (`DEPLOY.md`): it stops on
anything that has a fix. Between releases, what is live is scanned once a
month.

---

## 24. What the buttons will do, and why Guru looks empty

### The review screen

- **Undo appears only when there is a grade to take back.** A greyed Undo on
  the first card of a session was a control that could do nothing, sitting
  where the thumb rests. It takes the right-hand slot when it does appear, so
  End session never moves.
- **Deck above, standing below.** The hint was one line: the stage, then
  Slowed, then the deck. With all three it no longer fitted a phone. The deck
  (still shown only when the session spans more than one) is now its own line,
  and the stage or kind sits under it.
- **Each grade shows its wait**, in small faded type: `10m`, `1d`, `52d`,
  `2.1mo`. The server computes it with the same `scheduler.repeat` that grading
  calls, for every card it serves. A requeued card gets new waits with its
  `GradeResult`, because the old ones described the card before the miss.

That last change needed one scheduling change. ts-fsrs seeds interval fuzz with
the review time to the millisecond, so the preview and the actual tap were two
separate random draws. The button would say `12d` and the card would come back
in 13. The seed is now the card id plus its review count
(`GenSeedStrategyWithCardId`). That gives one draw per card per review, whenever
it is asked for. The spread across cards, which is the reason fuzz exists, is
unchanged. Verified on a scratch database: the preview said 52.000 days and
grading applied 52.000. Nothing is stored differently, so a rollback only
brings back the clock-based seed.

### Slowed, in the collection chart

`stage_snapshots.slowed` (added, nullable) records how many cards in rotation
are marked Slowed, using the review screen's own rule. The chart draws it as a
dashed line over the bands. It cuts across stages, so it is a line rather than
a sixth band. Today's count sits beside the title. Days from before the column
was added have no value, and the line breaks there instead of dropping to zero.

### A slowed card forgotten again gets slower

Yes, and faster than it recovers. Simulated with the shipped build, starting
from a Guru card at S=10, D=7.4:

| Forgot in review | D | S after |
|---|---|---|
| 1st | 7.4 → 9.1 | 10 → 1.4 |
| …and the ten-minute repeat missed too | 9.1 → 9.7 | 0.5 |
| 2nd (next day) | 9.7 → 9.9 | 0.5 → 0.2 |

Difficulty has a ceiling of 10, and FSRS's linear damping slows the climb as it
gets close, so after two misses the card is effectively at the ceiling. From an
S=2 restart, the remembered intervals at each difficulty, without
`difficultyRecovery`:

```
D 2.1:  4 → 11 → 26 → 56
D 7.4:  3 →  4 →  7 → 11
D 9.5:  2 →  3 →  4 →  5
```

Recovery still applies, a quarter of the way back for each remembered day. At
eight lapses the card is suspended as a leech. **One asymmetry is worth
deciding on with the log:** a miss on the same-sitting repeat
(relearning → relearning) charges difficulty again. But `recoverDifficulty`
refuses to credit a same-day Remembered, on the grounds that one sitting proves
nothing. The rule cuts one way only.

### Why Guru is thin

Stage share is time spent in each band, not reviews. On the clean path at
R=0.95, a card spends about **1 day** in Apprentice, **11** in Guru (two short
intervals, 3 + 8), **62** in Master (19 + 43), and **89** in Enlightened. Guru
is a stop of two reviews, while Master is where cards wait. Easy shortens the
route further. E → E puts a new card in Master on day 3, and E → E → E reaches
Enlightened on day 17. A deck that is half already-known (V, after
I–IV) splits into cards that go through Guru quickly and cards that keep
churning in Apprentice.

Separately, `stageCounts` counts **never-seen cards as Apprentice**
(`state = 'new'` maps to null stability, which maps to Apprentice). A freshly
imported 614-card collection reads 613 Apprentice. Neither the home bar nor the
chart can tell "being learned" apart from "not started".

### What the log said (1,848 reviews, 2 Sep – 31 Oct)

Read from a copy of the real database.

- **Apprentice is 91% cards never seen.** The 31 October snapshot shows 290
  Apprentice: 265 are unseen deck V cards and 25 are being learned. Of the
  349 cards actually in play: Apprentice 25, Guru 14, Master 211, Enlightened 99.
- **Easy is earned.** A review that follows an Easy is forgotten 5.1% of the
  time, against 6.5% after a Remembered. In September, Easy was 29% of Guru
  reviews and 67% of Master reviews. That, plus Guru's 11-day dwell, is why Guru
  is thin and Enlightened is full. Nothing to correct.
- **Deck IV sits on target or better.** Since 22 October its Master reviews
  were forgotten 2% of the time and Guru 8% (n=13). Over October as a whole,
  Master was 3.7%, below the 5% budget.
- **Deck V is where the misses are.** Since 22 October: 69% Forgot at first
  sight, 38% on the ten-minute repeat, and 41% on the first review the next
  day. Its prompts average 44 characters against IV's 32. 15 of its 35 started
  cards are below one day of stability, in a loop: Forgot, then Remembered on
  the repeat, then Forgot the next day. Each lap drops stability (to 0.0–0.6)
  and raises difficulty (to 7.4–9.9). The cards at 9.1–9.9 are the ones that
  also missed a repeat, which is the asymmetry above, measured.
- **FSRS is overconfident about those cards.** It predicts 69% recall a day
  after S=0.1 and 76% after S=0.2, but they are failing about half the time. A
  day is also the shortest interval it will give, and a Remembered on the repeat
  barely moves stability (0.20 → 0.23 per in-session repeat), so more repeats in
  the same sitting cannot get a card past that day.
- **New-card flow stopped for two weeks**, between deck IV running out and V
  starting; it is set to 5 a day.

### What changed on the strength of it

- **Unstarted cards have no stage.** `stageCounts` leaves out `state = 'new'`,
  and home reports them separately as `notStarted` ("349 started · 265 not
  started" under the bar). Past snapshots are corrected when read, not
  rewritten. Every card's first showing is recorded in `introduced_at`, so
  anything a snapshot counted beyond the cards started by the end of that day
  had not been started, and is taken out of its Apprentice. Snapshots written
  after the change have nothing beyond those cards, so no flag is needed, and an
  older image rolled back onto the file only writes rows the same arithmetic
  fixes. Against the production copy: 2 September 614 → 3 Apprentice,
  22 October 306 → 41.
- **A missed same-sitting repeat is not charged again** (`isRepeatMiss`). The
  lapse is charged once. If the repeat ten minutes later is also missed,
  difficulty stays where the lapse left it. Stability still falls, and the card
  still comes back. Verified on the copy: card 330 went 7.38 → 9.12 on the
  lapse, and stayed at 9.12 on the missed repeat, where it would previously
  have gone to about 9.7. A relearning card missed again on a later day is
  still charged.
- Not done: a same-day second look (a step of about four hours) for lapsed
  cards. It is the candidate for the deck V loop, but it is a change to the
  schedule, and should be tried for a measured fortnight rather than shipped as
  a conclusion.

  **Read again on 16 December, and not needed.** All 15 looping cards are out of
  it: thirteen are at Guru or Master, one is at Enlightened, and one is still in
  Apprentice at a day of stability. Next-day misses fell from 13 of 29 to 7 of 31 in the next two weeks and
  none of 16 since. The log cannot say which change did it, or whether the cards
  simply took longer to learn, and the last figure is small.

---

## 25. Reviewing without a connection

§12 put an outbox off until it was missed; it was asked for on 16 December.
The trade in §2 stands: one database, on the server, and the only scheduler
beside it. What changed is that a sitting no longer needs the server while it
is happening.

### What the phone holds

**The next three days of cards, not the next session.** The phone last hears
from the server at the end of a sitting, when nothing is waiting. A flight the
next morning needs tomorrow's session, which does not exist yet. So
`/api/offline` sends every review due in the next three days, with when, and the
new cards those days would introduce. The phone picks out what is available at
the moment it is asked. Session length, the stretch and the new-card order come
from `shared/session.ts`, which the server now uses too, so the two cannot
drift. Checked against the previous `buildSession` on 400 random databases: the
same cards in the same order every time.

The clips for those cards are fetched with them, and are kept for good like any
other. The pack is fetched again only when a card has been answered since, the
day has turned, six hours have passed or a setting changed. At 77 reviews and 48
new cards it is 64 KB, too much to pay on every return to the app.

### What happens to an answer

A grade goes to the server if it is there. If not, it is written to
`localStorage` and the sitting goes on. While anything is waiting, everything
after it waits behind it, because a miss and then a Remembered is a different
card from the same two the other way round.

- **It is scheduled from when it was given.** The phone sends the answer's age
  and the server subtracts it from its own clock, so the two clocks need not
  agree. The review lands on the day it happened and spends that day's
  allowance.
- **Sending twice is safe.** The attempt id already made that true for grades.
  Undo needed the same: "undo the last one", resent after a lost reply, would
  have taken back two. It now names the attempt.
- **An undo follows its answer instead of deleting it.** A request that timed out
  looks the same as one that arrived, so an unsent answer may have been applied.
- **Only 400 and 410 drop an answer.** They mean the server can never apply it.
  404 does not count, because a proxy says it too. A 502 during a deploy waits
  like a lost connection, so a deploy no longer interrupts a sitting either.
- **A grade gives up after four seconds**, not ten. It now has somewhere to go.

### What it does not do

- **No waits on the buttons** for cards from the phone's pile. The wait depends on
  when the tap happens, and §24's rule is that the number is the one applied.
- **No "Moved up" in an offline summary.** The scheduler decides that, and it has
  not heard yet. The summary says so.
- **A card answered offline does not come due again until the server has heard.**
  A miss still returns at the end of its own sitting, but a card missed on the
  first day of two offline is not there on the second. Fixing it means running
  FSRS on the phone, which is the second copy §2 exists to avoid.
- **Practice needs a connection**, because it draws on the whole collection.

### How it was checked

There are no tests in this repository, so the compiled server and a real Chrome
were run through it on a scratch database: the server killed mid-session, a reply
lost after the grade had landed, an undo offline, a reload with no server, a 502
on the way back, and the clock moved to the next morning. Every answer arrived
once, in order, at the time it was tapped. Not checked: an iPhone.

### The app that would not reopen, 17 December

On the iPhone a sitting went on without a connection, but the app, once closed,
would not open again. workbox stores the app's own files when a worker installs,
and a worker installs once per release. So "Clear cached data and reload" threw
them away with nothing to put them back: the app was fine with a connection, and
did not open at all without one until the next release. Reproduced in Chrome.
Whether the button had been pressed on that phone is not known.

- **The worker checks for its files on every open** and fetches what is missing,
  all of it or none. Its listener has to come before workbox's, because answering
  a request stops the listeners after it.
- **A missing `/assets/` file is now a 404.** It used to be answered with
  `index.html` and a 200, which a worker installing across a deploy would have
  stored as the app's script.

The check on 16 December reloaded a page that was still open. This one closes the
browser and starts it again with no server, in Chrome and in WebKit.

---

## 26. The screens follow Kata Design

30 December 2026. What the app does is unchanged;
the wordmark, the paper, the vermilion and the stage colours are what makes it
onki and stayed. The rest follows Kata Design, the author's own design rules, which win
over any older note here about how things look.

- **Two voices.** What only names or counts something is a label: small, light,
  spaced capitals (section names, tabs, counters, stages, small links). What is
  read or pressed is set normally. The first pass removed the capitals and made
  the labels bigger and darker; the owner missed them, 31 December: everything
  spoke at the same volume, and Progress most of all. The labels are a little
  darker than they first were, to be readable.
- **Nothing due is a big, grey 0**, with the words under it. Words in its place
  did not say it as fast.
- **The three answers keep their colours**, and Undo its tint: each is a real
  choice, and the first pass had left only Remembered standing out.
- **Explanations left Settings, one line at most stays** under a setting whose
  effect its name does not tell ("About how many you do in one go, not a daily
  limit"). "How reviews work", at the end, explains the stages, the recall and
  the pause. The rest is in this file and in the code.
- **One width**, the sign-in and a session included. On a laptop the tabs are in
  the header.
- **The tab is in the address** (`#progress`), so a reload and Back find it. A
  session is not: its queue exists only on that screen.
- **An empty app asks for a deck** on Today and Progress, and offers the audio
  once the deck is in.
- **Settings' controls are Base UI** (`components/controls.tsx`): a number has a
  button on each side, because a step is one tap and a keyboard hides half the
  phone. They are a third of the app's script, so that screen loads by itself
  once Today is up; the worker stores it with the rest, so it opens offline.

---

## 27. Other people run it too

31 December 2026. Friends download onki and run it on their own computers.

- **One public repository, started again without the old history** (1 January
  2027). The first one held decks that are not ours to share and details of a
  server, and a later commit does not take those out. For a day there were two, a
  private one and a copy made from it, and every change would have needed both.
  Rewriting the old history was the alternative: one missed detail would have been
  public for good. So commits named in notes before that day are not here.
- **What is about one person or one server stays out**: decks, data, the work
  list, where a copy is hosted. `DEPLOY.md` says what onki needs from any host.
- **No password means this computer only.** The server listens on 127.0.0.1, and
  refuses a request that names another host, comes from another site's page, or
  was forwarded by a proxy. The address alone was not enough: any website open in
  the same browser can post to localhost, and a tunnel brings everybody in. A
  tunnel that hides every sign of being one would still pass.
- **A password is what opens it**, with no second switch to get wrong.
  `npm run set-password` keeps the hash in the database. `NODE_ENV=production`,
  which the image sets, does not start without one: a secret lost from the
  server's configuration stops onki instead of opening it.
- **The cookie's key has no default.** It was a sentence in the source, so
  whoever read the source could sign a cookie for any onki that had not set one.
  Now it is made up on first need. Production always set its own.
- **The day starts by the clock of whoever imports.** A shared deck carries its
  author's time zone. Still adopted once and then frozen.
- **Two decks are the same deck when they share a card.** The id and the name are
  not enough: everybody's Anki has a deck 1 called Default, and importing a
  second person's hid every card of the first's.
- **The introduction is asked for by an empty app**, not remembered per person,
  and its card can be turned and answered. Settings opens it again.
