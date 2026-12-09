const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');

function setup(t) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const requests = [];
  const acknowledgements = [];
  const errors = [];
  const socket = {
    ws: new EventEmitter(),
    ev: new EventEmitter(),
    async sendNode(node) { requests.push(node); },
    async sendMessageAck(node) { acknowledgements.push(node.attrs.id); },
  };
  t.mock.method(console, 'error', (...args) => errors.push(args.join(' ')));
  require('../dist/services/offline-catch-up.js').startOfflineCatchUp(socket);
  t.after(() => socket.ev.emit('connection.update', { connection: 'close' }));
  return { socket, requests, acknowledgements, errors };
}
const preview = { tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: '250' } }] };
const batch = { tag: 'ib', attrs: {}, content: [{ tag: 'offline_batch', attrs: { count: '100' } }] };
const flush = () => new Promise(resolve => setImmediate(resolve));

test('requests subsequent batches after every 100 offline stanzas', (t) => {
  const h = setup(t);
  h.socket.ws.emit('CB:ib,,offline_preview', preview);
  assert.equal(h.requests.length, 0, 'Baileys already requests the first batch');
  for (let i = 0; i < 250; i++) h.socket.ws.emit('frame', { tag: 'notification', attrs: { offline: '0' } });
  assert.deepEqual(h.requests, [batch, batch]);
});

test('retries catch-up periodically when fewer than 100 stanzas arrive', (t) => {
  const h = setup(t);
  t.mock.timers.tick(10000);
  assert.equal(h.requests.length, 0, 'must wait for offline preview');
  h.socket.ws.emit('CB:ib,,offline_preview', preview);
  t.mock.timers.tick(10000);
  assert.deepEqual(h.requests, [batch]);
  h.socket.ws.emit('CB:ib,,offline', {});
  h.socket.ws.emit('CB:ib,,offline_preview', preview);
  t.mock.timers.tick(30000);
  assert.equal(h.requests.length, 1, 'completion stops further requests');
});

test('acknowledges top-level status stanzas, including offline="0"', async (t) => {
  const h = setup(t);
  h.socket.ws.emit('CB:status', { tag: 'status', attrs: { id: 'status-1', offline: '0' } });
  await flush();
  assert.deepEqual(h.acknowledgements, ['status-1']);
});

test('closed sockets stop catch-up and ignore late previews and statuses', (t) => {
  const h = setup(t);
  h.socket.ws.emit('CB:ib,,offline_preview', preview);
  h.socket.ev.emit('connection.update', { connection: 'close' });
  h.socket.ws.emit('CB:ib,,offline_preview', preview);
  h.socket.ws.emit('CB:status', { tag: 'status', attrs: { id: 'late' } });
  t.mock.timers.tick(30000);
  assert.equal(h.requests.length, 0);
  assert.equal(h.acknowledgements.length, 0);
});

test('logs request and acknowledgement failures without stopping subsequent retries', async (t) => {
  const h = setup(t);
  h.socket.sendNode = async () => { throw new Error('batch failed'); };
  h.socket.sendMessageAck = async () => { throw new Error('ack failed'); };
  h.socket.ws.emit('CB:ib,,offline_preview', preview);
  h.socket.ws.emit('CB:status', { tag: 'status', attrs: { id: 'failed' } });
  t.mock.timers.tick(10000);
  await flush();
  assert.match(h.errors.join('\n'), /batch failed/);
  assert.match(h.errors.join('\n'), /ack failed/);
  h.socket.sendNode = async node => h.requests.push(node);
  t.mock.timers.tick(10000);
  assert.deepEqual(h.requests, [batch]);
});
