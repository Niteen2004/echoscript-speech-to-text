#!/usr/bin/env node
/**
 * EchoScript — real-time multilingual speech-to-text
 *
 * Zero-dependency Node server:
 *   - serves the static front end from ./public
 *   - REST API over SQLite (node:sqlite, built into Node 22+) for transcripts
 *
 * Endpoints
 *   GET    /api/health
 *   GET    /api/transcripts?q=search
 *   POST   /api/transcripts           {title, text, lang, durationMs}
 *   GET    /api/transcripts/:id
 *   PUT    /api/transcripts/:id       {title?, text?, lang?}
 *   DELETE /api/transcripts/:id
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data', 'echoscript.db');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_BODY = 2 * 1024 * 1024; // 2 MB of JSON is plenty for a transcript

/* ------------------------------------------------------------------ */
/* Database                                                            */
/* ------------------------------------------------------------------ */
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS transcripts (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    text        TEXT NOT NULL,
    lang        TEXT NOT NULL DEFAULT 'hi-IN',
    duration_ms INTEGER NOT NULL DEFAULT 0,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_transcripts_created_at
    ON transcripts (created_at DESC);

  -- Full-text index over title and text, kept in sync by triggers.
  CREATE VIRTUAL TABLE IF NOT EXISTS transcripts_fts
    USING fts5 (title, text, content='transcripts', content_rowid='rowid');

  CREATE TRIGGER IF NOT EXISTS transcripts_ai AFTER INSERT ON transcripts BEGIN
    INSERT INTO transcripts_fts (rowid, title, text) VALUES (new.rowid, new.title, new.text);
  END;
  CREATE TRIGGER IF NOT EXISTS transcripts_ad AFTER DELETE ON transcripts BEGIN
    INSERT INTO transcripts_fts (transcripts_fts, rowid, title, text)
      VALUES ('delete', old.rowid, old.title, old.text);
  END;
  CREATE TRIGGER IF NOT EXISTS transcripts_au AFTER UPDATE ON transcripts BEGIN
    INSERT INTO transcripts_fts (transcripts_fts, rowid, title, text)
      VALUES ('delete', old.rowid, old.title, old.text);
    INSERT INTO transcripts_fts (rowid, title, text) VALUES (new.rowid, new.title, new.text);
  END;
`);

// Heal the index for rows written before it existed (cheap at this size).
db.exec("INSERT INTO transcripts_fts (transcripts_fts) VALUES ('rebuild')");

const q = {
  all: db.prepare('SELECT * FROM transcripts ORDER BY created_at DESC'),
  page: db.prepare('SELECT * FROM transcripts ORDER BY created_at DESC LIMIT ? OFFSET ?'),
  count: db.prepare('SELECT COUNT(*) AS n FROM transcripts'),
  search: db.prepare(`SELECT * FROM transcripts
                      WHERE title LIKE ? OR text LIKE ?
                      ORDER BY created_at DESC`),
  searchFts: db.prepare(`SELECT t.* FROM transcripts_fts
                         JOIN transcripts t ON t.rowid = transcripts_fts.rowid
                         WHERE transcripts_fts MATCH ?
                         ORDER BY bm25(transcripts_fts), t.created_at DESC`),
  one: db.prepare('SELECT * FROM transcripts WHERE id = ?'),
  insert: db.prepare(`INSERT INTO transcripts
                      (id, title, text, lang, duration_ms, created_at, updated_at)
                      VALUES (?, ?, ?, ?, ?, ?, ?)`),
  update: db.prepare(`UPDATE transcripts
                      SET title = ?, text = ?, lang = ?, duration_ms = ?, updated_at = ?
                      WHERE id = ?`),
  remove: db.prepare('DELETE FROM transcripts WHERE id = ?')
};

const toJson = (row) => ({
  id: row.id,
  title: row.title,
  text: row.text,
  lang: row.lang,
  durationMs: row.duration_ms,
  createdAt: row.created_at,
  updatedAt: row.updated_at
});

/* ------------------------------------------------------------------ */
/* HTTP helpers                                                        */
/* ------------------------------------------------------------------ */
function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store'
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('payload too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json'
};

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.replace(/^\/+/, ''));
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('not found');
      return;
    }
    res.writeHead(200, {
      'content-type': TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'content-length': data.length,
      'cache-control': 'no-cache'
    });
    res.end(data);
  });
}

/**
 * Turn free text into a safe FTS5 phrase query: every token quoted, so a stray
 * quote or operator in the user's search cannot break the statement.
 */
function ftsQuery(term) {
  return term
    .split(/\s+/)
    .filter(Boolean)
    .map((token) => '"' + token.replace(/"/g, '""') + '"')
    .join(' ');
}

function searchTranscripts(term) {
  try {
    const match = ftsQuery(term);
    if (match) return q.searchFts.all(match);
  } catch (e) {
    // Fall back to the substring scan rather than failing the request.
  }
  return q.search.all('%' + term + '%', '%' + term + '%');
}

/** Parse a query-string integer, falling back and clamping to a safe range. */
function clampInt(raw, fallback, min, max) {
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function clean(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */
async function handleApi(req, res, pathname) {
  const parts = pathname.split('/').filter(Boolean); // ['api', 'transcripts', id?]

  if (parts[1] === 'health') {
    const row = db.prepare('SELECT COUNT(*) AS n FROM transcripts').get();
    return sendJson(res, 200, { ok: true, store: 'sqlite', db: DB_PATH, count: row.n, uptime: process.uptime() });
  }

  if (parts[1] !== 'transcripts') return sendJson(res, 404, { error: 'not found' });

  const id = parts[2];

  if (!id) {
    if (req.method === 'GET') {
      const params = new URL(req.url, 'http://x').searchParams;
      const term = (params.get('q') || '').trim();

      // A search returns every match; the unfiltered list is paged, so the
      // dashboard never has to load a thousand transcripts at once.
      if (term) {
        const rows = searchTranscripts(term);
        return sendJson(res, 200, {
          count: rows.length, total: rows.length, limit: null, offset: 0,
          transcripts: rows.map(toJson)
        });
      }

      const limit = clampInt(params.get('limit'), 50, 1, 200);
      const offset = clampInt(params.get('offset'), 0, 0, 1000000);
      const rows = q.page.all(limit, offset);
      const total = q.count.get().n;
      return sendJson(res, 200, { count: rows.length, total, limit, offset, transcripts: rows.map(toJson) });
    }

    if (req.method === 'POST') {
      const body = await readJson(req);
      const text = clean(body.text, 200000);
      if (!text) return sendJson(res, 400, { error: 'text is required' });
      const now = new Date().toISOString();
      const row = {
        id: crypto.randomUUID(),
        title: clean(body.title, 200) || 'Untitled session',
        text,
        lang: clean(body.lang, 20) || 'hi-IN',
        duration_ms: Number.isFinite(Number(body.durationMs)) ? Math.max(0, Math.round(Number(body.durationMs))) : 0,
        created_at: now,
        updated_at: now
      };
      q.insert.run(row.id, row.title, row.text, row.lang, row.duration_ms, row.created_at, row.updated_at);
      return sendJson(res, 201, { transcript: toJson(row) });
    }

    res.writeHead(405, { allow: 'GET, POST' }).end();
    return;
  }

  const existing = q.one.get(id);
  if (!existing) return sendJson(res, 404, { error: 'transcript not found' });

  if (req.method === 'GET') return sendJson(res, 200, { transcript: toJson(existing) });

  if (req.method === 'PUT' || req.method === 'PATCH') {
    const body = await readJson(req);
    const title = body.title === undefined ? existing.title : clean(body.title, 200) || 'Untitled session';
    const text = body.text === undefined ? existing.text : clean(body.text, 200000);
    if (!text) return sendJson(res, 400, { error: 'text cannot be empty' });
    const lang = body.lang === undefined ? existing.lang : clean(body.lang, 20) || existing.lang;
    const duration = body.durationMs === undefined
      ? existing.duration_ms
      : (Number.isFinite(Number(body.durationMs)) ? Math.max(0, Math.round(Number(body.durationMs))) : existing.duration_ms);
    const updatedAt = new Date().toISOString();
    q.update.run(title, text, lang, duration, updatedAt, id);
    return sendJson(res, 200, { transcript: toJson(q.one.get(id)) });
  }

  if (req.method === 'DELETE') {
    q.remove.run(id);
    return sendJson(res, 200, { deleted: true, id });
  }

  res.writeHead(405, { allow: 'GET, PUT, DELETE' }).end();
}

/* ------------------------------------------------------------------ */
/* Server                                                              */
/* ------------------------------------------------------------------ */
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;

  if (pathname.startsWith('/api/')) {
    handleApi(req, res, pathname).catch((err) => {
      sendJson(res, err.status || 500, { error: err.message || 'server error' });
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405).end();
    return;
  }

  serveStatic(req, res, pathname);
});

server.listen(PORT, HOST, () => {
  console.log('EchoScript listening on http://' + HOST + ':' + PORT);
  console.log('SQLite database: ' + DB_PATH);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    server.close(() => {
      try { db.close(); } catch (e) { /* ignore */ }
      process.exit(0);
    });
  });
}
