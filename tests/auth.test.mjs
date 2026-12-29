import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Catalog } from '../src/catalog.mjs';

function seed(catalog) {
  catalog.store({
    id: 'tt0133093', type: 'movie', title: 'The Matrix', year: '1999',
    tmdbId: 603, poster: '', backdrop: '', logo: '', description: '',
    runtime: '', genres: ['Action', 'Sci-Fi'], rating: 8.7,
  });
  catalog.store({
    id: 'tt1375666', type: 'movie', title: 'Inception', year: '2010',
    tmdbId: 27205, poster: '', backdrop: '', logo: '', description: '',
    runtime: '', genres: ['Action', 'Sci-Fi'], rating: 8.8,
  });
}

test('signed-in profiles keep watchlist, progress, and watched state separate', t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  seed(catalog);

  catalog.save('tt0133093', true, 'user_alice01');
  catalog.progress('tt0133093', 400, 3600, 'user_alice01');
  catalog.markWatched('tt1375666', true, 'user_alice01');

  catalog.save('tt0133093', true, 'user_bob0002');
  catalog.progress('tt0133093', 900, 3600, 'user_bob0002');

  assert.deepEqual(catalog.library('user_alice01').saved.map(item => item.id), ['tt0133093']);
  assert.deepEqual(catalog.library('user_bob0002').saved.map(item => item.id), ['tt0133093']);
  assert.equal(catalog.position('tt0133093', 'user_alice01').seconds, 400);
  assert.equal(catalog.position('tt0133093', 'user_bob0002').seconds, 900);
  assert.equal(catalog.position('tt1375666', 'user_alice01').seconds, 3600);
  assert.equal(catalog.position('tt1375666', 'user_bob0002'), null);

  catalog.save('tt0133093', false, 'user_alice01');
  catalog.clearPosition('tt0133093', 'user_alice01');
  assert.equal(catalog.library('user_alice01').saved.some(item => item.id === 'tt0133093'), false);
  assert.equal(catalog.position('tt0133093', 'user_alice01'), null);
  assert.equal(catalog.library('user_bob0002').saved.some(item => item.id === 'tt0133093'), true);
  assert.equal(catalog.position('tt0133093', 'user_bob0002').seconds, 900);

  catalog.markWatched('tt1375666', false, 'user_alice01');
  assert.equal(catalog.position('tt1375666', 'user_alice01'), null);
});

test('first Clerk account claims the pre-sign-in library once, and later accounts start empty', t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  seed(catalog);

  // Simulate a database written before accounts existed.
  catalog.save('tt0133093', true);
  catalog.progress('tt0133093', 640, 3600);

  assert.equal(catalog.claimLegacyProfile('user_alice01'), true);
  const alice = catalog.library('user_alice01');
  assert.deepEqual(alice.saved.map(item => item.id), ['tt0133093']);
  assert.equal(alice.recent.find(item => item.id === 'tt0133093').seconds, 640);

  assert.equal(catalog.claimLegacyProfile('user_bob0002'), false);
  assert.deepEqual(catalog.library('user_bob0002'), { saved: [], recent: [] });

  // The legacy rows remain untouched for rollback to an older build.
  assert.deepEqual(catalog.library().saved.map(item => item.id), ['tt0133093']);
});
