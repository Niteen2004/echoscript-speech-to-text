# EchoScript — real-time multilingual speech to text

A "Speech to Text" web service: speak into the browser and the words appear live, in
Hindi, English, or a mix of both. Every session is stored in a SQLite database and
shows up in a transcript dashboard with full CRUD (create, read, update, delete).

![EchoScript dashboard](docs/screenshot.png)

Built for the Procucev assignment (Assignment 1: Real-time Transcription).

**Live demo:** https://niteen2004.github.io/echoscript-speech-to-text/
**Repository:** https://github.com/Niteen2004/echoscript-speech-to-text
**Stack:** Node.js (zero runtime dependencies) · SQLite · Web Speech API · plain HTML/CSS/JS

---

## What it does

- **Real-time transcription.** The browser's speech engine streams interim results
  while you speak and commits final sentences as you pause. Text appears word by word,
  not after the recording ends.
- **Multilingual, including code-mixing.** 13 language modes (Hindi, English India/US/UK,
  Bengali, Tamil, Telugu, Marathi, Gujarati, Kannada, Malayalam, Punjabi, Urdu).
  `hi-IN` handles a Hindi + English mix the way people actually speak.
- **Database persistence.** Each session is a row in SQLite: id, title, text, language,
  duration, created/updated timestamps.
- **Dashboard with CRUD.** Transcript history with word counts, search, sort, open,
  edit (title + text), copy, download as `.txt`, export everything as one JSON file,
  read aloud (TTS), delete.
- **Auto-save.** Stopping the microphone saves the session automatically (toggleable).
- **Two deployment modes.** The same front end runs against the Node API, or - on a
  static host with no backend - falls back to IndexedDB in the browser, so the demo
  never breaks.

## Architecture

```
 Browser (public/index.html + app.js)
 ├── Web Speech API  ── live interim + final transcript ──► live panel
 ├── TTS (speechSynthesis) ── read a transcript aloud
 └── storage layer
       ├── mode "server": fetch → Node HTTP API → SQLite  (default)
       └── mode "local":  IndexedDB                        (static hosts)

 Node server (server.js, no npm dependencies)
 ├── static file server for ./public
 └── REST API /api/transcripts → SQLite (node:sqlite, WAL mode)
```

## Run locally

```bash
git clone <this repo>
cd echoscript
npm start            # or: node server.js
# open http://localhost:3000 in Chrome or Edge
```

Requires Node.js 22.5+ (for the built-in `node:sqlite` module). No `npm install` needed:
there are no dependencies.

Environment variables:

| Variable  | Default             | Purpose                        |
|-----------|---------------------|--------------------------------|
| `PORT`    | `3000`              | HTTP port                      |
| `HOST`    | `0.0.0.0`           | bind address                   |
| `DB_PATH` | `./data/echoscript.db` | SQLite file location        |

Run the API smoke tests:

```bash
npm test
```

## API

| Method | Path                  | Description                                  |
|--------|-----------------------|----------------------------------------------|
| GET    | `/api/health`         | health + row count                           |
| GET    | `/api/transcripts`    | list a page (`?limit=&offset=`, `?q=` for FTS5 search) |
| POST   | `/api/transcripts`    | create `{title, text, lang, durationMs}`     |
| GET    | `/api/transcripts/:id`| read one                                     |
| PUT    | `/api/transcripts/:id`| update `{title?, text?, lang?}`              |
| DELETE | `/api/transcripts/:id`| delete                                       |

Example:

```bash
curl -X POST localhost:3000/api/transcripts \
  -H 'content-type: application/json' \
  -d '{"title":"Demo","text":"नमस्ते, this is a test","lang":"hi-IN","durationMs":4200}'
```

## Database

```sql
Search runs against a SQLite FTS5 index (`transcripts_fts`), kept in sync by
triggers and falling back to a `LIKE` scan if the query cannot be parsed.

```sql
CREATE TABLE transcripts (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  text        TEXT NOT NULL,
  lang        TEXT NOT NULL DEFAULT 'hi-IN',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
```

## Deployment

**Static build (no backend) - GitHub Pages, Netlify, Cloudflare Pages, any static host**

```bash
npm run build:static     # writes a self-contained docs/index.html
```

GitHub Pages serves it straight from the repository: Settings -> Pages -> Source
"Deploy from a branch", branch `main`, folder `/docs`. The live demo link for this
project is that build. The front end detects the missing API and stores transcripts in
IndexedDB, so the dashboard keeps working with no server.

**Full stack (Node + SQLite) - Render, Railway, Fly.io, a VPS, or Docker**

```bash
docker build -t echoscript .
docker run -p 3000:3000 -v echoscript-data:/app/data echoscript
```

On a PaaS, set the start command to `npm start`. Mount a persistent volume at `/app/data`
so the SQLite file survives restarts.

## Notes and limitations

- Live capture uses the browser's speech engine, so it needs **Chrome or Edge**
  (desktop or Android). Firefox has no `SpeechRecognition`; the dashboard still works
  there, and the page says so.
- The Web Speech API streams audio to the browser vendor's speech service. A fully
  self-hosted model would swap the recognizer for a server-side stream (see below);
  the storage and dashboard layers stay the same.
- Static hosting keeps transcripts in the visitor's own browser (IndexedDB), which is
  per-device. The Node build is the one with a shared SQLite database.
- Partial by design, as the assignment allows. Working end to end: capture, live
  transcript, persistence, dashboard CRUD, TTS, export.

## Possible next steps

- Server-side streaming recognizer (e.g. a Gemini Live / Whisper adapter behind a
  WebSocket) so the app is not tied to Chrome's engine, with the same API and dashboard.
- Auth + per-user transcripts, pagination, and a full-text index on SQLite FTS5.
- Speaker diarization and per-segment timestamps.

## License

MIT
