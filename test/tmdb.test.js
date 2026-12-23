const assert = require('node:assert/strict');
const axios = require('axios');
const test = require('node:test');
const { TMDBService } = require('../dist/services/tmdb.js');
const details = { id: 1, title: 'Arrival', release_date: '2016-01-01', vote_average: 8, overview: 'Movie', poster_path: null, imdb_id: null };
for (const stage of ['search', 'details']) {
  test(`stalled ${stage} request is bounded and does not expose credentials`, async (t) => {
    const logs = [];
    t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
    t.mock.method(axios, 'get', async (url, options) => {
      if (stage === 'details' && url.endsWith('/search/movie')) return { data: { results: [{ id: 1 }] } };
      assert.ok(options.timeout > 0 && options.timeout <= 10000);
      assert.ok(options.signal instanceof AbortSignal);
      const error = new Error('api_key=SECRET');
      error.config = { params: { api_key: 'SECRET' } }; error.code = 'ECONNABORTED';
      throw error;
    });
    await assert.rejects(new TMDBService('SECRET').searchMovie('Arrival'), /Failed to search/);
    assert.doesNotMatch(logs.join('\n'), /SECRET/);
  });
}
for (const [label, search, movie, expected] of [
  ['success', { results: [{ id: 1 }] }, details, 'Arrival'],
  ['no match', { results: [] }, null, null],
  ['invalid search', { results: 'bad' }, details, 'error'],
  ['invalid details', { results: [{ id: 1 }] }, { ...details, title: undefined }, 'error'],
  ['network error', null, null, 'error'],
]) {
  test(`TMDB ${label}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    t.mock.method(axios, 'get', async url => {
      if (!search) throw new Error('offline');
      return { data: url.endsWith('/search/movie') ? search : movie };
    });
    const result = new TMDBService('key').searchMovie('Arrival');
    if (expected === 'error') await assert.rejects(result, /Failed to search/);
    else assert.equal((await result)?.title ?? null, expected);
  });
}
