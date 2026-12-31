# Deploying onki

How to build onki, check the build, and what it needs from whatever runs it.
Where it runs is not here on purpose: that belongs to the host. To just run it on
your own computer or a small server, `README.md` is enough.

## What it needs

| | |
|---|---|
| Image | One container: the API, the app and the audio files come from the same process |
| Port | 8080, plain HTTP. HTTPS in front is required: browsers keep neither the sign-in nor the offline cards without it |
| Health check | `GET /api/health` → `{"ok":true}` |
| Runs as | uid 1000, read-only root filesystem, `/tmp` writable |
| Storage | `/data`: `onki.db` (SQLite), `media/` (the audio, named by its SHA-1), `snapshot/` (copies for backup). Tens of MB |
| Copies | **One.** Two would be two processes writing one SQLite file. So the old one stops before the new one starts, and a release is a few seconds of outage |
| Backup | `POST /internal/snapshot` writes `snapshot/onki-snapshot.db` and answers `"ok":true` only once that copy opens and passes its integrity check. Save it and `media/`. Never copy `onki.db` while onki runs: a copy taken mid-write restores as garbage |
| Calls out to | The browsers' push services, for the reminder. Nothing else |
| Scheduled calls | `POST /internal/notify`, once a day a few hours after the day rolls over. onki decides whether anything is due and sends one notification or none. It expires after **four hours**, because a stale count is worse than none, so the time of this call is the time it is useful |

`/internal/*` wants the token in an `x-onki-token` header and answers **404**, not
401, without it.

### Settings and secrets

The names are in `README.md`, "Settings outside the app". What changing one does:

| Name | Changing it |
|---|---|
| `ONKI_PASSWORD_HASH` | Changes the password |
| `ONKI_SESSION_SECRET` | Signs every device out |
| `ONKI_INTERNAL_TOKEN` | Whatever makes the scheduled calls needs the new one too |
| `VAPID_*` | Drops every notification subscription; a phone subscribes again when the app is next opened |

## Build

The compiler runs inside the image build, so find its errors in ten seconds first:

```bash
npm run build
```

Raise `version` in the root `package.json`, and use it as the tag. A new tag for
every build:

```bash
docker buildx build --pull --no-cache --platform linux/amd64 -t <image>:<version> --load .
```

`--pull --no-cache` is what makes the `apt-get upgrade` in the `Dockerfile` mean
anything: Docker caches that step by its text, which never changes, and once
shipped two holes that had a fix. The app is baked into the image, so one line of
CSS needs the same build.

## Check the image

Run the thing you are about to ship. `tsx` is lenient about module formats and
the compiled server is not, so only the artifact shows whether it starts:

```bash
mkdir -p /tmp/onki-smoke && chmod 777 /tmp/onki-smoke
docker run --rm -p 8100:8080 --read-only --tmpfs /tmp --user 1000:1000 \
  -e ONKI_PASSWORD_HASH="$(npm run -s hash-password --workspace=server -- throwaway)" \
  -e ONKI_SESSION_SECRET=smoke -e ONKI_INTERNAL_TOKEN=smoke \
  -v /tmp/onki-smoke:/data <image>:<version>
curl -s localhost:8100/api/health                                        # {"ok":true}
curl -s -o /dev/null -w '%{http_code}\n' localhost:8100/api/home         # 401
```

- `/data` is always a throwaway: never the real one, never `server/data`.
- **A dependency moved:** import a deck too. The importer leans on the corners of
  the database driver, and a major version once broke it and nothing else.
- **The schema changed:** use a copy of the real database, made from a snapshot,
  so the migration meets the real data here first.

Then scan it:

```bash
scripts/scan.sh <image>:<version>
```

It stops on anything that has a fix: take the fix and build again. What it lists
without stopping should match the table in `DECISIONS.md` §23; a name that is not
there is new, and wants reading.

## After it is live

- The version you built is the one running.
- `/api/home` answers 401 without signing in.
- On the phone: the app opens, and the first card after coming back to it has
  sound. Desktop browsers hide both of the ways that breaks (`CLAUDE.md`, 2).

## Upgrading and going back

The database is migrated when the new version starts, and **there is no way
back** in the code. Take a snapshot before a release that changes the schema.

Schema changes only ever add (`CLAUDE.md`, 8), so an older version can start on a
newer database. Going back does not take the data back.

Changing the *number* of `learningSteps` in `server/src/config.ts` also reaches
stored data: cards hold an index into that ladder. `toFsrsCard` clamps it on
read, which makes a shorter ladder safe, and going back safe too.

## When something is wrong

| Symptom | Cause | Fix |
|---|---|---|
| It exits at once, asking for a password | In production onki does not start without one | `ONKI_PASSWORD_HASH`, or `set-password` (`README.md`) |
| `EACCES`, or a read-only file system error | It wrote outside `/data` and `/tmp` | Fix the code; the container is right |
| Sign-in works and is forgotten at once | No HTTPS in front | Put it there |
| No reminder arrives on an iPhone | iOS only sends them to an app added to the Home Screen, after a real tap on the button | Add it, and turn the reminder on again |

## Not a deploy

- **Adding a deck**, new cards a day, session length, the hour a day starts,
  pausing a deck: in the app, under Settings.
- The constants in `server/src/config.ts` are a release, on purpose: they are
  decisions to take once, not dials.
