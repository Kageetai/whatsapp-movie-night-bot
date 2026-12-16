const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const { PreSendError } = require('../dist/types.js');
const { SuggestionStore } = require('../dist/store.js');
const config = { timezone: 'Europe/Berlin', deadlineDay: 5, deadlineHour: 16 };

function setup(t, reload = false) {
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-12-18T15:00:00Z').getTime() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'movie-poll-recovery-'));
  const file = path.join(dir, 'suggestions.json');
  let store = new SuggestionStore(file);
  store.addSuggestion({ id: 1, title: 'Arrival', year: 2016, rating: 8 }, 'user', 'Gummy');
  if (reload) { store = new SuggestionStore(file); store.load(); }
  const originalLoad = Module._load;
  const jobs = [];
  Module._load = function(request, parent, isMain) {
    if (request === '../store') return { store };
    if (request === 'node-cron') return { schedule(expression, callback) {
      jobs.push({ expression, callback }); return { stop() {} };
    } };
    return originalLoad.call(this, request, parent, isMain);
  };
  const modulePath = require.resolve('../dist/services/scheduler.js');
  delete require.cache[modulePath];
  const { Scheduler } = require(modulePath);
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[modulePath];
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { store, file, jobs, Scheduler, scheduler: new Scheduler(config) };
}

test('failed poll retains suggestions through reset and restart, and unlocks submissions', async (t) => {
  const h = setup(t);
  h.scheduler.onPollTime(async () => { throw new PreSendError('Connection Closed'); });
  await assert.rejects(h.scheduler.triggerPoll(), /Connection Closed/);
  assert.equal(h.store.isLocked(), false);
  h.scheduler.reset();
  assert.equal(h.store.getSuggestionCount(), 1);
  h.store.load();
  new h.Scheduler(config).reset();
  assert.equal(h.store.getSuggestionCount(), 1);
});

test('successful poll persists permission for weekly reset across process restarts', async (t) => {
  const h = setup(t);
  let sent = 0;
  h.scheduler.onPollTime(async () => { sent++; return { introMessageId: 'intro', pollMessageId: 'poll' }; });
  await h.scheduler.triggerPoll();
  await h.scheduler.triggerPoll();
  assert.equal(sent, 1, 'must not duplicate a successfully sent poll');
  const reloaded = new SuggestionStore(h.file);
  reloaded.load();
  assert.equal(reloaded.wasPollSent(), true);
  assert.equal(h.store.isLocked(), true);
  h.store.load();
  new h.Scheduler(config).reset();
  assert.equal(h.store.getSuggestionCount(), 0);
  assert.equal(h.store.wasPollSent(), false);
});

test('old locked suggestions without delivery metadata require reconciliation', (t) => {
  const h = setup(t);
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  delete data.pollSent;
  data.locked = true;
  fs.writeFileSync(h.file, JSON.stringify(data));
  h.store.load();
  h.scheduler.reset();
  assert.equal(h.store.getSuggestionCount(), 1);
  assert.equal(h.store.isLocked(), true);
  assert.equal(h.store.requiresPollRecovery(), true);
});

test('reset cannot clear or unlock an in-flight poll; parallel sends are rejected', async (t) => {
  const h = setup(t);
  let finish;
  h.scheduler.onPollTime(() => new Promise((resolve) => { finish = resolve; }));
  const sending = h.scheduler.triggerPoll();
  h.scheduler.reset();
  assert.equal(h.store.getSuggestionCount(), 1);
  assert.equal(h.store.isLocked(), true);
  assert.equal(await h.scheduler.triggerPoll(), 'in-progress');
  finish({ introMessageId: 'intro', pollMessageId: 'poll' });
  await sending;
  assert.equal(h.store.getSuggestionCount(), 0);
  assert.equal(h.store.isLocked(), false);
});

test('scheduled poll failure is logged and preserves suggestions for next cycle', async (t) => {
  const h = setup(t);
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  h.scheduler.onPollTime(async () => { throw new PreSendError('Connection Closed'); });
  h.scheduler.start();
  await h.jobs.find(({ expression }) => expression === '0 16 * * 5').callback();
  await h.jobs.find(({ expression }) => expression === '0 0 * * 6').callback();
  assert.equal(h.store.getSuggestionCount(), 1);
  assert.match(logs.join('\n'), /Connection Closed/);
});

test('outcome persistence failure after sending cannot cause duplicate retry after restart', async (t) => {
  const h = setup(t);
  h.scheduler.onPollTime(async () => {
    t.mock.method(fs, 'renameSync', () => { throw new Error('outcome disk failure'); });
    return { introMessageId: 'intro', pollMessageId: 'poll' };
  });
  assert.equal(await h.scheduler.triggerPoll(), 'uncertain');
  t.mock.restoreAll();
  h.store.load();
  let duplicates = 0;
  const restarted = new h.Scheduler(config);
  restarted.onPollTime(async () => { duplicates++; });
  assert.equal(await restarted.triggerPoll(), 'uncertain');
  assert.equal(duplicates, 0);
});

test('unknown send failure stays locked and survives reset rather than retrying blindly', async (t) => {
  const h = setup(t);
  h.scheduler.onPollTime(async () => { throw new Error('partial send or timeout'); });
  assert.equal(await h.scheduler.triggerPoll(), 'uncertain');
  h.scheduler.reset(); h.store.load();
  assert.equal(h.store.getSuggestionCount(), 1);
  assert.equal(h.store.isLocked(), true);
  assert.equal(await h.scheduler.triggerPoll(), 'uncertain');
});

test('failed intent persistence releases the in-flight guard for a later safe attempt', async (t) => {
  const h = setup(t);
  let sends = 0;
  h.scheduler.onPollTime(async () => { sends++; return { introMessageId: 'intro', pollMessageId: 'poll' }; });
  const mocked = t.mock.method(fs, 'renameSync', () => { throw new Error('intent disk failure'); });
  await assert.rejects(h.scheduler.triggerPoll(), /disk failure/);
  mocked.mock.restore();
  await h.scheduler.triggerPoll();
  assert.equal(sends, 1);
});
