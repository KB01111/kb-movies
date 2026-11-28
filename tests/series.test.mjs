import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Catalog } from '../src/catalog.mjs';
import { nextEpisode, normalizeEpisodes, playbackKey } from '../src/episodes.mjs';
import { embedSources } from '../src/selection.mjs';

const seriesId = 'tt0903747';
const movieId = 'tt0133093';
const episodeKey = (season, episode) => `${seriesId}:${season}:${episode}`;
const videos = [
  { id: episodeKey(0, 1), season: 0, number: 1, name: 'Bonus episode' },
  { id: episodeKey(2, 2), season: 2, episode: 2, title: 'Upcoming', released: '2100-01-01' },
  { id: episodeKey(2, 1), season: 2, episode: 1, title: 'Season two' },
  { id: episodeKey(1, 1), season: 1, episode: 1, title: 'Pilot' },
  { id: `${movieId}:3:1`, season: 3, episode: 1, title: 'Wrong series' },
  { id: episodeKey(1, 1), season: 1, episode: 1, title: 'Duplicate' },
];

test('canonical episode keys, season ordering, and next playable episode', () => {
  const episodes = normalizeEpisodes(seriesId, videos);
  assert.deepEqual(episodes.map(item => item.key), [episodeKey(1, 1), episodeKey(2, 1), episodeKey(2, 2), episodeKey(0, 1)]);
  assert.equal(nextEpisode(episodes, episodes[0])?.key, episodeKey(2, 1));
  assert.equal(nextEpisode(episodes, episodes[1]), null);
  assert.equal(playbackKey(`${seriesId}:02:1`), null);
  assert.deepEqual(playbackKey(movieId), { type: 'movie', id: movieId });
  assert.deepEqual(playbackKey(episodeKey(0, 1)), { type: 'series', id: seriesId, season: 0, episode: 1 });
});

test('Rive embed uses TV identity and the selected season and episode', () => {
  const directory = [{ domain: 'www.rivestream.app', url: 'https://www.rivestream.app/', name: 'Rive' }];
  assert.equal(embedSources(directory, 1396, { season: 2, episode: 1 })[0].url,
    'https://watch.rivestream.app/embed?type=tv&id=1396&season=2&episode=1');
  assert.equal(embedSources(directory, 1396, { season: 0, episode: 1 })[0].url,
    'https://watch.rivestream.app/embed?type=tv&id=1396&season=0&episode=1');
});

test('series and movies share the library while episode progress and availability stay independent', async t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  const show = { id: seriesId, type: 'series', name: 'Breaking Bad', moviedb_id: 1396, videos };
  const film = { id: movieId, title: 'The Matrix', tmdbId: 603, description: 'Legacy movie' };
  catalog.store(film);
  catalog.progress(movieId, 120, 6000);
  let episodeFetches = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/catalog/series/')) return Response.json({ metas: [show] });
    if (url.includes('/meta/series/')) {
      episodeFetches += 1;
      return Response.json({ meta: show });
    }
    throw new Error(`Unexpected URL: ${url}`);
  });

  assert.equal((await catalog.browse('popular', 'Breaking Bad', 0, 'series')).items[0].type, 'series');
  catalog.save(seriesId, true);
  assert.equal(catalog.library().saved[0].type, 'series');
  assert.equal((await catalog.playback(movieId)).title.title, film.title);
  assert.equal((await catalog.seriesDetails(seriesId)).suggestedKey, episodeKey(1, 1));
  assert.equal((await catalog.playback(episodeKey(1, 1))).next.key, episodeKey(2, 1));
  await assert.rejects(catalog.playback(episodeKey(2, 2)), /Episode unavailable/);
  await assert.rejects(catalog.playback(episodeKey(2, 100)), /Episode unavailable/);
  assert.equal(episodeFetches, 1);

  catalog.progress(episodeKey(1, 1), 200, 3000);
  assert.equal(catalog.position(episodeKey(2, 1)), null);
  assert.equal(catalog.library().recent.find(item => item.id === seriesId).resumeEpisode.key, episodeKey(1, 1));
  catalog.progress(episodeKey(1, 1), 3000, 3000);
  const complete = await catalog.seriesDetails(seriesId);
  assert.equal(complete.episodes[0].watched, true);
  assert.equal(complete.suggestedKey, episodeKey(2, 1));
  assert.equal(catalog.library().recent.find(item => item.id === seriesId).resumeEpisode.key, episodeKey(2, 1));
  assert.equal(catalog.library().recent.find(item => item.id === movieId).seconds, 120);
});
