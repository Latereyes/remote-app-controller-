'use strict';
// Server locale di PC Remoto contro un agent e un relay finti.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer, createStore, normalizeUrl } = require('../pc-remoto.cjs');

const seen = [];
let agent, relay, local, port, dir, store;

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

function fakeAgent() {
  return http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    seen.push({ who: 'agent', method: req.method, url: req.url, auth: req.headers.authorization, body });
    const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/api/health') return json(200, { ok: true, mode: 'server' });
    if (req.url === '/api/auth/login') {
      const b = JSON.parse(body);
      if (b.password !== 'segreta') return json(401, { error: 'nome o password sbagliati' });
      return json(200, { token: 'sessione-1', user: { name: b.name, role: 'admin', apps: null, relay: { url: 'telefono:8765', token: 'relay-token-123456' } } });
    }
    if (req.url === '/api/apps') {
      if (req.headers.authorization === 'Bearer scaduto') return json(401, { error: 'sessione scaduta' });
      return json(200, [{ id: 'ollama', name: 'Ollama', state: 'running' }]);
    }
    json(404, { error: 'rotta sconosciuta' });
  });
}

function fakeRelay() {
  return http.createServer(async (req, res) => {
    seen.push({ who: 'relay', method: req.method, url: req.url, auth: req.headers.authorization });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, sent: true }));
  });
}

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-remoto-'));
  agent = fakeAgent();
  relay = fakeRelay();
  const agentPort = await listen(agent);
  const relayPort = await listen(relay);
  store = createStore(dir);
  store.save({ agentUrl: `http://127.0.0.1:${agentPort}` });
  // La porta del server locale serve prima di crearlo (controllo dell'host): ne prendo una libera
  const probe = http.createServer();
  port = await listen(probe);
  await new Promise((r) => probe.close(r));
  local = createServer({ store, port, log: () => {} });
  await new Promise((r) => local.listen(port, '127.0.0.1', r));
  store.save({ relayUrlForTest: `http://127.0.0.1:${relayPort}` });
});

after(() => {
  agent.close(); relay.close(); local.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const H = { 'x-pc-remoto': '1' };
async function req(p, { method = 'GET', body, headers = H } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method, headers: { ...headers, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json().catch(() => null), type: r.headers.get('content-type') };
}

test('normalizeUrl aggiunge http:// e toglie la barra finale', () => {
  assert.equal(normalizeUrl(' pc-casa:7070/ '), 'http://pc-casa:7070');
  assert.equal(normalizeUrl('https://x.ts.net/'), 'https://x.ts.net');
  assert.equal(normalizeUrl(''), '');
});

test('la pagina si apre senza intestazioni, le API no', async () => {
  const r = await fetch(`http://127.0.0.1:${port}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /PC Remoto/);
  assert.equal((await req('/local/settings', { headers: {} })).status, 403);
  assert.equal((await req('/api/health', { headers: {} })).status, 403);
});

test('un altro sito non può usare il server (origine e host)', async () => {
  assert.equal((await req('/local/settings', { headers: { ...H, origin: 'http://evil.example' } })).status, 403);
  const r = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port, path: '/local/settings', headers: { ...H, host: `evil.example:${port}` } }, (res) => resolve(res.statusCode));
  });
  assert.equal(r, 403);
});

test('le impostazioni non mostrano mai i token', async () => {
  const r = await req('/local/settings', { method: 'POST', body: { relayToken: 'abcdefghijklmnopq', agentToken: 'tok' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.hasRelayToken, true);
  assert.equal(r.json.hasAgentToken, true);
  assert.ok(!JSON.stringify(r.json).includes('abcdefghijklmnopq'));
  // Token vuoto = resta quello di prima; "-" lo cancella
  await req('/local/settings', { method: 'POST', body: { relayToken: '' } });
  assert.equal(store.get().relayToken, 'abcdefghijklmnopq');
  await req('/local/settings', { method: 'POST', body: { relayToken: '-' } });
  assert.equal(store.get().relayToken, '');
});

test('accesso: password sbagliata non salva niente', async () => {
  const r = await req('/local/login', { method: 'POST', body: { name: 'Andrea', password: 'no' } });
  assert.equal(r.status, 401);
  assert.equal(r.json.error, 'nome o password sbagliati');
  assert.equal(store.get().sessionToken, '');
});

test('accesso: il token resta nel server locale e va all\'agent; il relay arriva dall\'agent', async () => {
  const r = await req('/local/login', { method: 'POST', body: { name: 'Andrea', password: 'segreta' } });
  assert.equal(r.status, 200);
  assert.equal(r.json.settings.loggedIn, true);
  assert.equal(r.json.settings.role, 'admin');
  assert.ok(!JSON.stringify(r.json).includes('sessione-1'));
  assert.equal(store.get().relayUrl, 'http://telefono:8765');
  assert.equal(store.get().relayToken, 'relay-token-123456');

  const apps = await req('/api/apps');
  assert.equal(apps.status, 200);
  assert.equal(apps.json[0].id, 'ollama');
  assert.equal(seen.at(-1).auth, 'Bearer sessione-1');
});

test('Accendi: POST /wake al relay con il suo token', async () => {
  store.save({ relayUrl: store.get().relayUrlForTest, relayToken: 'relay-token-123456' });
  const r = await req('/local/wake', { method: 'POST', body: {} });
  assert.equal(r.status, 200);
  const last = seen.filter((s) => s.who === 'relay').at(-1);
  assert.equal(last.url, '/wake');
  assert.equal(last.method, 'POST');
  assert.equal(last.auth, 'Bearer relay-token-123456');
});

test('sessione scaduta (401): l\'accesso salvato si cancella', async () => {
  store.save({ sessionToken: 'scaduto', role: 'admin' });
  const r = await req('/api/apps');
  assert.equal(r.status, 401);
  assert.equal(store.get().sessionToken, '');
  assert.equal((await req('/local/settings')).json.loggedIn, false);
});

test('PC spento: 502 con offline', async () => {
  const saved = store.get().agentUrl;
  store.save({ agentUrl: 'http://127.0.0.1:9' });
  const r = await req('/api/health');
  assert.equal(r.status, 502);
  assert.equal(r.json.offline, true);
  store.save({ agentUrl: saved });
});

test('cambiare PC chiude l\'accesso', async () => {
  store.save({ sessionToken: 'x', role: 'admin' });
  const r = await req('/local/settings', { method: 'POST', body: { agentUrl: 'altro-pc:7070' } });
  assert.equal(r.json.agentUrl, 'http://altro-pc:7070');
  assert.equal(r.json.loggedIn, false);
});

test('le impostazioni sono salvate su file', () => {
  const again = createStore(dir).get();
  assert.equal(again.agentUrl, 'http://altro-pc:7070');
});
