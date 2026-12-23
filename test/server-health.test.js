const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

test('health returns 503 while WhatsApp is unavailable and 200 after recovery', (t) => {
  const originalLoad = Module._load;
  const routes = {};
  const whatsapp = { connected: false, lastDisconnectCode: 405 };
  Module._load = function(request, parent, isMain) {
    if (request === 'express') return () => ({ get(route, handler) { routes[route] = handler; }, listen() {} });
    if (request === './bot') return { getConnectionStatus: () => ({ ...whatsapp }) };
    return originalLoad.call(this, request, parent, isMain);
  };
  const modulePath = require.resolve('../dist/server.js');
  t.after(() => { Module._load = originalLoad; delete require.cache[modulePath]; });
  require(modulePath).createServer(0);
  for (const connected of [false, true, false]) {
    whatsapp.connected = connected;
    let status = 200;
    let body;
    const response = { status(code) { status = code; return this; }, json(value) { body = value; } };
    routes['/health']({}, response);
    assert.equal(status, connected ? 200 : 503);
    assert.equal(body.status, connected ? 'ok' : 'offline');
    assert.equal(body.whatsapp.connected, connected);
    assert.equal(Object.hasOwn(body, 'suggestions'), false);
    assert.equal(Object.hasOwn(body, 'locked'), false);
  }
});

test('private manual poll route reports sent, expired, busy and uncertain outcomes honestly', async (t) => {
  const original = Module._load; const routes = {}; let outcome;
  Module._load = function(request, parent, isMain) {
    if (request === 'express') return () => ({ get(route, handler) { routes[route] = handler; }, listen() {} });
    if (request === './services/scheduler') return { getScheduler: () => ({ async triggerPoll() { return outcome; } }) };
    return original.call(this, request, parent, isMain);
  };
  const modulePath = require.resolve('../dist/server.js'); delete require.cache[modulePath];
  t.after(() => { Module._load = original; delete require.cache[modulePath]; });
  require(modulePath).createServer(0);
  for (const [result, expected] of [['sent', 200], ['already-sent', 200], ['expired', 200], ['in-progress', 409], ['uncertain', 409]]) {
    outcome = result; let status; let body;
    await routes['/trigger-poll']({}, { status(code) { status = code; return this; }, json(value) { body = value; } });
    assert.equal(status, expected); assert.equal(body.status, result === 'sent' ? 'ok' : result);
  }
});
