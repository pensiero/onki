# onki

Flashcards with a schedule: onki shows you a card again shortly before you would
forget it. Decks come from [Anki](https://apps.ankiweb.net), a free program for
computers. onki reads the cards and keeps its own schedule, so nothing changes
in your Anki.

It is made for one person: each copy of onki holds one collection.

## Start it on your computer

You need [Node.js](https://nodejs.org) 22 or newer. In a terminal, in this folder:

```bash
npm install
npm start
```

Then open <http://localhost:8080>. A short introduction shows how it works and
helps you add your first deck. The next time, `npm start` is enough; Ctrl-C stops it.

There is no password, because only your computer can open it: other devices and
other websites are refused. Before you put a tunnel or a proxy in front of it,
set a password, as below.

## Get a deck

1. Install Anki on a computer. Make a deck in it, or download one from
   [AnkiWeb](https://ankiweb.net/shared/decks) and open it there.
2. In Anki choose File, then Export. Tick "Include media" for the audio, and
   untick "Support older Anki versions".
3. Add the `.apkg` file in onki.

onki shows text and plays sound. It does not show pictures: a card whose
question is only a picture is left out, and the import says how many were. Decks
with gaps to fill (cloze), typed answers or conditional cards are refused.

## Open it from your phone or another computer

Set a password first. Until there is one, onki answers only its own computer.

```bash
npm run set-password
```

Start onki again. Devices on the same network can now open
`http://<your computer's address>:8080` and sign in. Do this only on a network
you trust: without HTTPS the password travels unencrypted. Working offline and
the home screen app need HTTPS too, so they come with a server.

Forgotten it? Run the same command again. It signs every device out.

## On a server

A server is open to everyone, so there onki does not start without a password.
Choose a long one that you use nowhere else.

```bash
docker build -t onki .
docker run --rm -it -v onki-data:/data onki node server/dist/server/src/set-password.js
docker run -d --name onki --restart unless-stopped \
  -p 127.0.0.1:8080:8080 -v onki-data:/data onki
```

Then put HTTPS in front of port 8080, with [Caddy](https://caddyserver.com) or
whatever your server already uses. It is not optional: browsers do not keep the
sign-in without it. Leave `127.0.0.1` in the command, so that the only way in is
through HTTPS.

## Your data

Everything is in `server/data`: your progress, the cards and the audio. To back
it up, stop onki and copy that folder. Whoever has a copy has your collection, so
treat it as private. With Docker it is the `onki-data` volume.

To update onki, get the new version of this folder and keep `server/data`, then:

```bash
npm install
npm start
```

## Settings outside the app

All optional.

| Variable | Purpose |
|---|---|
| `PORT` | The port, 8080 if not set. |
| `ONKI_DATA_DIR` | Where the data is kept, `server/data` if not set. |
| `ONKI_PASSWORD_HASH` | The password's hash, instead of `npm run set-password`. Made by `npm run hash-password --workspace=server -- "<password>"`. |
| `ONKI_SESSION_SECRET` | Signs the sign-in cookie. Made up and kept with the data if not set. |
| `ONKI_INTERNAL_TOKEN` | Opens `/internal/notify` and `/internal/snapshot` to a scheduled job that sends it as `x-onki-token`. |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | Web Push keys for the daily reminder, which `/internal/notify` sends. Without them the reminder is not offered. |

## Changing it

```
shared/   types, and how a session is put together, used by both sides
server/   Fastify and SQLite: the API, the importer, the scheduler
web/      React and Vite
```

`npm run dev` runs both with hot reload, on <http://localhost:5173>.
`npm run import -- <file.apkg>` adds a deck without the app. `npm run build`
checks the types and builds both.

`CLAUDE.md` has the rules that are easy to break without noticing, `DECISIONS.md`
why things are as they are, and `DEPLOY.md` how a release is built and checked.
