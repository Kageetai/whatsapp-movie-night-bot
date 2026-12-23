const assert = require('node:assert/strict');
const Module = require('node:module');
const { EventEmitter } = require('node:events');
const test = require('node:test');

const config = { groupJid: '123@g.us', alertEmailTo: 'owner@example.com' };
const close = (code = 405) => ({
  connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } },
});
const flush = () => new Promise((resolve) => setImmediate(resolve));

function setup(t, { versionResult, versionError } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 0 });
  const sockets = [];
  const logs = [];
  const emails = [];
  const commands = [];
  let failSocket = false;
  let failEmail = false;
  let logoutAttempts = 0;
  let sendFailureAt = null;
  const modulePath = require.resolve('../dist/bot.js');
  const originalLoad = Module._load;
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args) => logs.push(args.join(' '));
  console.warn = (...args) => logs.push(args.join(' '));
  Module._load = function(request, parent, isMain) {
    if (request === './services/auth-state') return { async openAuthState() { return { state: { creds: {}, keys: {} }, saveCreds() {} }; } };
    if (request === '@whiskeysockets/baileys') return {
      __esModule: true,
      default(options) {
        if (failSocket) { failSocket = false; throw new Error('socket setup failed'); }
        const handlers = {};
        const sent = [];
        const acknowledgements = [];
        const socket = { options, handlers, sent, acknowledgements,
          ws: new EventEmitter(),
          async sendNode() {},
          async sendMessageAck(node) { acknowledgements.push(node.attrs.id); },
          ev: { on(event, handler) { handlers[event] = handler; } },
          async sendMessage(...args) {
            sent.push(args);
            if (sent.length === sendFailureAt) throw new Error('Connection Closed');
            return { key: { id: `message-${sent.length}` } };
          },
        };
        sockets.push(socket);
        return socket;
      },
      DisconnectReason: { loggedOut: 401 },
      jidNormalizedUser: (jid) => jid,
      makeCacheableSignalKeyStore: (keys) => keys,
      async fetchLatestWaWebVersion() {
        if (versionError) throw versionError;
        return versionResult || { version: [2, 3000, 1234567890], isLatest: true };
      },
    };
    if (request === './commands') return { async handleMessage(...args) { commands.push(args); return { text: 'reply' }; } };
    if (request === './store') return { store: { load() {} } };
    if (request === './services/poll') return { createPollData: () => ({
      introMessage: 'Movies to vote on',
      pollData: { name: 'Movie night', values: ['Arrival (2016)'], selectableCount: 1 },
    }) };
    if (request === './services/alerts') return {
      async sendDeviceRemovedEmail(recipient) {
        logoutAttempts++;
        if (failEmail) { failEmail = false; throw new Error('sendmail timed out'); }
        emails.push({ recipient, kind: 'logout' });
      },
      async sendConnectionOfflineEmail(recipient, code) {
        if (failEmail) { failEmail = false; throw new Error('sendmail unavailable'); }
        emails.push({ recipient, code, kind: 'offline' });
      },
    };
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[modulePath];
  const bot = require(modulePath);
  t.after(() => {
    Module._load = originalLoad;
    console.error = originalError;
    console.warn = originalWarn;
    delete require.cache[modulePath];
  });
  return { bot, sockets, logs, emails, commands,
    get logoutAttempts() { return logoutAttempts; },
    failNextSocket() { failSocket = true; },
    failNextEmail() { failEmail = true; },
    failSendAt(number) { sendFailureAt = number; },
    async tick(ms) { t.mock.timers.tick(ms); await flush(); },
  };
}

test('continues reconnecting past five failures without duplicate or stale reconnects', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  for (const delay of [2000, 4000, 8000, 16000, 30000, 60000, 120000, 240000, 300000]) {
    const socket = h.sockets.at(-1);
    await socket.handlers['connection.update'](close());
    await socket.handlers['connection.update'](close());
    const count = h.sockets.length;
    await h.tick(delay - 1);
    assert.equal(h.sockets.length, count);
    await h.tick(1);
    assert.equal(h.sockets.length, count + 1);
  }
  await h.sockets.at(-1).handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await h.sockets[0].handlers['connection.update'](close());
  await h.tick(300000);
  assert.equal(h.sockets.length, 10);
  assert.equal(h.bot.getConnectionStatus().connected, true);
});

test('recovers when reconnect socket initialization throws', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update'](close());
  h.failNextSocket();
  await h.tick(2000);
  assert.equal(h.sockets.length, 1);
  assert.match(h.logs.join('\n'), /socket setup failed/);
  await h.tick(4000);
  assert.equal(h.sockets.length, 2);
});

test('initial socket setup failure stays offline and retries without exiting', async (t) => {
  const h = setup(t);
  h.failNextSocket();
  await h.bot.initBot(config);
  assert.equal(h.bot.getConnectionStatus().connected, false);
  assert.equal(h.sockets.length, 0);
  assert.match(h.logs.join('\n'), /socket setup failed/);
  await h.tick(2000);
  assert.equal(h.sockets.length, 1);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  assert.equal(h.bot.getConnectionStatus().connected, true);
});

test('late open from a closed socket cannot report healthy or cancel recovery', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update'](close());
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  assert.equal(h.bot.getConnectionStatus().connected, false);
  await h.tick(2000);
  assert.equal(h.sockets.length, 2);
});

test('reconnect fetches a fresh protocol rather than reusing the failed version', async (t) => {
  const versionResult = { version: [2, 3000, 1234567890], isLatest: true };
  const h = setup(t, { versionResult });
  await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update'](close());
  versionResult.version = [2, 3000, 1234567891];
  await h.tick(2000);
  assert.deepEqual(h.sockets[1].options.version, [2, 3000, 1234567891]);
});

test('reports offline state and rejects sends until connected, including after logout', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  assert.equal(h.bot.getConnectionStatus().connected, false);
  await assert.rejects(h.bot.sendMessage('123@g.us', 'hello'), /not connected/i);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await h.bot.sendMessage('123@g.us', 'hello');
  assert.equal(h.sockets[0].sent.length, 1);
  await h.sockets[0].handlers['connection.update'](close(401));
  const state = h.bot.getConnectionStatus();
  assert.equal(state.connected, false);
  assert.equal(state.lastDisconnectCode, 401);
  await h.tick(600000);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.emails.length, 1);
  assert.equal(h.emails[0].kind, 'logout');
});

test('alerts after five minutes offline, retries failed mail, and rearms after recovery', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await h.sockets[0].handlers['connection.update'](close());
  await h.tick(299999);
  assert.equal(h.emails.length, 0);
  h.failNextEmail();
  await h.tick(1);
  assert.equal(h.emails.length, 0);
  assert.match(h.logs.join('\n'), /sendmail unavailable/);
  await h.tick(60000);
  assert.deepEqual(h.emails, [{ recipient: config.alertEmailTo, code: 405, kind: 'offline' }]);
  await h.tick(60000);
  assert.equal(h.emails.length, 1);
  await h.sockets.at(-1).handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await h.sockets.at(-1).handlers['connection.update'](close(428));
  await h.tick(300000);
  assert.equal(h.emails.length, 2);
  assert.equal(h.emails[1].code, 428);
});

test('alerts if startup never reaches open and cancels alert after a brief outage', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  await h.tick(300000);
  assert.equal(h.emails.length, 1);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await h.sockets[0].handlers['connection.update'](close());
  await h.tick(2000);
  await h.sockets[1].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await h.tick(300000);
  assert.equal(h.emails.length, 1);
});

test('poll rejects when the intro succeeds but the poll send fails', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  h.failSendAt(2);
  await assert.rejects(h.bot.sendPoll(), /Connection Closed/);
  assert.equal(h.sockets[0].sent.length, 2);
  assert.equal(h.sockets[0].sent[0][1].text, 'Movies to vote on');
  assert.equal(h.sockets[0].sent[1][1].poll.name, 'Movie night');
});

test('poll without a configured group rejects instead of reporting success', async (t) => {
  const h = setup(t);
  await h.bot.initBot({ ...config, groupJid: '' });
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await assert.rejects(h.bot.sendPoll(), /No GROUP_JID/);
  assert.equal(h.sockets[0].sent.length, 0);
});

for (const [name, options] of [
  ['upstream fallback', { versionResult: { version: [2, 3000, 1234567890], isLatest: false } }],
  ['request failure', { versionError: new Error('network unavailable') }],
  ['malformed response', { versionResult: { version: [2, 'bad', 3], isLatest: true } }],
]) {
  test(`logs a visible protocol warning on ${name}`, async (t) => {
    const h = setup(t, options);
    await h.bot.initBot(config);
    assert.match(h.logs.join('\n'), /protocol.*fallback|fallback.*protocol/i);
    assert.equal(h.sockets.length, 1);
    assert.equal(h.sockets[0].options.version, undefined);
    assert.equal(Object.hasOwn(h.sockets[0].options, 'version'), false,
      'undefined would overwrite the installed Baileys default');
  });
}


test('handshake alone is not healthy until offline catch-up completes', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update']({ connection: 'open' });
  assert.equal(h.bot.getConnectionStatus().connected, false);
  await assert.rejects(h.bot.sendMessage('123@g.us', 'hello'), /not connected/i);
  await h.sockets[0].handlers['connection.update']({ receivedPendingNotifications: true });
  assert.equal(h.bot.getConnectionStatus().connected, true);
  await h.bot.sendMessage('123@g.us', 'hello');
  assert.equal(h.sockets[0].sent.length, 1);
});


test('commands from a socket still catching up cannot mutate suggestions', async (t) => {
  const h = setup(t);
  await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update']({ connection: 'open' });
  await h.sockets[0].handlers['messages.upsert']({ messages: [{
    key: { remoteJid: config.groupJid, participant: 'user' },
    message: { conversation: '/help' },
  }] });
  assert.equal(h.sockets[0].sent.length, 0);
  assert.equal(h.commands.length, 0);
});

test('logout retries failed mail without reconnecting or sending group messages', async (t) => {
  const h = setup(t); await h.bot.initBot(config);
  h.failNextEmail();
  await h.sockets[0].handlers['connection.update'](close(401));
  await h.sockets[0].handlers['connection.update'](close(401));
  assert.equal(h.logoutAttempts, 1);
  assert.equal(h.emails.length, 0);
  await h.tick(60000);
  assert.equal(h.logoutAttempts, 2);
  assert.deepEqual(h.emails, [{ recipient: config.alertEmailTo, kind: 'logout' }]);
  await h.tick(600000);
  assert.equal(h.logoutAttempts, 2);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sockets[0].sent.length, 0);
});

test('new session cancels pending logout retry', async (t) => {
  const h = setup(t); await h.bot.initBot(config); h.failNextEmail();
  await h.sockets[0].handlers['connection.update'](close(401));
  await h.bot.initBot(config);
  await h.sockets[1].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await h.tick(600000);
  assert.equal(h.logoutAttempts, 1);
  assert.equal(h.bot.getConnectionStatus().connected, true);
});

test('logout without configured recipient starts no retry timer', async (t) => {
  const h = setup(t); await h.bot.initBot({ ...config, alertEmailTo: '' });
  await h.sockets[0].handlers['connection.update'](close(401));
  await h.tick(600000);
  assert.equal(h.logoutAttempts, 0); assert.equal(h.sockets.length, 1);
});

test('catch-up commands wait for completion and then execute exactly once', async (t) => {
  const h = setup(t); await h.bot.initBot(config);
  const handlers = h.sockets[0].handlers;
  await handlers['connection.update']({ connection: 'open' });
  await handlers['messages.upsert']({ messages: [{
    key: { remoteJid: config.groupJid, participant: 'user' }, message: { conversation: '/suggest Arrival' },
  }] });
  assert.equal(h.commands.length, 0);
  await handlers['connection.update']({ receivedPendingNotifications: true });
  assert.equal(h.commands.length, 1);
  assert.deepEqual(h.commands[0].slice(0, 3), ['/suggest Arrival', 'user', 'Unknown']);
  await handlers['connection.update']({ receivedPendingNotifications: true });
  assert.equal(h.commands.length, 1);
});

test('closed socket discards queued catch-up commands before a replacement becomes ready', async (t) => {
  const h = setup(t); await h.bot.initBot(config);
  const handlers = h.sockets[0].handlers;
  await handlers['messages.upsert']({ messages: [{
    key: { remoteJid: config.groupJid, participant: 'user' }, message: { conversation: '/suggest Arrival' },
  }] });
  await handlers['connection.update'](close()); await h.tick(2000);
  await h.sockets[1].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  assert.equal(h.commands.length, 0);
});

test('poll records each fulfilled send message ID before attempting the next step', async (t) => {
  const h = setup(t); await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  const progress = [];
  const result = await h.bot.sendPoll(undefined, (step, id) => progress.push([step, id]));
  assert.deepEqual(progress, [['intro', 'message-1'], ['poll', 'message-2']]);
  assert.deepEqual(result, { introMessageId: 'message-1', pollMessageId: 'message-2' });
});

test('failed introduction receipt persistence stops before poll send', async (t) => {
  const h = setup(t); await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  await assert.rejects(h.bot.sendPoll(undefined, () => { throw new Error('receipt disk failure'); }), /disk failure/);
  assert.equal(h.sockets[0].sent.length, 1);
});
test('fulfilled send without a message ID is uncertain', async (t) => {
  const h = setup(t); await h.bot.initBot(config);
  await h.sockets[0].handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
  h.sockets[0].sendMessage = async () => undefined;
  await assert.rejects(h.bot.sendPoll(), /uncertain.*ID missing/);
});
