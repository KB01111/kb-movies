import test from 'node:test';
import assert from 'node:assert/strict';
import {
  publicHttpsUrl, parseHlsMaster, isChallengeResponse, fetchSafeBytes, BROWSER_UA, exactTitleMatch, pickProviderMatch,
} from '../src/providers/http.mjs';
import { unsealPlay4u } from '../src/providers/play4u.mjs';
import { bingebangAdapter } from '../src/providers/bingebang.mjs';
import { flicxAdapter } from '../src/providers/flicx.mjs';
import { providerTitleId, titleId, playbackKey, normalizeEpisodes } from '../src/episodes.mjs';
import { Catalog } from '../src/catalog.mjs';
import { parseDirectory } from '../src/fmhy-directory.mjs';
import { rankSources, embedSources, nextAdapterChecks, serializeSource } from '../src/selection.mjs';

test('play4u unseal decodes XOR-obfuscated HTTPS URLs and rejects unsafe targets', () => {
  const seal = (plain, key = 'pa4u-stream-seal-v1') => {
    const buf = Buffer.from(plain, 'utf8');
    for (let i = 0; i < buf.length; i += 1) buf[i] ^= key.charCodeAt(i % key.length);
    return `pa!~${buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}`;
  };
  assert.equal(
    unsealPlay4u(seal('https://cdn.example.com/hls/master.m3u8')),
    'https://cdn.example.com/hls/master.m3u8',
  );
  assert.equal(
    unsealPlay4u(seal('https://cdn.example.com/custom.m3u8', 'my-key'), 'my-key'),
    'https://cdn.example.com/custom.m3u8',
  );
  assert.equal(unsealPlay4u(seal('http://127.0.0.1:8080/secret')), '');
  assert.equal(unsealPlay4u(seal('https://localhost/internal')), '');
  assert.equal(publicHttpsUrl('https://192.168.1.1/test'), '');
});

test('parseHlsMaster extracts 4K resolution, codecs, and alternate audio languages', () => {
  const manifest = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="English",LANGUAGE="eng",DEFAULT=YES,URI="/a.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Spanish",LANGUAGE="spa",URI="/b.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=18000000,CODECS="hvc1.1.6.L150,mp4a.40.2",RESOLUTION=3840x2160
/2160p/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=8000000,CODECS="avc1.640028,mp4a.40.2",RESOLUTION=1920x1080
/1080p/index.m3u8`;
  const parsed = parseHlsMaster(manifest);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.height, 2160);
  assert.equal(parsed.width, 3840);
  assert.equal(parsed.bitrate, 18_000_000);
  assert.equal(parsed.qualityLabel, '4K');
  assert.equal(parsed.codec, 'hvc1.1.6.L150,mp4a.40.2');
  assert.deepEqual(parsed.audioLanguages, ['eng', 'spa']);
  assert.equal(parseHlsMaster('{"error":"not found"}').valid, false);
});

test('series source matching requires an exact title and compatible year', () => {
  const items = [
    { title: 'Rome', year: '2018', externalId: 'film' },
    { title: 'Rome', year: '2005', externalId: 'series' },
    { title: 'Rome: The Series', year: '2005', externalId: 'unrelated' },
  ];
  assert.equal(exactTitleMatch(items, { title: 'Rome', year: '2005' })?.externalId, 'series');
  assert.equal(exactTitleMatch(items, { title: 'Rome', year: '1999' }), null);
  assert.equal(exactTitleMatch(items, { title: 'Rome series', year: '2005' }), null);
});

test('exact title matching accepts identical non-Latin titles', () => {
  const item = { title: '千と千尋の神隠し' };
  assert.equal(exactTitleMatch([item], { title: '千と千尋の神隠し' }), item);
});

test('exact title matching distinguishes non-Latin titles with the same numeric suffix', () => {
  assert.equal(exactTitleMatch([{ title: '怪獣 8' }], { title: '銀河 8' }), null);
});

test('exact title matching distinguishes non-ASCII digits', () => {
  assert.equal(exactTitleMatch([{ title: 'Series ٢' }], { title: 'Series ٣' }), null);
});

test('parseHlsMaster picks bitrate of the best variant and reports frame rate and range', () => {
  const parsed = parseHlsMaster(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,FRAME-RATE=25.000,VIDEO-RANGE=SDR
/1080-low.m3u8
#EXT-X-STREAM-INF:AVERAGE-BANDWIDTH=1000000,BANDWIDTH=12000000,RESOLUTION=1920x1080,FRAME-RATE=23.976,VIDEO-RANGE=HDR10,CODECS="hvc1.1.6.L150"
/1080-high.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=1280x720
/720.m3u8`);
  assert.equal(parsed.height, 1080);
  assert.equal(parsed.bitrate, 12_000_000, 'same height: the higher-bandwidth variant wins');
  assert.equal(parsed.frameRate, 23.976);
  assert.equal(parsed.videoRange, 'HDR10');
  assert.equal(parsed.codec, 'hvc1.1.6.L150');
});

test('parseHlsMaster falls back to average bandwidth and ignores quoted text', () => {
  const parsed = parseHlsMaster(`#EXTM3U
#EXT-X-STREAM-INF:VIDEO="main,BANDWIDTH=9000000,alternate",AVERAGE-BANDWIDTH=2500000
/variant.m3u8`);
  assert.equal(parsed.bitrate, 2_500_000);
});

test('pickProviderMatch matches Unicode titles without accepting unrelated titles or remakes', () => {
  const wanted = { title: '千と千尋の神隠し', year: '2001' };
  const unrelated = { title: 'となりのトトロ', year: '2001' };
  const wrongYear = { ...wanted, year: '2020' };
  const exact = { ...wanted };
  assert.equal(pickProviderMatch([unrelated, wrongYear], wanted), null);
  assert.equal(pickProviderMatch([unrelated, wrongYear, exact], wanted), exact);
});

test('pickProviderMatch prefers IDs, then exact title + year, and never falls back to first result', () => {
  const items = [
    { externalId: '111', title: 'Matrix', year: '2020', tmdbId: 999, imdbId: 'tt9999999' },
    { externalId: '603', title: 'The Matrix', year: '1999', tmdbId: 603, imdbId: 'tt0133093' },
  ];
  // IMDb id wins even though the other row is listed first.
  assert.equal(pickProviderMatch(items, { title: 'Matrix', year: '2020', imdbId: 'tt0133093' }).externalId, '603');
  // TMDB id wins over a conflicting title match.
  assert.equal(pickProviderMatch(items, { title: 'Matrix', year: '2020', tmdbId: 603 }).externalId, '603');
  // Leading article and punctuation differences still match, with the year.
  assert.equal(pickProviderMatch(items, { title: 'Matrix!', year: '1999' }).externalId, '603');
  // Same name, different year: a remake must not be played for the original.
  assert.equal(pickProviderMatch([items[0]], { title: 'Matrix', year: '1999' }), null);
  // No plausible match at all: report none instead of the first search row.
  assert.equal(pickProviderMatch(items, { title: 'Completely Different', year: '2001' }), null);
  assert.equal(pickProviderMatch([], { title: 'The Matrix' }), null);
});

test('rankSources compares bitrate at equal height and keeps unmeasured streams behind measured ones', () => {
  const lowBitrate = { url: 'https://cdn.example/low.m3u8', type: 'hls', height: 1080, bitrate: 900_000, tier: 'custom-4k' };
  const highBitrate = { url: 'https://cdn.example/high.m3u8', type: 'hls', height: 1080, bitrate: 12_000_000, tier: 'generic' };
  const unmeasured = { url: 'https://cdn.example/master.m3u8', type: 'hls', height: 0, bitrate: 20_000_000, tier: 'custom-4k' };
  const measured720 = { url: 'https://cdn.example/720.m3u8', type: 'hls', height: 720, bitrate: 2_000_000 };
  const ordered = rankSources([lowBitrate, unmeasured, highBitrate, measured720]);
  assert.deepEqual(ordered.map(s => s.url), [
    highBitrate.url,
    lowBitrate.url,
    measured720.url,
    unmeasured.url,
  ]);
});

test('provider-only movie picks up its TMDB id from Cinemeta via the adapter IMDb id', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => {
    const target = String(url);
    if (target.includes('cinemeta')) {
      return Response.json({
        meta: {
          id: 'tt0133093', type: 'movie', moviedb_id: 603, name: 'The Matrix', year: '1999',
          description: 'A hacker learns the truth.', genres: ['Action'], imdbRating: '8.7',
        },
      });
    }
    if (target.includes('bingebang.sx')) {
      return new Response(`<html><head>
        <meta property="og:title" content="The Matrix · BingeBang">
        <meta property="og:description" content="Provider overview">
        <meta property="og:image" content="https://img.example/matrix.jpg">
        <title>The Matrix</title></head><body>tt0133093</body></html>`, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  const ingested = catalog.ingestProviderItem({
    provider: 'bingebang', externalId: 'the-matrix-1999-x1', type: 'movie', title: 'The Matrix',
    year: '1999', imdbId: null, tmdbId: null, poster: '', backdrop: '', overview: '', rating: null,
    genres: [], pageUrl: 'https://bingebang.sx/movie/watch/the-matrix-1999-x1', maxQuality: '4K', playable: true,
  });
  assert.ok(ingested);
  assert.equal(ingested.tmdbId, null);
  const movie = await catalog.movie(ingested.id);
  assert.equal(movie.tmdbId, 603, 'TMDB id borrowed from Cinemeta unlocks embed/FMHY sources');
  assert.equal(movie.description, 'Provider overview');
});

test('provider movie enrichment shares misses across lookup paths and retries after expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const id = 'src~bingebang~the-matrix-1999-x1';
  const imdb = 'tt0133093';
  const meta = { id: imdb, type: 'movie', name: 'The Matrix', description: 'Cinemeta overview' };
  let providerAvailable = true;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).includes(`/meta/movie/${imdb}.json`)) {
      requests += 1;
      if (requests === 1) return Response.json({ meta });
      if (requests === 2) throw new DOMException('Timed out', 'TimeoutError');
      return Response.json({ meta: { ...meta, moviedb_id: 603 } });
    }
    if (providerAvailable && String(url).includes('bingebang.sx')) {
      return new Response(`<title>The Matrix</title><body>${imdb}</body>`);
    }
    return new Response('', { status: 503 });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  catalog.store({ id, title: 'The Matrix', type: 'movie', imdbId: imdb });

  const [a, b] = await Promise.all([catalog.movie(id), catalog.movie(id)]);
  assert.equal(a.description, meta.description);
  assert.equal(b.tmdbId, null);
  assert.equal(requests, 1);
  providerAvailable = false;
  assert.equal((await catalog.movie(id)).tmdbId, null);
  assert.equal(requests, 1, 'stored IMDb path shares a missing TMDB result');

  t.mock.timers.tick(60_000);
  assert.equal((await catalog.movie(id)).tmdbId, null);
  providerAvailable = true;
  assert.equal((await catalog.movie(id)).tmdbId, null);
  assert.equal(requests, 2, 'adapter IMDb path shares the stored path timeout');

  t.mock.timers.tick(60_000);
  assert.equal((await catalog.movie(id)).tmdbId, 603);
  assert.equal(requests, 3);
});

test('provider-only series picks up its TMDB id from Cinemeta and keeps provider episodes', async t => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => {
    const target = String(url);
    if (target.includes('cinemeta')) {
      return Response.json({
        meta: {
          id: 'tt0903747', type: 'series', moviedb_id: 1396, name: 'Breaking Bad', year: '2008',
          description: 'A teacher turns to crime.', genres: ['Drama'], imdbRating: '9.5',
          videos: [
            { id: 'tt0903747:1:1', season: 1, episode: 1, title: 'Pilot' },
            { id: 'tt0903747:1:2', season: 1, episode: 2, title: 'Cat in the Bag' },
          ],
        },
      });
    }
    if (target.includes('fli.cx')) {
      return new Response(`<html><head>
        <meta property="og:title" content="Breaking Bad - Flicx">
        <meta property="og:description" content="Provider overview">
        <meta property="og:image" content="https://img.example/bb.jpg">
        <title>Breaking Bad</title></head><body>tt0903747</body></html>`, { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  const ingested = catalog.ingestProviderItem({
    provider: 'flicx', externalId: 'breaking-bad-2008', type: 'series', title: 'Breaking Bad',
    year: '2008', imdbId: null, tmdbId: null, poster: '', backdrop: '', overview: '', rating: null,
    genres: [], pageUrl: 'https://fli.cx/tv/breaking-bad-2008', maxQuality: '4K', playable: true,
  });
  assert.ok(ingested);
  const { title, episodes } = await catalog.series(ingested.id);
  assert.equal(title.tmdbId, 1396);
  assert.deepEqual(episodes.map(ep => ep.key), [`${ingested.id}:1:1`, `${ingested.id}:1:2`]);
});

test('isChallengeResponse detects Cloudflare, Turnstile, and Anubis without bypassing', () => {
  assert.equal(isChallengeResponse(403, new Headers({ 'cf-mitigated': 'challenge' }), ''), true);
  assert.equal(isChallengeResponse(403, new Headers(), '<title>Just a moment...</title>'), true);
  assert.equal(isChallengeResponse(200, new Headers(), 'Making sure you&#39;re not a bot! /.within.website/x/cmd/anubis'), true);
  assert.equal(isChallengeResponse(200, new Headers(), '<html><title>Cno.to</title></html>'), false);
});

test('fetchSafeBytes sends only the caller User-Agent regardless of casing', async t => {
  const userAgents = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    userAgents.push(new Request(url, init).headers.get('user-agent'));
    return new Response(null);
  });

  for (const headers of [{ 'user-agent': 'KB Movies' }, { 'UsEr-AgEnT': 'KB Movies' }, {}]) {
    assert.equal((await fetchSafeBytes('https://example.com/', { headers })).ok, true);
  }
  assert.deepEqual(userAgents, ['KB Movies', 'KB Movies', BROWSER_UA]);
});

test('fetchSafeBytes blocks SSRF redirect to loopback and enforces streaming byte limits', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(null, {
      status: 302,
      headers: { location: 'http://127.0.0.1:9999/private' },
    });
    const ssrf = await fetchSafeBytes('https://example.com/start');
    assert.equal(ssrf.ok, false);
    assert.equal(ssrf.blocked, 'ssrf');

    const bigChunk = new Uint8Array(64 * 1024);
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bigChunk);
        controller.enqueue(bigChunk);
        controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'image/png' } });
    const tooBig = await fetchSafeBytes('https://example.com/huge.png', { maxBytes: 100 * 1024 });
    assert.equal(tooBig.ok, false);
    assert.equal(tooBig.status, 413);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('providerTitleId, titleId, and playbackKey support provider-native IDs without colon conflicts', () => {
  assert.equal(providerTitleId('src~cno~6977'), true);
  assert.equal(providerTitleId('src~cno~bad:id'), false);
  assert.equal(titleId('tt0133093'), true);
  assert.equal(titleId('src~flicx~heart-of-the-beast-2026'), true);
  assert.deepEqual(playbackKey('src~cno~1405'), { type: 'movie', id: 'src~cno~1405' });
  assert.deepEqual(playbackKey('src~cno~1405:2:5'), { type: 'series', id: 'src~cno~1405', season: 2, episode: 5 });
  assert.equal(playbackKey('src~cno~1405:bad:1'), null);

  const eps = normalizeEpisodes('src~cno~1405', [
    { season: 1, episode: 2, title: 'Ep 2', thumbnail: 'https://image.tmdb.org/t/p/w500/still.jpg' },
    { season: 1, episode: 1, title: 'Ep 1', thumbnail: 'http://insecure.example/x.jpg' },
  ]);
  assert.deepEqual(eps.map(e => e.key), ['src~cno~1405:1:1', 'src~cno~1405:1:2']);
  assert.equal(eps[0].thumbnail, '');
  assert.equal(eps[1].thumbnail, 'https://image.tmdb.org/t/p/w500/still.jpg');
});

test('Catalog ingests provider items, deduplicates IMDb titles, and supports non-IMDb library & resume', () => {
  const catalog = new Catalog(':memory:');
  try {
    catalog.store({
      id: 'tt0133093', type: 'movie', title: 'The Matrix', year: '1999',
      tmdbId: 603, poster: '', backdrop: '', logo: '', description: '', runtime: '', genres: [], rating: 8.7,
    });
    const merged = catalog.ingestProviderItem({
      provider: 'cno', externalId: '603', type: 'movie', title: 'The Matrix', year: '1999',
      imdbId: 'tt0133093', tmdbId: 603, poster: 'https://image.tmdb.org/t/p/w500/p.jpg',
      backdrop: '', overview: 'Sci-fi classic', rating: 8.3, genres: ['Action'],
      pageUrl: 'https://cno.to/movie/603', maxQuality: '4K', playable: true,
    });
    assert.equal(merged.id, 'tt0133093');
    assert.equal(merged.maxQuality, '4K');
    assert.equal(merged.providers[0].id, 'cno');

    // Non-IMDb provider-only title persists under src~... and works in watchlist & Continue Watching
    const native = catalog.ingestProviderItem({
      provider: 'cno', externalId: '9999991', type: 'movie', title: 'Unique Indie Film', year: '2026',
      imdbId: null, tmdbId: 9999991, poster: 'https://image.tmdb.org/t/p/w500/indie.jpg',
      backdrop: '', overview: 'Only on Cno', rating: 7.5, genres: ['Drama'],
      pageUrl: 'https://cno.to/movie/9999991', maxQuality: '4K', playable: true,
    });
    assert.equal(native.id, 'src~cno~9999991');
    catalog.save(native.id, true);
    catalog.progress(native.id, 600, 5400);
    const lib = catalog.library();
    assert.equal(lib.saved.some(item => item.id === 'src~cno~9999991'), true);
    assert.equal(lib.recent.some(item => item.id === 'src~cno~9999991' && item.seconds === 600), true);
  } finally {
    catalog.db.close();
  }
});

test('FMHY directory extracts stars/tags and selection ranks 4K direct > embed > site', () => {
  const md = `# ► Streaming Sites
## ▷ Dedicated-Server
* ⭐ **[Cno](https://cno.to/)** - 4K / External Subs / Pop up + Redirect Free
* 🌟 **[Alpha4K](https://alpha4k.example/)** - 4K / Dual Audio
* [PlainSite](https://plain.example/) - 720p
# ► Specialty Streaming`;
  const sites = parseDirectory(md);
  const cno = sites.find(s => s.domain === 'cno.to');
  const alpha = sites.find(s => s.domain === 'alpha4k.example');
  const plain = sites.find(s => s.domain === 'plain.example');
  assert.equal(cno.starred, true);
  assert.equal(cno.superstar, false);
  assert.ok(cno.tags.includes('External Subs'));
  assert.equal(alpha.superstar, true);
  assert.equal(plain.starred, false);

  const ordered = nextAdapterChecks(sites, new Map(), new Map(), Date.now(), 3);
  assert.equal(ordered[0].domain, 'alpha4k.example');

  const ranked = rankSources([
    { url: 'https://cno.to/movie/603', type: 'site', height: 0 },
    { url: 'https://vidfast.vc/movie/603', type: 'embed', height: 0 },
    { url: 'https://generic.example/1080.m3u8', type: 'hls', height: 1080, tier: 'generic' },
    { url: 'https://cno.to/api/s/20/movie/603', type: 'hls', height: 2160, tier: 'custom-4k' },
    { url: 'https://play4u.org/1080.m3u8', type: 'hls', height: 1080, tier: 'custom-dedicated' },
  ]);
  assert.deepEqual(ranked.map(s => s.url), [
    'https://cno.to/api/s/20/movie/603',
    'https://play4u.org/1080.m3u8',
    'https://generic.example/1080.m3u8',
    'https://vidfast.vc/movie/603',
    'https://cno.to/movie/603',
  ]);

  const embeds = embedSources(sites, null, null, [{ url: 'https://cinesrc.st/embed/movie/603', host: 'cinesrc.st', source: 'Cno Player 1', domain: 'cno.to' }]);
  assert.equal(embeds.length, 1);
  assert.equal(embeds[0].host, 'cinesrc.st');
});

test('bingebangAdapter.search does not pollute results with unrelated titles', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(
      '<a href="/movie/watch/unrelated-movie-2026-abc123"><img alt="Unrelated Movie" src="/img.jpg"></a>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
    const res = await bingebangAdapter.search({ query: 'Interstellar', type: 'movie', page: 1 });
    assert.deepEqual(res.items, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('bingebang card year comes from the slug, not a poster path', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(
      '<a href="/movie/watch/dune-part-two-2024-abc123"><img alt="Dune Part Two" src="https://img.example/poster-2019.jpg"></a>',
      { status: 200, headers: { 'content-type': 'text/html' } },
    );
    const res = await bingebangAdapter.browse({ type: 'movie', page: 1 });
    assert.equal(res.items[0].year, '2024');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('flicx search keeps only matching titles and resolves relative posters', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(`<html>
      <a href="/movie/the-matrix-1999"><img alt="The Matrix" src="/images/matrix.jpg"></a>
      <a href="/movie/unrelated-film-2020"><img alt="Unrelated Film" src="https://img.example/unrelated.jpg"></a>
    </html>`, { status: 200, headers: { 'content-type': 'text/html' } });
    const res = await flicxAdapter.search({ query: 'matrix', type: 'movie', page: 1 });
    assert.deepEqual(res.items.map(item => item.title), ['The Matrix']);
    assert.equal(res.items[0].poster, 'https://fli.cx/images/matrix.jpg');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('connector searches find The Continental from its full subtitle title or its short title', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async url => {
      const href = String(url);
      if (href.includes('fli.cx/search')) {
        return new Response(`<html>
          <a href="/tv/the-continental-2023"><img alt="The Continental" src="/images/continental.jpg"></a>
          <a href="/tv/unrelated-show-2023"><img alt="Unrelated Show" src="/images/other.jpg"></a>
        </html>`, { status: 200, headers: { 'content-type': 'text/html' } });
      }
      if (href.includes('bingebang.sx/api/search')) {
        return Response.json({
          results: [{ id: 'continental-2023', media_type: 'tv', title: 'The Continental', year: 2023, url: '/tv/watch/the-continental-2023-abc123' }],
          total_pages: 1,
        });
      }
      return new Response('<html><body></body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };
    const fullTitle = 'The Continental: From the World of John Wick';
    const flicxFull = await flicxAdapter.search({ query: fullTitle, type: 'series', page: 1 });
    assert.deepEqual(flicxFull.items.map(item => item.title), ['The Continental']);
    const flicxShort = await flicxAdapter.search({ query: 'The Continental', type: 'series', page: 1 });
    assert.deepEqual(flicxShort.items.map(item => item.title), ['The Continental']);

    const bingebangFull = await bingebangAdapter.search({ query: fullTitle, type: 'series', page: 1 });
    assert.deepEqual(bingebangFull.items.map(item => item.title), ['The Continental']);
    assert.equal(bingebangFull.items[0].year, '2023');
    assert.equal(bingebangFull.items[0].tmdbId, null);

    assert.equal(pickProviderMatch(
      [{ title: 'The Continental', year: '2023', externalId: '72710' }],
      { title: fullTitle, year: '2023' },
    )?.externalId, '72710');
    assert.equal(pickProviderMatch(
      [{ title: 'The Continental', year: '1952', externalId: 'old' }],
      { title: fullTitle, year: '2023' },
    ), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('serialized sources keep the fields the renderer ranks and lists subtitles by', () => {
  const source = {
    url: 'http://127.0.0.1/relay/1.m3u8',
    source: 'VidFast', domain: 'vidfast.vc', providerId: 'vidfast', type: 'hls', tier: 'custom-4k',
    height: 1080, bitrate: 8_000_000, qualityLabel: '1080p',
    subtitles: [{ url: 'http://127.0.0.1/sub-vtt/1/sig.vtt', label: 'English', language: 'en' }],
  };
  assert.deepEqual(serializeSource(source), {
    source: 'VidFast', domain: 'vidfast.vc', providerId: 'vidfast', type: 'hls', tier: 'custom-4k',
    height: 1080, bitrate: 8_000_000, qualityLabel: '1080p',
    subtitles: source.subtitles,
  });
  assert.equal(serializeSource(null), null);
});

test('a cached provider-only series is re-enriched when it still has no TMDB id', async t => {
  const id = 'src~flicx~breaking-bad-2008';
  const imdb = 'tt0903747';
  let providerFetches = 0;
  let metaFetches = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    const href = String(url);
    if (href.includes('fli.cx/tv/breaking-bad-2008')) {
      providerFetches += 1;
      return new Response(
        `<meta property="og:title" content="Breaking Bad"><body>${imdb}</body>`,
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (href.includes(`/meta/series/${imdb}.json`)) {
      metaFetches += 1;
      return Response.json({ meta: {
        id: imdb, type: 'series', moviedb_id: 1396, name: 'Breaking Bad', year: '2008',
        description: 'A teacher turns to crime.', genres: ['Drama'], imdbRating: '9.5',
        videos: [{ id: `${imdb}:1:1`, season: 1, episode: 1, title: 'Pilot' }],
      } });
    }
    return new Response('', { status: 503 });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  catalog.store({ id, type: 'series', title: 'Breaking Bad', imdbId: imdb, tmdbId: null });
  catalog.writeCache.run(`series:${id}`, Date.now(), JSON.stringify({
    title: { id, type: 'series', title: 'Breaking Bad', imdbId: imdb, tmdbId: null },
    episodes: [{ key: `${id}:1:1`, season: 1, episode: 1, title: 'Pilot' }],
  }));

  const enriched = await catalog.series(id);
  assert.equal(enriched.title.tmdbId, 1396);
  assert.equal(providerFetches, 1);
  assert.equal(metaFetches, 1);

  const cached = await catalog.series(id);
  assert.equal(cached.title.tmdbId, 1396);
  assert.equal(providerFetches, 1, 'the enriched result is served from cache');
});
