'use strict';

/**
 * API smoke tests. Boots the real server against a throwaway SQLite file and
 * exercises the full CRUD path.
 *
 *   node --test
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 3456;
const BASE = 'http://127.0.0.1:' + PORT;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'echoscript-test-'));
let child;

async function waitForHealth(tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch (e) { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
}

test.before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DB_PATH: path.join(tmpDir, 'test.db') },
    stdio: 'ignore'
  });
  await waitForHealth();
});

test.after(() => {
  if (child) child.kill('SIGTERM');
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('health reports an empty database', async () => {
  const body = await (await fetch(BASE + '/api/health')).json();
  assert.equal(body.ok, true);
  assert.equal(body.store, 'sqlite');
  assert.equal(body.count, 0);
});

test('create, read, update, search and delete a transcript', async () => {
  const created = await fetch(BASE + '/api/transcripts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Demo', text: 'नमस्ते this is a test', lang: 'hi-IN', durationMs: 4200 })
  });
  assert.equal(created.status, 201);
  const { transcript } = await created.json();
  assert.ok(transcript.id);
  assert.equal(transcript.durationMs, 4200);

  const one = await (await fetch(BASE + '/api/transcripts/' + transcript.id)).json();
  assert.equal(one.transcript.title, 'Demo');

  const updated = await fetch(BASE + '/api/transcripts/' + transcript.id, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Demo renamed' })
  });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).transcript.title, 'Demo renamed');

  const found = await (await fetch(BASE + '/api/transcripts?q=renamed')).json();
  assert.equal(found.count, 1);

  const del = await fetch(BASE + '/api/transcripts/' + transcript.id, { method: 'DELETE' });
  assert.equal(del.status, 200);

  const after = await (await fetch(BASE + '/api/transcripts')).json();
  assert.equal(after.count, 0);
});

test('rejects empty text and unknown ids', async () => {
  const bad = await fetch(BASE + '/api/transcripts', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'no text' })
  });
  assert.equal(bad.status, 400);

  const missing = await fetch(BASE + '/api/transcripts/does-not-exist');
  assert.equal(missing.status, 404);
});
