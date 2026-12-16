const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SuggestionStore } = require('../dist/store.js');
const { Scheduler } = require('../dist/services/scheduler.js');
const { PreSendError } = require('../dist/types.js');
const config = { timezone: 'Europe/Berlin', deadlineDay: 5, deadlineHour: 16 };
const movie = { id: 1, title: 'Arrival', year: 2016, rating: 8 };
const receipt = { introMessageId: 'intro-1', pollMessageId: 'poll-1' };
function setup(t, now = '2026-12-18T15:20:00Z') {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(now).getTime() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'late-poll-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'suggestions.json');
  const store = new SuggestionStore(file); store.rolloverCycle('2026-12-12');
  store.addSuggestion(movie, 'user', 'Gummy');
  return { file, store, scheduler: new Scheduler(config, store) };
}
test('missed cron recovers within two hours and does not send twice', async (t) => {
  const h = setup(t); let sends = 0;
  h.scheduler.onPollTime(async () => { sends++; return receipt; });
  await h.scheduler.checkOverduePoll();
  await h.scheduler.checkOverduePoll();
  assert.equal(sends, 1);
  assert.equal(h.store.wasPollSent(), true);
});

test('at the two-hour cutoff discard the missed round and keep next-week submissions through Saturday', async (t) => {
  const h = setup(t, '2026-12-18T17:00:00Z'); let sends = 0;
  h.scheduler.onPollTime(async () => { sends++; return receipt; });
  assert.equal(await h.scheduler.checkOverduePoll(), 'expired');
  assert.equal(h.store.getSuggestionCount(), 0);
  assert.equal(h.store.isLocked(), false);
  h.store.addSuggestion({ ...movie, title: 'Next week' }, 'new-user', 'New');
  h.store.load();
  const restarted = new Scheduler(config, h.store);
  await restarted.reconcileCycle(new Date('2026-12-19T00:00:00Z'));
  assert.equal(h.store.getAllSuggestions()[0].movie.title, 'Next week');
  assert.equal(h.store.getPollAttempt().deadline, '2026-12-25T15:00:00.000Z');
  assert.equal(sends, 0);
});

test('safe pre-send failure retries on reconnect; simultaneous checks send once', async (t) => {
  const h = setup(t); let sends = 0;
  h.scheduler.onPollTime(async () => { if (++sends === 1) throw new PreSendError('offline'); return receipt; });
  await assert.rejects(h.scheduler.checkOverduePoll(), /offline/);
  assert.equal(h.store.requiresPollRecovery(), false);
  await Promise.all([h.scheduler.checkOverduePoll(), h.scheduler.checkOverduePoll(), h.scheduler.triggerPoll() .catch(() => {})]);
  assert.equal(sends, 2);
});
test('restart with partial or uncertain send retains evidence past cutoff and alerts once', async (t) => {
  const h = setup(t); await h.scheduler.reconcileCycle(); h.store.beginPoll();
  h.store.recordPollMessage('intro', 'accepted-intro');
  h.store.load(); const restarted = new Scheduler(config, h.store);
  let sends = 0; let emails = 0;
  restarted.onPollTime(async () => { sends++; return receipt; });
  restarted.onPollRecoveryNeeded(async () => { emails++; });
  assert.equal(await restarted.checkOverduePoll(new Date('2026-12-18T18:00:00Z')), 'uncertain');
  assert.equal(h.store.getPollAttempt().introMessageId, 'accepted-intro');
  assert.equal(h.store.getSuggestionCount(), 1);
  assert.equal(h.store.isLocked(), true);
  h.store.load(); await restarted.checkOverduePoll(new Date('2026-12-19T10:00:00Z'));
  assert.equal(sends, 0); assert.equal(emails, 1);
});

test('each later uncertain round can alert again after operator reconciliation', async (t) => {
  const h = setup(t); let emails = 0;
  h.scheduler.onPollRecoveryNeeded(async () => { emails++; });
  h.scheduler.onPollTime(async () => { throw new Error('unknown outcome'); });
  await h.scheduler.checkOverduePoll();
  h.store.completePoll(receipt);
  await h.scheduler.reconcileCycle(new Date('2026-12-19T00:00:00Z'));
  await h.scheduler.checkOverduePoll(new Date('2026-12-25T15:20:00Z'));
  assert.equal(emails, 2);
});

test('restart in grace window uses persisted snapshot and records partial progress', async (t) => {
  const h = setup(t); await h.scheduler.reconcileCycle(); h.store.load();
  const restarted = new Scheduler(config, h.store);
  restarted.onPollTime(async (suggestions, progress) => {
    const disk = new SuggestionStore(h.file); disk.load();
    assert.equal(disk.getPollAttempt().state, 'uncertain', 'persisted sending becomes uncertain on restart');
    assert.equal(suggestions[0].movie.title, 'Arrival');
    progress('intro', 'intro-accepted'); throw new Error('partial send');
  });
  assert.equal(await restarted.checkOverduePoll(), 'uncertain');
  h.store.load();
  assert.equal(h.store.getPollAttempt().introMessageId, 'intro-accepted');
  assert.equal(h.store.getPollAttempt().deadline, '2026-12-18T15:00:00.000Z');
});
test('crash before outcome IDs are saved never retries or expires an uncertain send', async (t) => {
  const h = setup(t); await h.scheduler.reconcileCycle(); h.store.beginPoll(); h.store.load();
  const restarted = new Scheduler(config, h.store); let sends = 0;
  restarted.onPollTime(async () => { sends++; return receipt; });
  assert.equal(await restarted.checkOverduePoll(new Date('2026-12-19T12:00:00Z')), 'uncertain');
  assert.equal(h.store.getPollAttempt().introMessageId, null);
  assert.equal(h.store.getSuggestionCount(), 1); assert.equal(sends, 0);
});
test('expiry write failure preserves suggestions and can safely retry cutoff', async (t) => {
  const h = setup(t); await h.scheduler.reconcileCycle();
  const fail = t.mock.method(fs, 'renameSync', () => { throw new Error('expiry disk failure'); });
  await assert.rejects(h.scheduler.checkOverduePoll(new Date('2026-12-18T17:00:00Z')), /disk failure/);
  assert.equal(h.store.getSuggestionCount(), 1); fail.mock.restore();
  assert.equal(await h.scheduler.checkOverduePoll(new Date('2026-12-18T17:00:00Z')), 'expired');
  assert.equal(h.store.getSuggestionCount(), 0);
});
test('in-flight poll is not discarded when its grace window closes', async (t) => {
  const h = setup(t); let finish;
  h.scheduler.onPollTime(() => new Promise(resolve => { finish = resolve; }));
  const sending = h.scheduler.checkOverduePoll();
  assert.equal(await h.scheduler.checkOverduePoll(new Date('2026-12-18T17:00:00Z')), 'in-progress');
  assert.equal(h.store.getSuggestionCount(), 1);
  finish(receipt); assert.equal(await sending, 'sent');
});
test('failed recovery email is retried and stops after transport accepts it', async (t) => {
  const h = setup(t); await h.scheduler.reconcileCycle(); h.store.beginPoll(); h.store.load();
  let emails = 0;
  h.scheduler.onPollRecoveryNeeded(async () => { if (++emails === 1) throw new Error('mail timeout'); });
  await h.scheduler.checkOverduePoll(); await h.scheduler.checkOverduePoll(); await h.scheduler.checkOverduePoll();
  assert.equal(emails, 2);
});

test('inconsistent sent attempt without its poll ID stops load and preserves the file', async (t) => {
  const h = setup(t); h.scheduler.onPollTime(async () => receipt); await h.scheduler.checkOverduePoll();
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8')); data.pollAttempt.pollMessageId = null;
  const bytes = JSON.stringify(data); fs.writeFileSync(h.file, bytes);
  assert.throws(() => new SuggestionStore(h.file).load());
  assert.equal(fs.readFileSync(h.file, 'utf8'), bytes);
});

test('invalid persisted attempt types cannot bypass recovery validation', async (t) => {
  const h = setup(t); await h.scheduler.reconcileCycle();
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  for (const value of [false, 0, []]) {
    fs.writeFileSync(h.file, JSON.stringify({ ...data, pollAttempt: value }));
    assert.throws(() => new SuggestionStore(h.file).load());
  }
});
