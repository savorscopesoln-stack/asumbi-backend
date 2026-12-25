const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const backend = path.join(__dirname, '..');
const frontend = path.join(backend, '..', 'frontend');

function originCallback() {
  const source = fs.readFileSync(path.join(backend, 'server.js'), 'utf8');
  const match = source.match(/origin:\s*\(origin, callback\) => \{([\s\S]*?)\n  \},\n  methods:/);
  assert.ok(match, 'server.js contains the inline CORS origin callback');
  const allowedOrigins = ['http://localhost:5173'];
  const hardcoded = ['https://www.doravocore.co.ke', 'https://doravocore.co.ke', 'https://www.doravo.co.ke', 'https://doravo.co.ke'];
  return new Function('allowedOrigins', 'HARDCODED_PRODUCTION_ORIGINS', `return (origin, callback) => {${match[1]}\n};`)(allowedOrigins, hardcoded);
}

function decide(origin) {
  return new Promise((resolve, reject) => originCallback()(origin, (err, allowed) => err ? reject(err) : resolve(allowed)));
}

test('CORS allows configured Doravo origins and denies others without throwing', async () => {
  assert.equal(await decide(undefined), true);
  assert.equal(await decide('https://www.doravo.co.ke'), true);
  assert.equal(await decide('http://localhost:5173'), true);
  assert.equal(await decide('https://example.invalid'), false);
  assert.equal(await decide('null'), false);
  assert.equal(await decide('https://www.doravo.co.ke.example.invalid'), false);
});

test('disallowed browser origins do not turn into HTTP 500', async () => {
  const express = require('express');
  const cors = require('cors');
  const app = express();
  app.use(cors({ origin: originCallback(), credentials: true }));
  app.options('*', cors({ origin: originCallback(), credentials: true }));
  app.get('/probe', (_req, res) => res.json({ ok: true }));
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    const url = `http://127.0.0.1:${server.address().port}/probe`;
    const response = await fetch(url, { headers: { origin: 'https://example.invalid' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('access-control-allow-origin'), null);
    const preflight = await fetch(url, { method: 'OPTIONS', headers: { origin: 'https://example.invalid', 'access-control-request-method': 'GET' } });
    assert.ok(preflight.status < 500);
    assert.equal(preflight.headers.get('access-control-allow-origin'), null);
  } finally { server.close(); }
});

test('Vercel adds clickjacking and browser hardening headers to all frontend paths', () => {
  const config = JSON.parse(fs.readFileSync(path.join(frontend, 'vercel.json'), 'utf8'));
  const rule = config.headers.find((entry) => entry.source === '/(.*)');
  assert.ok(rule, 'global header rule exists');
  const headers = Object.fromEntries(rule.headers.map((h) => [h.key.toLowerCase(), h.value]));
  assert.match(headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['referrer-policy'], 'strict-origin-when-cross-origin');
});
