import test from 'node:test';
import assert from 'node:assert/strict';
import { EMBED_PROVIDERS, BROWSE_SITES, EmbedHealth, buildEmbedSources, healthKey } from '../src/providers/embed-registry.mjs';
import { embedSources, rankSources } from '../src/selection.mjs';

test('registry entries have unique ids, https-safe hosts and well-formed templates', () => {
  const ids = new Set();
  for (const provider of EMBED_PROVIDERS) {
    assert.ok(!ids.has(provider.id), `duplicate id ${provider.id}`);
    ids.add(provider.id);
    assert.ok(provider.hosts.length > 0);
    for (const host of provider.hosts) assert.match(host, /^[a-z0-9.-]+\.[a-z]{2,}$/);
    assert.match(provider.movie, /^\/.*\{tmdb\}/);
    if (provider.tv) assert.match(provider.tv, /\{tmdb\}.*\{season\}.*\{episode\}|\{season\}.*\{episode\}/);
  }
  for (const site of BROWSE_SITES) assert.equal(new URL(site.url).protocol, 'https:');
});

test('movies and episodes are built from TMDB ids with the right route per provider', () => {
  const movie = buildEmbedSources({ tmdbId: 550 });
  const byName = name => movie.find(item => item.source === name)?.url;
  assert.equal(byName('VidFast'), 'https://vidfast.vc/movie/550');
  assert.equal(byName('Videasy'), 'https://player.videasy.ws/embed/movie/550');
  assert.equal(byName('Vidy'), 'https://www.vidy.st/movie/550');
  assert.equal(byName('VidSrc'), 'https://vidsrc.sh/embed/movie/550');
  assert.equal(byName('Atlantic'), 'https://embed.atlantic.st/embed/movie/550');
  assert.equal(byName('CineLite'), 'https://embed.cinelite.st/embed/movie/550');
  assert.equal(byName('VidBolt'), 'https://vidbolt.pro/embed/movie/550');
  assert.equal(byName('PrimeSRC'), 'https://primesrc.me/embed/movie?tmdb=550');
  assert.equal(byName('Mapple Player'), 'https://mapple.fun/watch/movie/550');
  assert.equal(byName('Velarium'), 'https://velarium.cc/en/embed/movie/550');

  const episode = buildEmbedSources({ tmdbId: 1399, episode: { season: 2, episode: 5 } });
  const url = name => episode.find(item => item.source === name)?.url;
  assert.equal(url('VidFast'), 'https://vidfast.vc/tv/1399/2/5');
  assert.equal(url('Videasy'), 'https://player.videasy.ws/embed/tv/1399/2/5');
  assert.equal(url('Vidy'), 'https://www.vidy.st/tv/1399/2/5');
  assert.equal(url('VidSrc'), 'https://vidsrc.sh/embed/tv/1399/2/5');
  assert.equal(url('Atlantic'), 'https://embed.atlantic.st/embed/tv/1399/2/5');
  assert.equal(url('CineLite'), 'https://embed.cinelite.st/embed/tv/1399/2/5');
  assert.equal(url('VidCore'), 'https://vidcore.org/embed/tv/1399/2/5');
  assert.equal(url('PrimeSRC'), 'https://primesrc.me/embed/tv?tmdb=1399&season=2&episode=5');
  assert.equal(url('2embed'), 'https://www.2embed.cc/embedtv/1399&s=2&e=5');
  assert.equal(url('Mapple Player'), 'https://mapple.fun/watch/tv/1399-2-5');
  assert.equal(url('CineSRC'), 'https://cinesrc.st/embed/tv/1399?s=2&e=5');
  assert.ok(movie.some(item => item.source === 'CineSRC'));
  for (const item of [...movie, ...episode]) assert.equal(new URL(item.url).protocol, 'https:');
});

test('titles without a TMDB id or with a malformed episode produce no embeds', () => {
  assert.deepEqual(buildEmbedSources({ tmdbId: null }), []);
  assert.deepEqual(buildEmbedSources({ tmdbId: 0 }), []);
  assert.deepEqual(buildEmbedSources({ tmdbId: 1399, episode: { season: 1, episode: 0 } }), []);
  assert.deepEqual(buildEmbedSources({ tmdbId: 1399, episode: { season: 'x', episode: 1 } }), []);
  // Number(null) is 0, but a missing season is not the explicit specials season.
  assert.deepEqual(buildEmbedSources({ tmdbId: 1399, episode: { season: null, episode: 1 } }), []);
  assert.deepEqual(buildEmbedSources({ tmdbId: 1399, episode: { episode: 1 } }), []);
  const specials = buildEmbedSources({ tmdbId: 1399, episode: { season: 0, episode: 1 } });
  assert.equal(specials.find(item => item.source === 'VidFast')?.url, 'https://vidfast.vc/tv/1399/0/1');
});

test('a host is benched after consecutive failures, rotates to the next domain, and returns after the cooldown', () => {
  let now = 1_000;
  const health = new EmbedHealth({ threshold: 3, cooldownMs: 10_000, now: () => now });
  const key = healthKey('vidfast', 'vidfast.vc');
  health.recordFailure(key);
  health.recordFailure(key);
  assert.equal(health.isBenched(key), false);
  health.recordSuccess(key, 400);
  health.recordFailure(key);
  health.recordFailure(key);
  assert.equal(health.isBenched(key), false, 'a success resets the streak');
  health.recordFailure(key);
  assert.equal(health.isBenched(key), true);

  const during = buildEmbedSources({ tmdbId: 550, health });
  assert.equal(during.find(item => item.source === 'VidFast').host, 'vidfast.pro');

  now += 10_001;
  assert.equal(health.isBenched(key), false);
  assert.equal(buildEmbedSources({ tmdbId: 550, health }).find(item => item.source === 'VidFast').host, 'vidfast.vc');
  health.recordFailure(key);
  assert.equal(health.isBenched(key), true, 'one more failure after the cooldown benches it again');
});

test('a provider with every host benched is dropped, and faster verified sources sort first', () => {
  const providers = [
    { id: 'slow', name: 'Slow', hosts: ['slow.example'], movie: '/m/{tmdb}', tv: null, verified: true },
    { id: 'fast', name: 'Fast', hosts: ['fast.example'], movie: '/m/{tmdb}', tv: null, verified: true },
    { id: 'guess', name: 'Guess', hosts: ['guess.example'], movie: '/m/{tmdb}', tv: null, verified: false },
    { id: 'dead', name: 'Dead', hosts: ['dead.example'], movie: '/m/{tmdb}', tv: null, verified: true },
  ];
  const health = new EmbedHealth({ threshold: 1 });
  health.recordSuccess(healthKey('slow', 'slow.example'), 9000);
  health.recordSuccess(healthKey('fast', 'fast.example'), 800);
  health.recordSuccess(healthKey('guess', 'guess.example'), 100);
  health.recordFailure(healthKey('dead', 'dead.example'));
  const order = buildEmbedSources({ tmdbId: 7, health, providers }).map(item => item.source);
  assert.deepEqual(order, ['Fast', 'Slow', 'Guess']);
});

test('registry embeds keep their health key through embedSources and rank after direct streams', () => {
  const registry = buildEmbedSources({ tmdbId: 603 });
  const embeds = embedSources([], 603, null, registry);
  assert.equal(embeds.length, registry.length);
  assert.ok(embeds.every(item => item.healthKey));
  const direct = { type: 'hls', url: 'https://cdn.example/a.m3u8', height: 1080 };
  assert.equal(rankSources([...embeds, direct])[0], direct);
});

test('health entries round-trip through settings and keep their bench deadline', () => {
  let now = 5_000;
  const health = new EmbedHealth({ threshold: 1, cooldownMs: 10_000, now: () => now });
  const key = healthKey('vidfast', 'vidfast.vc');
  health.recordSuccess(key, 1200);
  health.recordFailure(key);
  assert.equal(health.isBenched(key), true);

  const restored = new EmbedHealth({ threshold: 1, cooldownMs: 10_000, now: () => now, entries: health.toJSON() });
  assert.equal(restored.isBenched(key), true);
  assert.equal(restored.latency(key), 1200);
  now += 10_001;
  assert.equal(restored.isBenched(key), false);
});

test('custom embeds retain their identity while sharing the registry host bench', () => {
  let now = 1000;
  const health = new EmbedHealth({ now: () => now });
  const custom = {
    type: 'embed', url: 'https://vidfast.vc/movie/603', host: 'vidfast.vc',
    domain: 'cno.to', providerId: 'cno', source: 'Cno.to (Player)', tier: 'custom-dedicated',
  };
  const unregistered = { ...custom, url: 'https://other.example/movie/603', host: 'other.example' };
  const alternatePath = { ...custom, url: 'https://vidfast.vc/custom/movie/603' };
  const find = () => embedSources([], 603, null,
    [custom, unregistered, alternatePath, ...buildEmbedSources({ tmdbId: 603, health })], health);
  const key = healthKey('vidfast', 'vidfast.vc');
  const matches = find().filter(item => item.url === custom.url);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].providerId, custom.providerId);
  assert.equal(matches[0].source, custom.source);
  assert.equal(matches[0].domain, custom.domain);
  assert.equal(matches[0].tier, custom.tier);
  assert.equal(matches[0].healthKey, key);

  for (let failure = 0; failure < 3; failure++) health.recordFailure(key);
  now += 3 * 60 * 60_000 - 1;
  const during = find();
  assert.ok(during.every(item => item.host !== custom.host));
  assert.ok(during.some(item => item.host === 'vidfast.pro'));
  assert.ok(during.some(item => item.url === unregistered.url));

  now++;
  assert.equal(find().find(item => item.url === custom.url)?.healthKey, key);
});
