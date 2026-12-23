const assert = require('node:assert/strict');
const Module = require('node:module');
const test = require('node:test');

for (const stage of ['load', 'reconcile']) {
  test(`startup ${stage} failure starts neither cron nor WhatsApp`, async (t) => {
    const original = Module._load;
    const modulePath = require.resolve('../dist/index.js');
    const previousKey = process.env.TMDB_API_KEY;
    process.env.TMDB_API_KEY = 'test-key';
    const events = [];
    Module._load = function(request, parent, isMain) {
      if (request === './store') return { store: { load() { events.push('load'); if (stage === 'load') throw new Error('invalid state'); } } };
      if (request === './services/scheduler') return { initScheduler: () => ({
        async reconcileCycle() { events.push('reconcile'); throw new Error('undated delivered state'); },
        start() { events.push('cron'); }, onPollTime() {}, onReminderTime() {},
      }) };
      if (request === './services/tmdb') return { initTMDB() {} };
      if (request === './bot') return { async initBot() { events.push('bot'); } };
      if (request === './server') return { createServer() { events.push('server'); } };
      if (request === './services/auth-storage') return { startAuthStorageMonitor() { events.push('monitor'); } };
      return original.call(this, request, parent, isMain);
    };
    t.mock.method(process, 'exit', code => { events.push(`exit ${code}`); });
    t.mock.method(console, 'error', () => {}); t.mock.method(console, 'log', () => {});
    delete require.cache[modulePath];
    t.after(() => {
      Module._load = original; delete require.cache[modulePath];
      if (previousKey === undefined) delete process.env.TMDB_API_KEY; else process.env.TMDB_API_KEY = previousKey;
    });
    require(modulePath);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(events, stage === 'load' ? ['load', 'exit 1'] : ['load', 'reconcile', 'exit 1']);
  });
}
