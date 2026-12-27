import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Catalog } from '../src/catalog.mjs';
import { nextEpisode, nextReleaseAt, normalizeEpisodes, playbackKey, released, releaseRefreshDue } from '../src/episodes.mjs';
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

test('episodes unlock from the start of their local release day instead of the exact air time', () => {
  const aired = new Date(2026, 11, 4, 11, 0, 0).getTime();
  const dayStart = new Date(2026, 11, 4).getTime();
  const episode = { aired };
  assert.equal(released(episode, dayStart - 1), false);
  assert.equal(released(episode, dayStart), true);
  assert.equal(released(episode, aired), true);
  assert.equal(released({ aired: null }, 0), true);
});

test('date-only air dates keep their calendar day in the local time zone', () => {
  const [episode] = normalizeEpisodes('tt1234567', [
    { id: 'tt1234567:1:1', season: 1, number: 1, firstAired: '2026-12-04' },
  ]);
  assert.equal(episode.aired, new Date(2026, 11, 4).getTime());
});

test('out-of-range date-only air dates are not rolled into another day', () => {
  const episodes = normalizeEpisodes('tt1234567', [
    { id: 'tt1234567:1:1', season: 1, number: 1, firstAired: '2026-02-29' },
    { id: 'tt1234567:1:2', season: 1, number: 2, firstAired: '2026-04-31' },
    { id: 'tt1234567:1:3', season: 1, number: 3, firstAired: '2026-12-04' },
    { id: 'tt1234567:1:4', season: 1, number: 4, firstAired: '2024-02-29' },
  ]);
  assert.equal(episodes[0].aired, null);
  assert.equal(episodes[1].aired, null);
  assert.equal(episodes[2].aired, new Date(2026, 11, 4).getTime());
  assert.equal(episodes[3].aired, new Date(2024, 1, 29).getTime());
});

test('a series refreshes when an episode release day or air time arrives', () => {
  const aired = new Date(2026, 11, 4, 11, 0, 0).getTime();
  const dayStart = new Date(2026, 11, 4).getTime();
  const episodes = [{ aired }];
  assert.equal(releaseRefreshDue(episodes, dayStart - 1, dayStart), true);
  assert.equal(releaseRefreshDue(episodes, dayStart, dayStart + 60_000), false);
  assert.equal(releaseRefreshDue(episodes, aired - 60_000, aired), true);
  assert.equal(releaseRefreshDue(episodes, aired, aired + 60_000), false);
  assert.equal(releaseRefreshDue([{ aired: null }], 0, aired), false);
});

test('an open episode list can schedule its next release refresh', () => {
  const dayStart = new Date(2026, 11, 4).getTime();
  const aired = new Date(2026, 11, 4, 11, 0, 0).getTime();
  const nextDay = new Date(2026, 11, 11).getTime();
  const nextAired = new Date(2026, 11, 11, 11, 0, 0).getTime();
  assert.equal(nextReleaseAt([{ aired }], dayStart - 1), dayStart);
  assert.equal(nextReleaseAt([{ aired }], dayStart), null);
  assert.equal(nextReleaseAt([{ aired }, { aired: nextAired }], dayStart - 1), dayStart);
  assert.equal(nextReleaseAt([{ aired: nextAired }, { aired }], dayStart), nextDay);
});

test('Tulsa King season 4 episode 8 is playable on release day while later episodes stay locked', async t => {
  const dayStart = new Date(2026, 11, 4).getTime();
  const airTime = new Date(2026, 11, 4, 11, 0, 0).getTime();
  let now = dayStart - 3_600_000;
  t.mock.method(Date, 'now', () => now);
  let episodeTitle = 'Storm Front';
  let episodeFetches = 0;
  const meta = () => ({
    id: 'tt16358384', type: 'series', name: 'Tulsa King', imdb_id: 'tt16358384',
    videos: [
      { id: 'tt16358384:4:7', season: 4, episode: 7, name: 'Black Diamonds', released: new Date(2026, 10, 27, 11).toISOString() },
      { id: 'tt16358384:4:8', season: 4, episode: 8, name: episodeTitle, released: new Date(airTime).toISOString() },
      { id: 'tt16358384:4:9', season: 4, episode: 9, name: 'Nerved Up', released: new Date(2026, 11, 11, 11).toISOString() },
    ],
  });
  t.mock.method(globalThis, 'fetch', async url => {
    if (!url.includes('/meta/series/tt16358384')) throw new Error(`Unexpected URL: ${url}`);
    episodeFetches += 1;
    return Response.json({ meta: meta() });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  const before = await catalog.seriesDetails('tt16358384');
  assert.equal(before.episodes.find(episode => episode.key === 'tt16358384:4:8').playable, false);
  assert.equal(before.nextRefreshAt, dayStart);
  assert.equal(episodeFetches, 1);

  episodeTitle = 'Storm Front (release day)';
  now = dayStart + 60_000;
  const releaseDay = await catalog.seriesDetails('tt16358384');
  const episode = releaseDay.episodes.find(item => item.key === 'tt16358384:4:8');
  assert.equal(episode.playable, true);
  assert.equal(episode.title, 'Storm Front (release day)');
  assert.equal(releaseDay.nextRefreshAt, airTime);
  assert.equal(episodeFetches, 2);
  assert.equal(releaseDay.episodes.find(item => item.key === 'tt16358384:4:9').playable, false);

  await catalog.seriesDetails('tt16358384');
  assert.equal(episodeFetches, 2);

  now = airTime;
  const aired = await catalog.seriesDetails('tt16358384');
  assert.equal(aired.nextRefreshAt, new Date(2026, 11, 11).getTime());
  assert.equal(episodeFetches, 3);
});

test('a failed refresh serves expired series data with a retry deadline until backoff ends', async t => {
  const dayStart = new Date(2026, 11, 4).getTime();
  const airTime = new Date(2026, 11, 4, 11, 0, 0).getTime();
  let now = dayStart - 7 * 3_600_000;
  t.mock.method(Date, 'now', () => now);
  let failing = false;
  let episodeFetches = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    episodeFetches += 1;
    if (failing) throw new Error('offline');
    return Response.json({ meta: {
      id: 'tt16358384', type: 'series', name: 'Tulsa King', imdb_id: 'tt16358384',
      videos: [
        { id: 'tt16358384:4:8', season: 4, episode: 8, name: 'Storm Front', released: new Date(airTime).toISOString() },
      ],
    } });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  await catalog.seriesDetails('tt16358384');
  assert.equal(episodeFetches, 1);

  failing = true;
  now = airTime;
  const failed = await catalog.seriesDetails('tt16358384');
  assert.equal(failed.stale, true);
  assert.equal(failed.retryAt, now + 60_000);
  assert.equal(failed.nextRefreshAt, null);
  assert.equal(failed.episodes[0].playable, true);
  assert.equal(episodeFetches, 2);

  now = failed.retryAt - 1;
  const backedOff = await catalog.seriesDetails('tt16358384');
  assert.equal(backedOff.stale, true);
  assert.equal(backedOff.retryAt, failed.retryAt);
  assert.equal(episodeFetches, 2);

  now = failed.retryAt;
  failing = false;
  const recovered = await catalog.seriesDetails('tt16358384');
  assert.equal(recovered.stale, false);
  assert.equal(recovered.retryAt, null);
  assert.equal(episodeFetches, 3);

  now += 6 * 3_600_000;
  assert.equal((await catalog.seriesDetails('tt16358384')).stale, false);
  assert.equal(episodeFetches, 4);
});

test('enrichMissingTmdb requires confirmed IMDb ids locally, overlays during retry backoff, and inspects detail-only search cards', async t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  // Local provider_item without imdbId must not be adopted without confirmation.
  catalog.store({ id: 'tt10709628', type: 'series', title: 'Astartes', year: '2018', tmdbId: null, providers: [] });
  catalog.upsertProviderItem.run(
    'cno', 'series', '345777', 'tt10709628', 'Astartes', 'astartes', '2018',
    'https://cno.to/show/345777',
    JSON.stringify({ tmdbId: 345777, maxQuality: '4K' }),
    Date.now(),
  );
  // Seed matching imdbId row on another provider to verify local confirmed hit resolves without network.
  catalog.upsertProviderItem.run(
    'bikiniflix', 'series', '345777', 'tt10709628', 'Astartes', 'astartes', '2018',
    'https://bikiniflix.xyz/watch/tv/345777',
    JSON.stringify({ tmdbId: 345777, imdbId: 'tt10709628', maxQuality: '4K' }),
    Date.now(),
  );
  const localEnriched = await catalog.enrichMissingTmdb({
    id: 'tt10709628', type: 'series', title: 'Astartes', year: '2018', tmdbId: null, providers: [],
  });
  assert.equal(localEnriched.tmdbId, 345777);
  assert.deepEqual(localEnriched.providers.map(p => p.id), ['bikiniflix']);

  // Cached series entry overlays updated tmdbId and providers from the movie table,
  // including during the stale retry-backoff window.
  catalog.writeCache.run('series:tt10709628', Date.now(), JSON.stringify({
    title: { id: 'tt10709628', type: 'series', title: 'Astartes', year: '2018', tmdbId: null, providers: [] },
    episodes: [{ key: 'tt10709628:2:1', season: 2, episode: 1, title: 'Episode #2.1', aired: null }],
  }));
  const pb = await catalog.playback('tt10709628:2:1');
  assert.equal(pb.title.tmdbId, 345777);
  assert.deepEqual(pb.providerRefs.map(p => p.id), ['bikiniflix']);

  const retryDeadline = Date.now() + 30_000;
  catalog.seriesRetryAt.set('series:tt10709628', retryDeadline);
  const staleSeries = await catalog.series('tt10709628');
  assert.equal(staleSeries.stale, true);
  assert.equal(staleSeries.retryAt, retryDeadline);
  assert.equal(staleSeries.episodes.length, 1);
  assert.equal(staleSeries.title.tmdbId, 345777);
  assert.deepEqual(staleSeries.title.providers.map(p => p.id), ['bikiniflix']);

  // Network fallback ignores unverified local row, confirms IMDb id from adapter details,
  // and rejects mismatched IMDb ids.
  let detailImdb = 'tt9999999';
  let detailCalls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('cno.to/api/search')) {
      return Response.json({
        results: [{ id: '345777', title: 'Astartes', year: '2018', type: 'tv' }],
        totalPages: 1,
      });
    }
    if (href.includes('cno.to/api/tv/345777') && !href.includes('/season/')) {
      detailCalls += 1;
      return Response.json({
        id: 345777, type: 'tv', title: 'Astartes', year: 2018, imdbId: detailImdb, seasonList: [],
      });
    }
    if (href.includes('fli.cx/search')) {
      return new Response('<a href="/tv/astartes-2018"><img alt="Astartes" src="https://img.example/a.jpg"></a>', {
        status: 200, headers: { 'content-type': 'text/html' },
      });
    }
    if (href.includes('fli.cx/tv/astartes-2018')) {
      return new Response(
        '<meta property="og:title" content="Astartes · Flicx"><script>window.__DATA={"imdb":"tt10709628","tmdb_id":345777}</script>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    return new Response('', { status: 404 });
  });

  const mismatchCatalog = new Catalog(':memory:');
  t.after(() => mismatchCatalog.db.close());
  const baseTitle = { id: 'tt10709628', type: 'series', title: 'Astartes', year: '2018', tmdbId: null, providers: [] };
  mismatchCatalog.store(baseTitle);
  mismatchCatalog.upsertProviderItem.run(
    'cno', 'series', '345777', 'tt10709628', 'Astartes', 'astartes', '2018',
    'https://cno.to/show/345777',
    JSON.stringify({ tmdbId: 345777, maxQuality: '4K' }),
    Date.now(),
  );
  const flicxOnlyCatalog = new Catalog(':memory:');
  t.after(() => flicxOnlyCatalog.db.close());
  flicxOnlyCatalog.store(baseTitle);

  // Confirm detail-only search cards (flicx has null imdbId/tmdbId on search) still enrich via details().
  const flicxEnriched = await flicxOnlyCatalog.enrichMissingTmdb(baseTitle);
  assert.equal(flicxEnriched.tmdbId, 345777);
  assert.ok(flicxEnriched.providers.some(p => p.id === 'flicx'));

  // Now isolate cno mismatch rejection by returning empty from fli.cx.
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('cno.to/api/search')) {
      return Response.json({
        results: [{ id: '345777', title: 'Astartes', year: '2018', type: 'tv' }],
        totalPages: 1,
      });
    }
    if (href.includes('cno.to/api/tv/345777') && !href.includes('/season/')) {
      detailCalls += 1;
      return Response.json({
        id: 345777, type: 'tv', title: 'Astartes', year: 2018, imdbId: detailImdb, seasonList: [],
      });
    }
    return new Response('', { status: 404 });
  });
  detailCalls = 0;
  const rejected = await mismatchCatalog.enrichMissingTmdb(baseTitle);
  assert.equal(rejected.tmdbId, null);
  assert.equal(detailCalls, 1);

  // Cooldown avoids repeating failed lookups immediately.
  await mismatchCatalog.enrichMissingTmdb(baseTitle);
  assert.equal(detailCalls, 1);

  // Once the cooldown expires and details confirm the IMDb id, tmdbId is stored.
  detailImdb = 'tt10709628';
  mismatchCatalog.seriesEnrichRetryAt.clear();
  const confirmed = await mismatchCatalog.enrichMissingTmdb(baseTitle);
  assert.equal(confirmed.tmdbId, 345777);
  assert.deepEqual(confirmed.providers.map(p => p.id), ['cno']);
  assert.equal(JSON.parse(mismatchCatalog.readMovie.get('tt10709628').data).tmdbId, 345777);
});
