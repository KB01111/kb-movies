import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Catalog, settleWithin } from '../src/catalog.mjs';
import { normalizeEpisodes } from '../src/episodes.mjs';
import { canonicalGenre, canonicalGenres } from '../src/genres.mjs';
import { isIndianOrigin } from '../src/region.mjs';
import { bingebangAdapter } from '../src/providers/bingebang.mjs';

const movie = (id, title, year, genres, extra = {}) => ({
  id, type: 'movie', title, year, genres, tmdbId: null,
  poster: '', backdrop: '', logo: '', description: '', runtime: '', rating: 7.5, ...extra,
});

test('provider genre spellings map onto one set of categories', () => {
  assert.equal(canonicalGenre('Science Fiction'), 'Sci-Fi');
  assert.equal(canonicalGenre('sci-fi'), 'Sci-Fi');
  assert.equal(canonicalGenre('ACTION'), 'Action');
  assert.equal(canonicalGenre('Anime'), 'Animation');
  assert.equal(canonicalGenre('Nonsense'), '');
  assert.deepEqual(canonicalGenres(['Science Fiction', 'action', 'Drama', 'Drama']), ['Sci-Fi', 'Action', 'Drama']);
});

test('Indian titles are recognised from country and language metadata', () => {
  assert.equal(isIndianOrigin({ country: 'India' }), true);
  assert.equal(isIndianOrigin({ country: 'United States, India' }), true);
  assert.equal(isIndianOrigin({ origin_country: ['IN'] }), true);
  assert.equal(isIndianOrigin({ original_language: 'hi' }), true);
  assert.equal(isIndianOrigin({ language: 'Tamil' }), true);
  assert.equal(isIndianOrigin({ country: 'United States', original_language: 'en' }), false);
  assert.equal(isIndianOrigin({ country: 'United Kingdom' }), false);
  assert.equal(isIndianOrigin(null), false);
});

test('the local index ranks the exact title first and browses by category', () => {
  const catalog = new Catalog(':memory:');
  try {
    // The sequel is rated higher, so only relevance can put the exact title first,
    // and only rating order can put the sequel first when browsing the category.
    catalog.store(movie('tt0133093', 'The Matrix', '1999', ['Action', 'Sci-Fi'], { rating: 7.1 }));
    catalog.store(movie('tt0234215', 'The Matrix Reloaded', '2003', ['Action', 'Sci-Fi'], { rating: 8.4 }));
    catalog.store(movie('tt0109830', 'Forrest Gump', '1994', ['Drama', 'Romance'], { rating: 8.8 }));

    assert.equal(catalog.searchLocal('the matrix')[0].id, 'tt0133093');
    assert.equal(catalog.searchLocal('matrix').length, 2);
    assert.equal(catalog.searchLocal('matr').length, 2);
    assert.deepEqual(catalog.searchLocal('matrix rel').map(item => item.id), ['tt0234215']);
    assert.deepEqual(catalog.searchLocal('matrix', { type: 'series' }), []);
    assert.deepEqual(catalog.searchLocal('matrix', { genre: 'Drama' }), []);
    assert.deepEqual(catalog.browseLibrary({ genre: 'Romance' }).map(item => item.id), ['tt0109830']);
    assert.deepEqual(catalog.browseLibrary({ genre: 'Sci-Fi', type: 'movie' }).map(item => item.id),
      ['tt0234215', 'tt0133093']);
  } finally {
    catalog.db.close();
  }
});

test('an Indian title stays stored but never returns from search, categories or provider ingestion', () => {
  const catalog = new Catalog(':memory:');
  try {
    catalog.store(movie('tt9000001', 'Mumbai Express', '2023', ['Action'], { country: 'India' }));
    assert.deepEqual(catalog.searchLocal('mumbai'), []);
    assert.deepEqual(catalog.browseLibrary({ genre: 'Action' }), []);

    // A provider row for the same title inherits the stored origin and is rejected.
    const ingested = catalog.ingestProviderItem({
      provider: 'cno', externalId: '424242', type: 'movie', title: 'Mumbai Express', year: '2023',
      imdbId: 'tt9000001', genres: ['Action'], pageUrl: 'https://cno.to/movie/424242',
    });
    assert.equal(ingested, null);

    // A provider-only row that carries the language is rejected as well.
    const rejected = catalog.ingestProviderItem({
      provider: 'play4u', externalId: '515151', type: 'movie', title: 'Monsoon Wedding', year: '2001',
      original_language: 'hi', genres: ['Drama'], pageUrl: 'https://play4u.org/watch/515151',
    });
    assert.equal(rejected, null);
  } finally {
    catalog.db.close();
  }
});

test('browsing a category asks Cinemeta for that genre and drops Indian titles', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async url => {
    seen.push(String(url));
    return Response.json({ metas: [
      { type: 'movie', id: 'tt1000001', name: 'Mumbai Action', year: '2024', country: 'India', genres: ['Action'] },
      { type: 'movie', id: 'tt1000002', name: 'Action Abroad', year: '2024', country: 'United States', genres: ['Action'], moviedb_id: 11 },
      { type: 'movie', id: 'tt1000003', name: 'Quiet Drama', year: '2024', country: 'France', genres: ['Drama'], moviedb_id: 12 },
    ] });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  const action = await catalog.browseCatalog({ section: 'popular', genre: 'Action' });
  assert.deepEqual(action.items.map(item => item.title), ['Action Abroad']);
  assert.ok(seen.some(url => url.includes('/catalog/movie/top/genre=Action&skip=0.json')), seen.join('\n'));

  const releases = await catalog.browseCatalog({ section: 'new', genre: 'Action' });
  assert.deepEqual(releases.items.map(item => item.title), ['Action Abroad']);
  assert.ok(seen.some(url => /\/catalog\/movie\/year\/genre=\d{4}&skip=0\.json/.test(url)), seen.join('\n'));
});

test('search still answers from the local index when every provider is offline', async t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  catalog.store(movie('tt0068646', 'The Godfather', '1972', ['Crime'], { rating: 9.2 }));
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });

  const result = await catalog.browseCatalog({ section: 'popular', query: 'godfather' });
  assert.deepEqual(result.items.map(item => item.title), ['The Godfather']);
});

test('an origin detected from language stays excluded despite a foreign country', () => {
  const catalog = new Catalog(':memory:');
  try {
    catalog.store({
      id: 'tt9000002', type: 'movie', title: 'Monsoon Wedding', year: '2001',
      country: 'United States', genres: ['Drama'], rating: 7.4,
    });
    assert.equal(catalog.browseLibrary({ genre: 'Drama' }).length, 1);

    // The record keeps its real country; the exclusion is its own flag, because the
    // language that gave the origin away is not stored on the title.
    catalog.markIndianOrigin({ imdb_id: 'tt9000002', name: 'Monsoon Wedding', country: 'United States', language: 'hi' });

    assert.deepEqual(catalog.searchLocal('monsoon'), []);
    assert.deepEqual(catalog.browseLibrary({ genre: 'Drama' }), []);
    assert.equal(catalog.ingestProviderItem({
      provider: 'cno', externalId: '700001', type: 'movie', title: 'Monsoon Wedding', year: '2001',
      imdbId: 'tt9000002', genres: ['Drama'], pageUrl: 'https://cno.to/movie/700001',
    }), null);
  } finally {
    catalog.db.close();
  }
});

test('bingebangAdapter.search falls back to the search page and keeps reordered matches', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async url => {
      const href = String(url);
      const html = href.includes('/search')
        ? '<a href="/movie/watch/dune-part-two-2024-abc123"><img alt="Dune Part Two" src="/img.jpg"></a>'
        : '<html><body>no cards here</body></html>';
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
    };
    // "Part Dune" is not a contiguous substring of the title, so only token matching finds it.
    const res = await bingebangAdapter.search({ query: 'Part Dune', type: 'movie' });
    assert.deepEqual(res.items.map(item => item.title), ['Dune Part Two']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('local browsing pages past 400 rows and the offline fallback keeps the offset', async t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  for (let index = 0; index < 500; index += 1) {
    catalog.store({
      id: `tt${1000000 + index}`, type: 'movie', title: `Library Title ${index}`, year: '2021',
      genres: ['Drama'], rating: 5,
      // Every tenth title is excluded, so each page has to read past filtered rows.
      ...(index % 10 === 0 ? { country: 'India' } : {}),
    });
  }

  const page = catalog.browseLibrary({ genre: 'Drama', limit: 20, offset: 400 });
  assert.equal(page.length, 20);
  assert.equal(new Set(page.map(item => item.id)).size, 20);

  const tail = catalog.browseLibrary({ genre: 'Drama', limit: 20, offset: 440 });
  assert.equal(tail.length, 10);
  assert.equal(page.some(item => tail.some(other => other.id === item.id)), false);

  // Cinemeta failing at a deep offset must still answer from the index there.
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const offline = await catalog.browse('popular', '', 400, 'movie', 'Drama');
  assert.equal(offline.stale, true);
  assert.equal(offline.items.length, 50);
});

test('a Cinemeta title without genres is not a category match', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ metas: [
    { type: 'movie', id: 'tt1000010', name: 'Unclassified Title', year: '2024', country: 'United States', genres: [] },
    { type: 'movie', id: 'tt1000011', name: 'Action Abroad', year: '2024', country: 'United States', genres: ['Action'] },
  ] }));
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  // The year catalogue is filtered locally, so a title with no genres must not slip
  // into a category page even though adapter rows without genres are kept.
  const page = await catalog.browseCatalog({ section: 'new', genre: 'Action' });
  assert.deepEqual(page.items.map(item => item.title), ['Action Abroad']);
});

test('a provider that never answers is left out of the page and cached for the next one', async t => {
  let slowCalls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('cno.to/api/search')) {
      slowCalls += 1;
      // The first answer arrives long after the page's deadline.
      if (slowCalls === 1) await new Promise(resolve => setTimeout(resolve, 800));
      return Response.json({ results: [{ id: '603', title: 'The Matrix', year: '1999', type: 'movie' }] });
    }
    return Response.json({ metas: [
      { type: 'movie', id: 'tt0133093', moviedb_id: 603, name: 'The Matrix', year: '1999', country: 'United States' },
    ] });
  });

  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  // The page answers without the hanging adapter, and names it instead of failing.
  const started = Date.now();
  const first = await catalog.browseCatalog({
    section: 'popular', query: 'matrix', type: 'movie', fanoutDeadlineMs: 40,
  });
  assert.ok(Date.now() - started < 300, `the page waited ${Date.now() - started}ms for the slow provider`);
  assert.deepEqual(first.items.map(item => item.title), ['The Matrix']);
  assert.equal(first.providerStatus.cno, 'pending');

  // The request that missed the deadline finished in the background, so the next
  // page reads its rows from the cache instead of asking again.
  await new Promise(resolve => setTimeout(resolve, 900));
  const second = await catalog.browseCatalog({ section: 'popular', query: 'matrix', type: 'movie' });
  assert.notEqual(second.providerStatus.cno, 'pending');
  assert.equal(slowCalls, 1);
});

test('settleWithin substitutes a marker for a task that misses the deadline', async () => {
  const quick = Promise.resolve({ items: [{ id: 'a' }] });
  const stuck = new Promise(() => {});
  const [first, second] = await settleWithin([quick, stuck], 30);
  assert.deepEqual(first, { items: [{ id: 'a' }] });
  assert.equal(typeof second, 'symbol');
});

test('non-Latin titles are indexed, searchable and kept distinct by year', async t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  catalog.store(movie('tt9000101', '千と千尋の神隠し', '2001', ['Animation']));
  catalog.store(movie('tt9000102', 'もののけ姫', '2001', ['Animation']));

  assert.deepEqual(catalog.searchLocal('神隠し').map(item => item.id), ['tt9000101']);
  assert.deepEqual(catalog.searchLocal('もののけ').map(item => item.id), ['tt9000102']);

  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('cno.to/api/search')) {
      return Response.json({ results: [{ id: '777', title: 'もののけ姫', year: '2001', type: 'movie' }] });
    }
    if (href.includes('v3-cinemeta')) {
      return Response.json({ metas: [
        { type: 'movie', id: 'tt9000101', name: '千と千尋の神隠し', year: '2001', country: 'Japan' },
      ] });
    }
    return Response.json({});
  });

  const result = await catalog.browseCatalog({ section: 'popular', query: '2001', type: 'movie' });
  assert.equal(new Set(result.items.map(item => item.id)).size, 2);
  assert.ok(result.items.some(item => item.title === '千と千尋の神隠し'));
  assert.ok(result.items.some(item => item.title === 'もののけ姫'));
});

test('index migration rebuilds stored provider_item norm_title keys', t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  catalog.store(movie('tt0211915', 'Amélie', '2001', ['Comedy']));
  catalog.upsertProviderItem.run(
    'cno', 'movie', '194', 'tt0211915', 'Amélie', 'am lie', '2001', '', '{}', Date.now(),
  );
  catalog.db.prepare("INSERT OR REPLACE INTO meta VALUES ('index', '1')").run();
  catalog.migrateIndex();

  const row = catalog.db.prepare(
    "SELECT norm_title FROM provider_item WHERE provider = 'cno' AND external_id = '194'",
  ).get();
  assert.equal(row.norm_title, 'amélie');
});

test('browsing fans out to every adapter with catalog capability', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    seen.push(href);
    if (href.includes('cno.to')) return Response.json({ results: [], totalPages: 1 });
    if (href.includes('play4u.org')) return Response.json({ items: [], pages: 1 });
    if (href.includes('v3-cinemeta')) return Response.json({ metas: [] });
    return new Response('<html><body>no cards</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  await catalog.browseCatalog({ section: 'popular', type: 'movie', fanoutDeadlineMs: 2_000 });
  assert.ok(seen.some(url => url.startsWith('https://bikiniflix.xyz/')), 'bikiniflix browse was not requested');
  assert.ok(seen.some(url => url.startsWith('https://cno.to/')), 'cno browse was not requested');
  assert.ok(seen.some(url => url.startsWith('https://play4u.org/')), 'play4u browse was not requested');
  assert.ok(seen.some(url => url.startsWith('https://bingebang.sx/')), 'bingebang browse was not requested');
  assert.ok(seen.some(url => url.startsWith('https://fli.cx/')), 'flicx browse was not requested');
});

test('a blocked provider search preserves challenge status across stale cache and concurrent callers', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('cno.to/api/search')) {
      await new Promise(resolve => setTimeout(resolve, 25));
      return new Response('<title>Just a moment...</title>', {
        status: 403, headers: { 'content-type': 'text/html' },
      });
    }
    return Response.json({ metas: [] });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  // Concurrent all-source and single-source requests share the in-flight cache task.
  const [allRes, singleRes] = await Promise.all([
    catalog.browseCatalog({ query: 'the matrix', source: 'all', type: 'movie' }),
    catalog.browseCatalog({ query: 'the matrix', source: 'cno', type: 'movie' }),
  ]);
  assert.equal(allRes.providerStatus.cno, 'challenge');
  assert.equal(singleRes.providerStatus.cno, 'challenge');

  // Even when an expired cache entry exists (with empty items), challenge is not overwritten.
  catalog.writeCache.run(
    'prov:cno:movie::popular:the matrix:p1',
    0,
    JSON.stringify({ items: [], hasMore: false, nextPage: null }),
  );
  const staleSingle = await catalog.browseCatalog({ query: 'the matrix', source: 'cno', type: 'movie' });
  assert.equal(staleSingle.stale, true);
  assert.equal(staleSingle.providerStatus.cno, 'challenge');

  const staleAll = await catalog.browseCatalog({ query: 'the matrix', source: 'all', type: 'movie' });
  assert.equal(staleAll.providerStatus.cno, 'challenge');
});

test('an explicit provider page is not supplemented with other sources', async t => {
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('cno.to/api/browse')) {
      return Response.json({ results: [{ id: '888', title: 'Dune Part Two', year: '2024', type: 'movie' }], totalPages: 1 });
    }
    return Response.json({ metas: [] });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  catalog.store(movie('tt0133093', 'The Matrix', '1999', ['Action']));

  const result = await catalog.browseCatalog({ section: 'popular', source: 'cno', type: 'movie' });
  assert.deepEqual(result.items.map(item => item.title), ['Dune Part Two']);
});

test('The Continental is added once as a series with its full title and found across connectors', async t => {
  const fullTitle = 'The Continental: From the World of John Wick';
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('v3-cinemeta')) {
      return Response.json({ metas: [
        { type: 'series', id: 'tt6486762', name: 'The Continental', releaseInfo: '2023', poster: 'https://images.metahub.space/poster/small/tt6486762/img' },
      ] });
    }
    if (href.includes('cno.to/api/search')) {
      return Response.json({
        results: [{
          type: 'tv', id: 72710, title: fullTitle, year: 2023,
          genres: ['Crime', 'Drama'], rating: 7.4, poster: '/2urdwqEL9FRkGMKAkhfvWTALG00.jpg',
        }],
        totalPages: 1,
      });
    }
    if (href.includes('play4u.org')) return Response.json({ items: [], pages: 1 });
    if (href.includes('bingebang.sx')) return Response.json({ results: [], total_pages: 1 });
    if (href.includes('fli.cx')) return new Response('<html><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    return Response.json({});
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  // The movie TMDB 72710 (The Host) must not capture the series.
  catalog.store(movie('tt1517260', 'The Host', '2013', ['Sci-Fi'], { tmdbId: 72710 }));

  const result = await catalog.browseCatalog({ section: 'popular', query: fullTitle, type: 'series' });
  const matches = result.items.filter(item => item.id === 'tt6486762' || item.tmdbId === 72710);
  assert.equal(matches.length, 1);
  const series = result.items.find(item => item.id === 'tt6486762');
  assert.ok(series, 'Cinemeta result should keep the IMDb identity');
  assert.equal(series.type, 'series');
  assert.equal(series.tmdbId, 72710);
  assert.equal(series.title, fullTitle);
  assert.ok(series.providers.some(provider => provider.id === 'cno'));

  // Cinemeta may settle after the connector and ingest first; the same result applies.
  const directory = mkdtempSync(join(tmpdir(), 'catalog-alias-'));
  const dbPath = join(directory, 'catalog.db');
  let reverse = new Catalog(dbPath);
  t.after(() => {
    reverse.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const ingested = reverse.ingestProviderItem({
    provider: 'cno', externalId: '72710', type: 'series', title: fullTitle, year: '2023',
    tmdbId: 72710, genres: ['Crime'], pageUrl: 'https://cno.to/show/72710',
  });
  assert.equal(ingested.id, 'src~cno~72710');
  const episodes = normalizeEpisodes(ingested.id, [
    { season: 1, episode: 1, title: 'Pilot' },
    { season: 1, episode: 2, title: 'Second episode' },
  ]);
  reverse.writeCache.run(`series:${ingested.id}`, Date.now(), JSON.stringify({ title: ingested, episodes }));
  const [first, second] = episodes.map(episode => episode.key);
  reverse.progress(first, 120, 2700);
  reverse.progress(second, 180, 2700, 'viewer');
  reverse.save(ingested.id, true, 'viewer');
  const merged = await reverse.browseCatalog({ section: 'popular', query: fullTitle, type: 'series' });
  const mergedSeries = merged.items.find(item => item.id === 'tt6486762');
  assert.ok(mergedSeries);
  assert.equal(mergedSeries.title, fullTitle);
  assert.equal(mergedSeries.tmdbId, 72710);
  assert.ok(mergedSeries.providers.some(provider => provider.id === 'cno'));
  assert.equal(reverse.findProviderByKey.get('cno', 'series', '72710').canonical_id, ingested.id);

  reverse.db.close();
  reverse = new Catalog(dbPath);
  assert.equal(reverse.library().recent[0].resumeEpisode.key, 'tt6486762:1:1');
  assert.equal(reverse.library('viewer').recent[0].resumeEpisode.key, 'tt6486762:1:2');
  assert.deepEqual(reverse.library('viewer').saved[0].aliasIds, [ingested.id]);
  assert.equal(reverse.position(second, 'viewer').seconds, 180);
  assert.equal(reverse.position(second, 'other-viewer'), null);
  const details = await reverse.seriesDetails(ingested.id, 'viewer');
  assert.equal(details.suggestedKey, second);
  assert.equal(details.episodes[1].position.seconds, 180);
  assert.equal(reverse.save(ingested.id, false, 'viewer').saved.length, 0);
  reverse.markWatched(first, true, 'viewer');
  assert.equal(reverse.position('tt6486762:1:1', 'viewer').seconds, 2700);
  reverse.clearPosition(ingested.id, 'viewer');
  assert.equal(reverse.position(first, 'viewer'), null);
  assert.equal(reverse.position(second, 'viewer'), null);
  reverse.progress(first, 240, 2700);
  assert.equal(reverse.position('tt6486762:1:1').seconds, 240);

  const canonicalCache = reverse.readCache.get('series:tt6486762');
  reverse.writeCache.run(`series:${ingested.id}`, Date.now(), JSON.stringify({ title: ingested, episodes: episodes.slice(0, 1) }));
  await reverse.browseCatalog({ section: 'popular', query: fullTitle, type: 'series' });
  assert.deepEqual(reverse.readCache.get('series:tt6486762'), canonicalCache);

  // Offline local search finds it from either spelling of the title, with no duplicate row.
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  assert.deepEqual(catalog.searchLocal(fullTitle, { type: 'series' }).map(item => item.id), ['tt6486762']);
  assert.deepEqual(catalog.searchLocal('The Continental', { type: 'series' }).map(item => item.id), ['tt6486762']);
});

test('browseCatalog keeps provider links without copying unverified TMDB ids and guards excluded relinks and conflicts', async t => {
  let providerImdb = null;
  let cinemetaMetas = [{ type: 'series', id: 'tt10709628', name: 'Astartes', releaseInfo: '2018' }];
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('cno.to/api/search')) {
      return Response.json({
        results: [{ id: '345777', title: 'Astartes', year: '2018', type: 'tv', ...(providerImdb ? { imdbId: providerImdb } : {}) }],
        totalPages: 1,
      });
    }
    if (href.includes('v3-cinemeta')) {
      await new Promise(resolve => setTimeout(resolve, 40));
      return Response.json({ metas: cinemetaMetas });
    }
    return new Response('', { status: 404 });
  });

  // Unverified provider match (no imdbId): link provider, keep tmdbId null, do not relink.
  const unverified = new Catalog(':memory:');
  t.after(() => unverified.db.close());
  const r1 = await unverified.browseCatalog({ section: 'popular', query: 'Astartes', type: 'series' });
  assert.equal(r1.items.length, 1);
  assert.equal(r1.items[0].id, 'tt10709628');
  assert.equal(r1.items[0].tmdbId, null);
  assert.deepEqual(r1.items[0].providers.map(p => p.id), ['cno']);
  assert.equal(JSON.parse(unverified.readMovie.get('tt10709628').data).tmdbId, null);
  assert.equal(unverified.db.prepare(
    "SELECT canonical_id FROM provider_item WHERE provider = 'cno' AND type = 'series' AND external_id = '345777'",
  ).get().canonical_id, 'src~cno~345777');

  // Direct ingest without matching imdbId also keeps tmdbId null on an IMDb record.
  unverified.ingestProviderItem({
    provider: 'cno', externalId: '345777', type: 'series', title: 'Astartes', year: '2018',
    tmdbId: 345777, imdbId: null, pageUrl: 'https://cno.to/show/345777',
  });
  assert.equal(JSON.parse(unverified.readMovie.get('tt10709628').data).tmdbId, null);

  // Explicit matching imdbId: copies tmdbId, persists, and relinks src~ row.
  providerImdb = 'tt10709628';
  const verified = new Catalog(':memory:');
  t.after(() => verified.db.close());
  const r2 = await verified.browseCatalog({ section: 'popular', query: 'Astartes', type: 'series' });
  assert.equal(r2.items[0].tmdbId, 345777);
  assert.equal(JSON.parse(verified.readMovie.get('tt10709628').data).tmdbId, 345777);
  assert.equal(verified.db.prepare(
    "SELECT canonical_id FROM provider_item WHERE provider = 'cno' AND type = 'series' AND external_id = '345777'",
  ).get().canonical_id, 'tt10709628');

  // Excluded canonical record: skips both store and relink.
  const excludedCat = new Catalog(':memory:');
  t.after(() => excludedCat.db.close());
  excludedCat.store({ id: 'tt10709628', type: 'series', title: 'Astartes', year: '2018', excluded: true });
  excludedCat.upsertProviderItem.run(
    'cno', 'series', '345777', 'src~cno~345777', 'Astartes', 'astartes', '2018',
    'https://cno.to/show/345777', JSON.stringify({ tmdbId: 345777, imdbId: 'tt10709628' }), Date.now(),
  );
  excludedCat.persistCatalogMerges(
    new Map([['tt10709628', { id: 'tt10709628', type: 'series', title: 'Astartes', year: '2018', tmdbId: 345777, providers: [] }]]),
    [['tt10709628', 'cno', 'series', '345777']],
  );
  assert.equal(excludedCat.db.prepare(
    "SELECT canonical_id FROM provider_item WHERE provider = 'cno' AND type = 'series' AND external_id = '345777'",
  ).get().canonical_id, 'src~cno~345777');

  // Conflicting explicit imdbIds on the same title+year remain separate.
  cinemetaMetas = [{ type: 'series', id: 'tt9999999', name: 'Astartes', releaseInfo: '2018' }];
  const conflictCat = new Catalog(':memory:');
  t.after(() => conflictCat.db.close());
  const r3 = await conflictCat.browseCatalog({ section: 'popular', query: 'Astartes', type: 'series' });
  assert.equal(r3.items.length, 2);
  assert.equal(r3.items.find(i => i.id === 'tt9999999').tmdbId, null);
});
