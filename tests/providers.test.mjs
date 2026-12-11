import test from 'node:test';
import assert from 'node:assert/strict';
import {
  publicHttpsUrl, parseHlsMaster, isChallengeResponse, fetchSafeBytes, BROWSER_UA, exactTitleMatch,
} from '../src/providers/http.mjs';
import { unsealPlay4u } from '../src/providers/play4u.mjs';
import { bingebangAdapter } from '../src/providers/bingebang.mjs';
import { providerTitleId, titleId, playbackKey, normalizeEpisodes } from '../src/episodes.mjs';
import { Catalog } from '../src/catalog.mjs';
import { parseDirectory } from '../src/fmhy-directory.mjs';
import { rankSources, embedSources, nextAdapterChecks } from '../src/selection.mjs';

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
