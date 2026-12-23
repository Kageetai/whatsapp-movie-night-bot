const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const root = path.dirname(require.resolve('@whiskeysockets/baileys'));

test('installed Baileys and WASM crypto load through the production CommonJS boundary', async () => {
  const b = require('@whiskeysockets/baileys');
  const creds = b.initAuthCreds();
  assert.ok(creds.noiseKey.public.length > 0);
  assert.equal(typeof b.default, 'function');
  const { fetchLatestWaWebVersion } = b;
  const original = global.fetch;
  global.fetch = async (_url, options) => {
    assert.equal(options.signal.aborted, true);
    throw options.signal.reason;
  };
  try {
    const result = await fetchLatestWaWebVersion({ signal: AbortSignal.abort() });
    assert.equal(result.isLatest, false);
  } finally { global.fetch = original; }
});

test('installed upstream catch-up drains 250 stanzas across batches and stops at completion', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const source = fs.readFileSync(path.join(root, 'Socket/socket.js'), 'utf8');
  // Execute the installed implementation with only the wire and clock replaced.
  const start = source.indexOf('const requestOfflineBatch =');
  const end = source.indexOf("ws.on('CB:ib,,edge_routing'", start);
  const handlers = {};
  const requests = [];
  const context = { setTimeout, clearTimeout, closed: false, offlineCatchUpActive: false,
    offlineStanzasSinceRequest: 0, offlineBatchTimer: undefined, OFFLINE_BATCH_SIZE: 100,
    OFFLINE_BATCH_DEBOUNCE_MS: 100, logger: { debug() {}, info() {}, warn() {} },
    getBinaryNodeChild: require('@whiskeysockets/baileys').getBinaryNodeChild,
    ws: { isOpen: true, on(event, handler) { handlers[event] = handler; } },
    async sendNode(node) { requests.push(node.content[0].attrs.count); },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end) + ';globalThis.note = noteOfflineStanza; globalThis.stop = stopOfflineCatchUp;', context);
  await handlers['CB:ib,,offline_preview']({ tag: 'ib', attrs: {}, content: [{ tag: 'offline_preview', attrs: { count: '250' } }] });
  for (const count of [100, 100, 50]) {
    for (let i=0; i<count; i++) context.note({ attrs: { offline: '0' } });
    t.mock.timers.tick(100);
  }
  assert.deepEqual(requests, ['100', '100', '100', '100']);
  context.stop();
  context.note({ attrs: { offline: '0' } });
  t.mock.timers.tick(1000);
  assert.equal(requests.length, 4);
});

test('installed upstream routes malformed top-level status stanzas to a parsing acknowledgement', async () => {
  const source = fs.readFileSync(path.join(root, 'Socket/messages-recv.js'), 'utf8');
  const start = source.indexOf('const handleStatus =');
  const end = source.indexOf('const offlineNodeProcessor', start);
  const acknowledgements = [];
  const context = { NACK_REASONS: { ParsingError: 487 },
    isJidStatusBroadcast: jid => jid === 'status@broadcast', isJidGroup: () => false, isJidNewsletter: () => false,
    async sendMessageAck(node, reason) { acknowledgements.push([node.attrs.id, reason]); },
    async handleMessage(node) { acknowledgements.push([node.attrs.id, 'message-handler']); },
  };
  vm.createContext(context);
  vm.runInContext(source.slice(start, end) + ';globalThis.handle = handleStatus;', context);
  await context.handle({ tag: 'status', attrs: { id: 's1', offline: '0' } });
  await context.handle({ tag: 'status', attrs: { id: 's2', from: 'status@broadcast', offline: '0' } });
  assert.deepEqual(acknowledgements, [['s1', 487], ['s2', 'message-handler']]);
});
