const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const { SuggestionStore } = require('../dist/store.js');
const PN = '491234567890@s.whatsapp.net';
const LID = '100000000001@lid';
const movie = { id: 2, title: 'Arrival', year: 2016, rating: 8, overview: '', posterUrl: null, imdbUrl: null, imdbId: null };
for (const [primary, alternate, existing] of [[LID, PN, [PN]], [PN, LID, [LID]], [LID, PN, [PN, LID]]]) {
  test(`verified ${primary} / ${alternate} replaces prior addressing-mode suggestions`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sender-alias-'));
    const store = new SuggestionStore(path.join(dir, 'suggestions.json'));
    for (const jid of existing) store.addSuggestion({ ...movie, id: 1, title: 'Old' }, jid, 'Gummy');
    const original = Module._load;
    const realBaileys = require('@whiskeysockets/baileys');
    const handlers = {};
    const botPath = require.resolve('../dist/bot.js');
    const commandsPath = require.resolve('../dist/commands/index.js');
    const suggestPath = require.resolve('../dist/commands/suggest.js');
    for (const key of [botPath, commandsPath, suggestPath]) delete require.cache[key];
    Module._load = function(request, parent, isMain) {
      if (request === './services/auth-state') return { async openAuthState() { return { state: { creds: {}, keys: {} }, saveCreds() {} }; } };
      if (request === '@whiskeysockets/baileys') return { ...realBaileys, __esModule: true,
        default: () => ({ ev: { on(event, handler) { handlers[event] = handler; } }, async sendMessage() {} }),
        async fetchLatestWaWebVersion() { return { isLatest: true, version: [2, 3000, 1] }; },
        makeCacheableSignalKeyStore: keys => keys,
      };
      if (request === '../store') return { ...require('../dist/store.js'), store };
      if (request === '../services/scheduler') return { getScheduler: () => ({ async reconcileCycle() {} }) };
      if (request === '../services/tmdb') return { getTMDB: () => ({ async searchMovie() { return movie; } }) };
      return original.call(this, request, parent, isMain);
    };
    t.after(() => {
      Module._load = original;
      for (const key of [botPath, commandsPath, suggestPath]) delete require.cache[key];
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const { initBot } = require(botPath);
    await initBot({ groupJid: '123@g.us' });
    await handlers['connection.update']({ connection: 'open', receivedPendingNotifications: true });
    await handlers['messages.upsert']({ messages: [{
      key: { remoteJid: '123@g.us', participant: primary, participantAlt: alternate },
      message: { conversation: '/suggest Arrival' }, pushName: 'Gummy',
    }] });
    assert.equal(store.getSuggestionCount(), 1);
    assert.equal(store.getSuggestion(PN)?.movie.id, 2);
    assert.equal(store.getSuggestion(LID), undefined);
  });
}
