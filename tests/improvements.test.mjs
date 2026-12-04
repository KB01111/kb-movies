import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Catalog, rankSearchResults } from '../src/catalog.mjs';
import { fetchSafeBytes, isPrivateIp, srtToVtt } from '../src/providers/http.mjs';

test('package.json NSIS installer flags are booleans', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.build.nsis.oneClick, true);
  assert.equal(pkg.build.nsis.perMachine, false);
});

test('isPrivateIp blocks loopback, private, link-local, CGNAT, and IPv4-mapped IPv6 addresses', () => {
  for (const addr of [
    '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '172.31.255.255',
    '192.168.1.10', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1',
    '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:169.254.169.254',
    '', 'not-an-ip',
  ]) {
    assert.equal(isPrivateIp(addr), true, `Expected ${addr} to be treated as private`);
  }
  for (const addr of ['1.1.1.1', '8.8.8.8', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(addr), false, `Expected ${addr} to be treated as public`);
  }
});

test('rankSearchResults prioritizes exact and prefix matches over substring noise', () => {
  const ranked = rankSearchResults([
    { id: 'tt0000001', title: 'Beyond the Matrix Reloaded', rating: 9.0, maxQuality: '4K' },
    { id: 'tt0000002', title: 'Matrix Resurrections', rating: 6.0, maxQuality: '1080p' },
    { id: 'tt0133093', title: 'The Matrix', rating: 8.7, maxQuality: '4K' },
    { id: 'tt0000003', title: 'Matrix', rating: 7.0, maxQuality: '' },
  ], 'Matrix');
  assert.equal(ranked[0].id, 'tt0000003');
  assert.equal(ranked[1].id, 'tt0000002');
});

test('Catalog supports movieDetails, clearPosition, markWatched, settings, and cache pruning', async t => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    meta: {
      id: 'tt0133093', type: 'movie', moviedb_id: 603, name: 'The Matrix', year: '1999',
      description: 'A computer hacker learns the truth about reality.', runtime: '136 min',
      genres: ['Action', 'Sci-Fi'], imdbRating: '8.7',
    },
  }));

  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());

  // Settings persistence
  assert.equal(catalog.getSetting('windowBounds', null), null);
  catalog.setSetting('windowBounds', { x: 100, y: 120, width: 1280, height: 800, maximized: false });
  assert.deepEqual(catalog.getSetting('windowBounds'), { x: 100, y: 120, width: 1280, height: 800, maximized: false });

  // Movie details enriches metadata and reports resume position
  catalog.store({ id: 'tt0133093', type: 'movie', title: 'The Matrix', year: '1999', tmdbId: null, description: '' });
  catalog.progress('tt0133093', 640, 8160);
  const details = await catalog.movieDetails('tt0133093');
  assert.equal(details.title.tmdbId, 603);
  assert.match(details.title.description, /hacker/i);
  assert.equal(details.position.seconds, 640);
  assert.equal(details.watched, false);

  // Mark watched removes movie from Continue Watching and sets watched=true
  let lib = catalog.markWatched('tt0133093', true);
  assert.equal(lib.recent.some(item => item.id === 'tt0133093'), false);
  const afterWatched = await catalog.movieDetails('tt0133093');
  assert.equal(afterWatched.watched, true);

  // Mark unwatched / clearPosition removes progress cleanly
  catalog.progress('tt0133093', 400, 8160);
  assert.equal(catalog.library().recent.some(item => item.id === 'tt0133093'), true);
  lib = catalog.clearPosition('tt0133093');
  assert.equal(lib.recent.some(item => item.id === 'tt0133093'), false);
  assert.equal(catalog.position('tt0133093'), null);

  // Cache pruning removes old browse cache but preserves FMHY directory & active series cache
  const oldTs = Date.now() - 10 * 86_400_000;
  catalog.writeCache.run('browse:top/skip=0', oldTs, '[]');
  catalog.writeCache.run('fmhy-directory-v2', oldTs, '{"items":[]}');
  catalog.writeCache.run('series:tt0903747', oldTs, '{"title":{},"episodes":[]}');
  catalog.writeCache.run('series:tt9999999', oldTs, '{"title":{},"episodes":[]}');
  catalog.progress('tt0903747:1:1', 120, 2700);
  const removed = catalog.pruneCache(7 * 86_400_000);
  assert.equal(removed, 2);
  assert.equal(catalog.readCache.get('browse:top/skip=0'), undefined);
  assert.equal(catalog.readCache.get('series:tt9999999'), undefined);
  assert.ok(catalog.readCache.get('fmhy-directory-v2'));
  assert.ok(catalog.readCache.get('series:tt0903747'));
});

test('fetchSafeBytes blocks DNS-rebinding hosts resolving to private IPs when checkDns is enabled', async t => {
  let fetched = false;
  t.mock.method(globalThis, 'fetch', async () => {
    fetched = true;
    return new Response('ok', { status: 200 });
  });
  const blocked = await fetchSafeBytes('https://rebind.example.org/img.png', {
    checkDns: true,
    lookupFn: async () => [{ address: '169.254.169.254', family: 4 }],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, 'ssrf');
  assert.equal(fetched, false);

  const allowed = await fetchSafeBytes('https://public.example.org/img.png', {
    checkDns: true,
    lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(allowed.ok, true);
  assert.equal(fetched, true);
});

test('srtToVtt converts SRT timestamps to valid WebVTT and leaves VTT intact', () => {
  const srt = '\uFEFF1\r\n00:00:01,500 --> 00:00:04,250\r\nHello world\r\n';
  const vtt = srtToVtt(srt);
  assert.match(vtt, /^WEBVTT\n\n/);
  assert.match(vtt, /00:00:01\.500 --> 00:00:04\.250/);
  const existingVtt = 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n';
  assert.equal(srtToVtt(existingVtt), existingVtt);
});
