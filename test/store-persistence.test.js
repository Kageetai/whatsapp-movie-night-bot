const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { SuggestionStore } = require('../dist/store.js');
const movie = { id: 1, title: 'Arrival', year: 2016, rating: 8, overview: '', posterUrl: null, imdbId: null, imdbUrl: null };
function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-atomic-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'suggestions.json');
  const store = new SuggestionStore(file);
  store.addSuggestion(movie, 'user', 'Gummy');
  return { dir, file, store };
}
for (const operation of ['writeFileSync', 'renameSync', 'fsyncSync']) {
  test(`failed ${operation} preserves committed memory and bytes`, (t) => {
    const { file, store } = setup(t);
    const bytes = fs.readFileSync(file, 'utf8');
    const before = store.getAllSuggestions();
    t.mock.method(fs, operation, () => { throw new Error('disk failure'); });
    assert.throws(() => store.addSuggestion(movie, 'other', 'Other'), /disk failure/);
    assert.deepEqual(store.getAllSuggestions(), before);
    assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  });
}
test('serialization failure leaves memory and committed file unchanged', (t) => {
  const { file, store } = setup(t);
  const bytes = fs.readFileSync(file, 'utf8');
  const bad = { ...movie }; bad.overview = bad;
  assert.throws(() => store.addSuggestion(bad, 'other', 'Other'));
  assert.equal(store.getSuggestionCount(), 1);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
});
for (const data of ['{', '{}', '{"suggestions":[],"locked":"yes"}', '{"suggestions":[["user",{"timestamp":"bad"}]],"locked":false}']) {
  test(`rejects invalid stored state ${data}`, (t) => {
    const { file } = setup(t);
    fs.writeFileSync(file, data);
    const store = new SuggestionStore(file);
    assert.throws(() => store.load());
    assert.throws(() => store.addSuggestion(movie, 'other', 'Other'));
    assert.equal(fs.readFileSync(file, 'utf8'), data);
  });
}
test('missing file initializes empty; orphan file is ignored; restart round trips', (t) => {
  const { file, store } = setup(t);
  fs.writeFileSync(file + '.orphan.tmp', '{}');
  const loaded = new SuggestionStore(file); loaded.load();
  assert.deepEqual(loaded.getAllSuggestions(), store.getAllSuggestions());
  const empty = new SuggestionStore(file + '.missing'); empty.load();
  assert.equal(empty.getSuggestionCount(), 0);
});
test('post-rename sync failure becomes read-only and reports committed disk state honestly', (t) => {
  const { file, store } = setup(t);
  const sync = fs.fsyncSync;
  let calls = 0;
  t.mock.method(fs, 'fsyncSync', (...args) => { if (++calls === 2) throw new Error('directory sync failure'); return sync(...args); });
  assert.throws(() => store.lock(), /recovery|uncertain/i);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).locked, true);
  assert.equal(store.isLocked(), true);
  assert.throws(() => store.unlock(), /recovery|unavailable/i);
});
for (const mutate of [s => s.lock(), s => s.unlock(), s => s.markPollSent(), s => s.markReminderSentFor(new Date('2026-12-11T15:00:00Z')), s => s.reset()]) {
  test('every mutation leaves committed state unchanged on rename failure', (t) => {
    const { file, store } = setup(t);
    const before = fs.readFileSync(file, 'utf8');
    t.mock.method(fs, 'renameSync', () => { throw new Error('disk failure'); });
    assert.throws(() => mutate(store));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(store.isLocked(), false);
    assert.equal(store.wasPollSent(), false);
    assert.equal(store.getSuggestionCount(), 1);
  });
}

test('unreadable existing state is preserved and blocks writes', (t) => {
  const { file, store } = setup(t);
  const read = t.mock.method(fs, 'readFileSync', () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; });
  assert.throws(() => store.load(), /unavailable/);
  read.mock.restore();
  const bytes = fs.readFileSync(file, 'utf8');
  assert.throws(() => store.addSuggestion(movie, 'other', 'Other'), /unavailable/);
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
});
test('failed writes clean only their own temporary file; committed files are private', (t) => {
  const { dir, file, store } = setup(t);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(path.join(dir, '.orphan.tmp'), 'orphan');
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('write failed'); });
  assert.throws(() => store.lock());
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.orphan.tmp', 'suggestions.json']);
});

test('exclusive-create collision never deletes the pre-existing temporary file', (t) => {
  const { dir, store } = setup(t);
  t.mock.method(require('node:crypto'), 'randomUUID', () => 'collision');
  const orphan = path.join(dir, '.suggestions.json.collision.tmp');
  fs.writeFileSync(orphan, 'operator recovery evidence');
  assert.throws(() => store.lock());
  assert.equal(fs.readFileSync(orphan, 'utf8'), 'operator recovery evidence');
});
test('unlocked delivered state is rejected; marking delivery locks the store', (t) => {
  const { file, store } = setup(t); store.markPollSent();
  assert.equal(store.isLocked(), true);
  const data = JSON.parse(fs.readFileSync(file, 'utf8')); data.locked = false;
  fs.writeFileSync(file, JSON.stringify(data));
  assert.throws(() => new SuggestionStore(file).load());
});
