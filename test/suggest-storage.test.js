const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const test = require('node:test');
const { SuggestionStore } = require('../dist/store.js');

test('failed persistence reports unsaved suggestion separately from TMDB failure', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suggest-save-'));
  const store = new SuggestionStore(path.join(dir, 'suggestions.json'));
  const original = Module._load;
  const modulePath = require.resolve('../dist/commands/suggest.js');
  Module._load = function(request, parent, isMain) {
    if (request === '../store') return { ...require('../dist/store.js'), store };
    if (request === '../services/scheduler') return { getScheduler: () => ({ async reconcileCycle() {} }) };
    if (request === '../services/tmdb') return { getTMDB: () => ({ async searchMovie() { return { id: 1, title: 'Arrival', year: 2016, rating: 8 }; } }) };
    return original.call(this, request, parent, isMain);
  };
  t.after(() => { Module._load = original; delete require.cache[modulePath]; fs.rmSync(dir, { recursive: true, force: true }); });
  t.mock.method(console, 'error', () => {});
  t.mock.method(fs, 'renameSync', () => { throw new Error('disk failure'); });
  const { suggestCommand } = require(modulePath);
  const result = await suggestCommand('Arrival', 'user', 'Gummy');
  assert.match(result.text, /could not be saved/i);
  assert.doesNotMatch(result.text, /Added|searching/i);
  assert.equal(store.getSuggestionCount(), 0);
});
