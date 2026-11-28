const http = require('node:http');
const express = require('express');
const { HlsRelay } = require('fmhy-webstream/src/addon/stremio-adapter/hls-relay');
const { HlsRelayController } = require('fmhy-webstream/src/controller/HlsRelayController');
const { RuntimeStreamEngine } = require('fmhy-webstream/src/engine/core/runtime-stream-engine');
const { MatcherRegistry, RegistryExtractorLookup } = require('fmhy-webstream/src/engine/registry');
const { ExtractionResolver } = require('fmhy-webstream/src/engine/resolver');
const { TransportDirector } = require('fmhy-webstream/src/engine/transport');
const { extractorRegistry } = require('fmhy-webstream/src/extractors/registry.generated');
const { families, adaptersFor, createAdapterChecks } = require('./source-adapters.cjs');

async function createResolver() {
  const relay = new HlsRelay();
  const transport = new TransportDirector({ perHostConcurrency: 2 });
  const extraction = new ExtractionResolver(new RegistryExtractorLookup(new MatcherRegistry(extractorRegistry)), transport);

  const router = express();
  let base;
  router.use((req, res, next) => {
    if (req.headers.host !== new URL(base).host || !['GET', 'HEAD'].includes(req.method)) {
      return res.sendStatus(403);
    }
    delete req.headers['x-forwarded-proto'];
    if (req.headers.origin === 'kb-app://library') {
      res.set('Access-Control-Allow-Origin', 'kb-app://library');
    }
    return next();
  });
  router.use(new HlsRelayController(relay).router);
  router.use((_error, _req, res, _next) => {
    if (!res.headersSent) res.sendStatus(502);
    else res.end();
  });

  const server = http.createServer(router);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
  server.unref();

  return {
    base,
    inspect: createAdapterChecks(),
    compatible: (sites, probes) => adaptersFor(sites, probes).compatible,
    async find({ title, episode, episodes }, sites, probes) {
      if (!title.tmdbId) return [];
      const { records, health } = adaptersFor(sites, probes);
      // Each request uses the latest directory snapshot. Fresh stream validation still
      // runs for both known adapters and newly recognized providers.
      const engine = new RuntimeStreamEngine(
        { resolve: async request => request },
        { runtimeEligible: () => [...records.values()], health: () => health },
        families, extraction, transport,
      );
      const result = await engine.findStreams({
        type: episode ? 'episode' : 'movie', tmdbId: title.tmdbId, imdbId: title.id,
        canonicalId: `tmdb:${title.tmdbId}`, title: title.title, year: Number(title.year) || undefined,
        ...(episode && {
          season: episode.season, episode: episode.episode,
          episodes: episodes.map(({ season, episode, title }) => ({ season, episode, title })),
        }),
      }, {
        deadlineMs: 22_000,
        sourceConcurrency: 6,
      });
      return result.streams.flatMap(stream => {
        if (!['hls', 'http'].includes(stream.protocol) || stream.validation === 'unverified') return [];
        const source = records.get(stream.sourceId);
        if (!source) return [];
        const url = relay.createUrl(base, {
          url: stream.url,
          headers: stream.headers,
          resource: stream.protocol === 'hls' ? { kind: 'playlist' } : { kind: 'file' },
        }).href;
        return [{
          url, type: stream.protocol === 'hls' ? 'hls' : 'file',
          source: source.fmhy.name, domain: source.canonicalDomain,
          height: stream.resolution?.height || 0,
          subtitles: (stream.subtitles ?? []).filter(track => /\.vtt$/i.test(track.url.pathname)).map(track => ({
            url: relay.createUrl(base, { url: track.url, headers: stream.headers, resource: { kind: 'file' } }).href,
            label: track.label || track.language || 'Subtitles', language: track.language || '',
          })),
        }];
      });
    },
    close: () => server.close(),
  };
}

module.exports = { createResolver };
