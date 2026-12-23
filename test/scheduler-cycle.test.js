const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SuggestionStore } = require('../dist/store.js');
const { Scheduler } = require('../dist/services/scheduler.js');
const config = { timezone: 'Europe/Berlin', deadlineDay: 5, deadlineHour: 16 };
const movie = { id: 1, title: 'Arrival', year: 2016, rating: 8 };
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'suggestions.json');
  const store = new SuggestionStore(file);
  return { file, store, scheduler: new Scheduler(config, store) };
}
for (const [instant, cycle] of [
  ['2026-12-11T15:00:00Z', '2026-12-05'],
  ['2026-12-11T22:59:59Z', '2026-12-05'],
  ['2026-12-11T23:00:00Z', '2026-12-12'],
  ['2026-12-14T12:00:00Z', '2026-12-12'],
  ['2026-03-29T01:00:00Z', '2026-03-28'],
  ['2026-10-25T01:00:00Z', '2026-10-24'],
]) {
  test(`calendar cycle ${instant} -> ${cycle}`, async (t) => {
    const h = setup(t);
    await h.scheduler.reconcileCycle(new Date(instant));
    assert.equal(h.store.getCycleStart(), cycle);
  });
}
test('missed reset clears a delivered dated cycle, no-op reconciliation preserves bytes', async (t) => {
  const h = setup(t);
  h.store.rolloverCycle('2026-12-05');
  h.store.addSuggestion(movie, 'user', 'Gummy'); h.store.lock(); h.store.markPollSent();
  await h.scheduler.reconcileCycle(new Date('2026-12-14T12:00:00Z'));
  assert.equal(h.store.getSuggestionCount(), 0);
  assert.equal(h.store.isLocked(), false);
  const before = fs.readFileSync(h.file, 'utf8');
  await h.scheduler.reconcileCycle(new Date('2026-12-14T13:00:00Z'));
  assert.equal(fs.readFileSync(h.file, 'utf8'), before);
});
test('multi-week downtime discards expired unsent suggestions and unlocks', async (t) => {
  const h = setup(t); h.store.rolloverCycle('2026-10-03');
  h.store.addSuggestion(movie, 'user', 'Gummy'); h.store.lock();
  await h.scheduler.reconcileCycle(new Date('2026-12-14T12:00:00Z'));
  assert.equal(h.store.getSuggestionCount(), 0);
  assert.equal(h.store.isLocked(), false);
});
test('legacy delivered state requires reconciliation without overwriting bytes', async (t) => {
  const h = setup(t); h.store.addSuggestion(movie, 'user', 'Gummy'); h.store.lock(); h.store.markPollSent();
  const before = fs.readFileSync(h.file, 'utf8');
  await assert.rejects(h.scheduler.reconcileCycle(new Date('2026-12-14T12:00:00Z')), /operator|reconciliation/i);
  assert.equal(fs.readFileSync(h.file, 'utf8'), before);
  assert.equal(h.store.getSuggestionCount(), 1);
});
test('rollover retains uncertain poll evidence and its locked snapshot', async (t) => {
  const h = setup(t); h.store.rolloverCycle('2026-12-05');
  h.store.addSuggestion(movie, 'user', 'Gummy'); h.store.beginPoll();
  await h.scheduler.reconcileCycle(new Date('2026-12-14T12:00:00Z'));
  assert.equal(h.store.requiresPollRecovery(), true);
  assert.equal(h.store.isLocked(), true);
  assert.equal(h.store.getSuggestionCount(), 1);
});
test('reconciliation defers while a poll is in flight', async (t) => {
  const h = setup(t);
  await h.scheduler.reconcileCycle(); h.store.addSuggestion(movie, 'user', 'Gummy');
  let finish;
  h.scheduler.onPollTime(() => new Promise(resolve => { finish = resolve; }));
  const sending = h.scheduler.triggerPoll();
  await new Promise(resolve => setImmediate(resolve));
  await h.scheduler.reconcileCycle(new Date('2027-01-04T12:00:00Z'));
  assert.equal(h.store.getSuggestionCount(), 1);
  finish({ introMessageId: 'intro', pollMessageId: 'poll' }); await sending;
  assert.equal(h.store.getCycleStart(), '2027-01-02');
  assert.equal(h.store.getSuggestionCount(), 0);
});

test('Berlin deadlines across DST use configured calendar with server in UTC', async (t) => {
  const original = process.env.TZ; process.env.TZ = 'UTC';
  t.after(() => { if (original === undefined) delete process.env.TZ; else process.env.TZ = original; });
  const h = setup(t);
  for (const [now, expected] of [
    ['2026-03-26T12:00:00Z', '2026-03-27T15:00:00.000Z'],
    ['2026-03-30T12:00:00Z', '2026-04-03T14:00:00.000Z'],
    ['2026-10-22T12:00:00Z', '2026-10-23T14:00:00.000Z'],
    ['2026-10-26T12:00:00Z', '2026-10-30T15:00:00.000Z'],
    ['2026-12-11T15:00:00Z', '2026-12-11T15:00:00.000Z'],
  ]) assert.equal(h.scheduler.getNextDeadline(new Date(now)).toISOString(), expected);
});

test('uncertain poll keeps its original cycle as reconciliation evidence', async (t) => {
  const h = setup(t); h.store.rolloverCycle('2026-12-05');
  h.store.addSuggestion(movie, 'user', 'Gummy'); h.store.beginPoll();
  await h.scheduler.reconcileCycle(new Date('2026-12-14T12:00:00Z'));
  assert.equal(h.store.getCycleStart(), '2026-12-05');
});

test('unknown schemas and invalid cycle dates fail load without touching the file', (t) => {
  const h = setup(t); h.store.rolloverCycle('2026-12-05');
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  for (const patch of [{ schemaVersion: 999 }, { cycleStart: '2026-12-06' }, { cycleStart: '2026-02-31' }]) {
    const bytes = JSON.stringify({ ...data, ...patch });
    fs.writeFileSync(h.file, bytes);
    assert.throws(() => new SuggestionStore(h.file).load());
    assert.equal(fs.readFileSync(h.file, 'utf8'), bytes);
  }
});

test('reminder outcome persistence failure suppresses duplicate attempts after restart', async (t) => {
  const h = setup(t); const now = new Date('2026-12-10T16:00:00Z');
  h.scheduler.onReminderTime(async () => {
    t.mock.method(fs, 'renameSync', () => { throw new Error('outcome write failed'); });
  });
  await assert.rejects(h.scheduler.checkReminder(now), /outcome write failed/);
  t.mock.restoreAll(); h.store.load();
  const restarted = new Scheduler(config, h.store); let duplicates = 0;
  restarted.onReminderTime(async () => { duplicates++; });
  await restarted.checkReminder(now);
  assert.equal(duplicates, 0);
});

test('legacy reminder marker survives cycle adoption and suppresses duplicate after restart', async (t) => {
  const h = setup(t);
  h.store.markReminderSentFor(new Date('2026-12-11T15:00:00Z'));
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  delete data.schemaVersion; delete data.cycleStart;
  fs.writeFileSync(h.file, JSON.stringify(data)); h.store.load();
  let duplicates = 0;
  h.scheduler.onReminderTime(async () => { duplicates++; });
  await h.scheduler.checkReminder(new Date('2026-12-10T16:00:00Z'));
  assert.equal(duplicates, 0);
});

test('Saturday cycle rollover preserves marker for a later Saturday deadline', async (t) => {
  const h = setup(t); h.store.rolloverCycle('2026-12-05');
  const deadline = new Date('2026-12-12T15:00:00Z'); h.store.markReminderSentFor(deadline);
  const scheduler = new Scheduler({ ...config, deadlineDay: 6 }, h.store); let duplicates = 0;
  scheduler.onReminderTime(async () => { duplicates++; });
  await scheduler.checkReminder(new Date('2026-12-12T00:00:00Z'));
  assert.equal(duplicates, 0);
});

test('locked legacy poll without an outcome retains ambiguous-send evidence', async (t) => {
  const h = setup(t); h.store.addSuggestion(movie, 'user', 'Gummy');
  const data = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  delete data.schemaVersion; delete data.cycleStart; delete data.pollPending;
  data.locked = true; data.pollSent = false;
  fs.writeFileSync(h.file, JSON.stringify(data)); h.store.load();
  await h.scheduler.reconcileCycle(new Date('2026-12-14T12:00:00Z'));
  assert.equal(h.store.isLocked(), true); assert.equal(h.store.requiresPollRecovery(), true);
  assert.equal(h.store.getCycleStart(), null);
  let duplicates = 0; h.scheduler.onPollTime(async () => { duplicates++; });
  assert.equal(await h.scheduler.triggerPoll(), 'uncertain');
  assert.equal(duplicates, 0);
});

test('DST gap skips nonexistent Sunday 02:00; repeated hour uses the first instant', () => {
  const scheduler = new Scheduler({ ...config, deadlineDay: 0, deadlineHour: 2 });
  for (const [now, expected] of [
    ['2026-03-28T12:00:00Z', '2026-04-05T00:00:00.000Z'],
    ['2026-10-24T12:00:00Z', '2026-10-25T00:00:00.000Z'],
  ]) assert.equal(scheduler.getNextDeadline(new Date(now)).toISOString(), expected);
});
