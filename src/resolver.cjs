const http = require('node:http');
const { createHmac, randomBytes, timingSafeEqual } = require('node:crypto');
const express = require('express');
const { HlsRelay } = require('fmhy-webstream/src/addon/stremio-adapter/hls-relay');
const { RuntimeStreamEngine } = require('fmhy-webstream/src/engine/core/runtime-stream-engine');
const { MatcherRegistry, RegistryExtractorLookup } = require('fmhy-webstream/src/engine/registry');
const { ExtractionResolver } = require('fmhy-webstream/src/engine/resolver');
const { TransportDirector } = require('fmhy-webstream/src/engine/transport');
const { extractorRegistry } = require('fmhy-webstream/src/extractors/registry.generated');
const { families, adaptersFor, createAdapterChecks } = require('./source-adapters.cjs');
const { resolveDirectStreams } = require('./providers/registry.mjs');
const { BROWSER_UA, publicHttpsUrl, qualityLabelFor, srtToVtt } = require('./providers/http.mjs');
const { createMediaRelay, probePlaylist, readSubtitle } = require('./media-relay.cjs');
const { isPlayableSource } = require('./playable.cjs');
const { normalizeSourceAudioLanguages } = require('./ui/audio.js');

const { MAX_VTT_BYTES } = require('./subtitle-limits.cjs');

const MAX_SUBTITLE_STORE_BYTES = 32 * 1024 * 1024;

async function createResolver({ blocked = () => false } = {}) {
  const relay = new HlsRelay();
  const subKey = randomBytes(32);
  const subTargets = new Map();
  let subSeq = 0;
  let subTargetBytes = 0;

  function dropSubTarget() {
    const oldest = subTargets.keys().next().value;
    if (oldest === undefined) return;
    const entry = subTargets.get(oldest);
    subTargets.delete(oldest);
    if (typeof entry?.text === 'string') subTargetBytes -= Buffer.byteLength(entry.text);
  }

  function storeSubTarget(target) {
    const id = `${++subSeq}`;
    const sig = createHmac('sha256', subKey).update(id).digest('hex').slice(0, 24);
    subTargets.set(id, target);
    if (typeof target.text === 'string') subTargetBytes += Buffer.byteLength(target.text);
    while (subTargets.size > 400 || subTargetBytes > MAX_SUBTITLE_STORE_BYTES) dropSubTarget();
    return `${base}/sub-vtt/${id}/${sig}.vtt`;
  }

  function createSubUrl(targetUrl, headers, isVtt) {
    // A relay URL can be minted more than once for the same upstream track.
    const upstreamId = createHmac('sha256', subKey).update(targetUrl.split('#', 1)[0]).digest('hex');
    const url = isVtt
      ? relay.createUrl(base, { url: new URL(targetUrl), headers, resource: { kind: 'file' } }).href
      : storeSubTarget({ url: targetUrl, headers });
    return { url, upstreamId };
  }

  function storeSubtitle(text) {
    const body = String(text || '');
    if (!body.startsWith('WEBVTT') || Buffer.byteLength(body) > MAX_VTT_BYTES) throw new Error('Invalid subtitle');
    return storeSubTarget({ text: body });
  }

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

  router.get('/sub-vtt/:id/:sig.vtt', async (req, res) => {
    const id = String(req.params.id || '');
    const sig = String(req.params.sig || '');
    const expected = createHmac('sha256', subKey).update(id).digest('hex').slice(0, 24);
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) return res.sendStatus(403);
    const target = subTargets.get(id);
    if (!target) return res.sendStatus(404);
    res.set('Content-Type', 'text/vtt; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (typeof target.text === 'string') return res.send(target.text);
    if (!target.url || !publicHttpsUrl(target.url)) return res.sendStatus(404);
    try {
      const raw = await readSubtitle(target.url, target.headers, blocked);
      if (raw === null) return res.sendStatus(502);
      return res.send(srtToVtt(raw));
    } catch {
      return res.sendStatus(502);
    }
  });

  createMediaRelay(router, relay, blocked);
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

  function relayDirectStream(stream) {
    const url = publicHttpsUrl(stream.url instanceof URL ? stream.url.href : stream.url);
    if (!url) throw new Error('Invalid media URL');
    const mergedHeaders = { 'user-agent': BROWSER_UA };
    for (const [name, value] of Object.entries(stream.headers || {})) {
      const key = name.toLowerCase();
      if (['user-agent', 'referer', 'origin', 'accept', 'accept-language'].includes(key) && typeof value === 'string') {
        mergedHeaders[key] = value;
      }
    }
    const relayUrl = relay.createUrl(base, {
      url: new URL(url),
      headers: mergedHeaders,
      resource: stream.type === 'hls' ? { kind: 'playlist' } : { kind: 'file' },
    }).href;
    const subtitles = (Array.isArray(stream.subtitles) ? stream.subtitles : []).flatMap(track => {
      const rawUrl = track.url instanceof URL ? track.url.href : String(track.url || '');
      const safe = publicHttpsUrl(rawUrl);
      if (!safe) return [];
      const isVtt = /\.vtt(?:$|\?)/i.test(safe) && track.format !== 'srt';
      return [{
        ...createSubUrl(safe, mergedHeaders, isVtt),
        label: track.label || track.language || 'Subtitles',
        language: track.language || '',
      }];
    });
    const height = Number(stream.height) || 0;
    return {
      url: relayUrl,
      type: stream.type === 'hls' ? 'hls' : 'file',
      source: stream.source,
      providerId: stream.providerId || '',
      domain: stream.domain,
      tier: stream.tier || 'generic',
      height,
      bitrate: Number(stream.bitrate) || 0,
      frameRate: Number(stream.frameRate) || 0,
      videoRange: stream.videoRange || '',
      width: Number(stream.width) || 0,
      qualityLabel: stream.qualityLabel || qualityLabelFor(height),
      codec: stream.codec || '',
      audioLanguages: normalizeSourceAudioLanguages(stream.audioLanguages, stream.audioLabel || ''),
      ...(stream.audioLabel ? { audioLabel: stream.audioLabel } : {}),
      subtitles,
    };
  }

  return {
    base,
    relayDirectStream,
    storeSubtitle,
    probePlaylist: (url, headers, signal) => probePlaylist(url, headers, signal, blocked),
    inspect: createAdapterChecks(),
    compatible: (sites, probes) => adaptersFor(sites, probes).compatible,
    async find({ title, episode, episodes, providerRefs }, sites, probes, { signal, onMore } = {}) {
      const refs = providerRefs || title?.providers || [];
      const customTimeout = AbortSignal.timeout(9000);
      const customSignal = signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, customTimeout])
        : (signal || customTimeout);

      // Stage 1: Fast custom direct adapters (cno.to, play4u.org, etc.) — works with OR without tmdbId!
      const customTask = resolveDirectStreams({
        title, episode, episodes, providerRefs: refs, signal: customSignal,
      }).catch(() => []);

      // Stage 2: Broad fmhy-webstream direct adapters (runs in parallel when tmdbId is present)
      const webstreamTask = title?.tmdbId ? (async () => {
        if (signal?.aborted) return [];
        const { records, health } = adaptersFor(sites, probes);
        if (!records.size) return [];
        const engine = new RuntimeStreamEngine(
          { resolve: async request => request },
          { runtimeEligible: () => [...records.values()], health: () => health },
          families, extraction, transport,
        );
        const validImdb = /^tt\d{7,12}$/.test(title.id ?? '') ? title.id
          : /^tt\d{7,12}$/.test(title.imdbId ?? '') ? title.imdbId : undefined;
        const result = await engine.findStreams({
          type: episode ? 'episode' : 'movie', tmdbId: title.tmdbId, ...(validImdb ? { imdbId: validImdb } : {}),
          canonicalId: `tmdb:${title.tmdbId}`, title: title.title, year: Number(title.year) || undefined,
          ...(episode && {
            season: episode.season, episode: episode.episode,
            episodes: (episodes || []).map(({ season, episode, title }) => ({ season, episode, title })),
          }),
        }, {
          deadlineMs: 12_000,
          sourceConcurrency: 8,
          ...(signal ? { signal } : {}),
        });
        if (signal?.aborted) return [];
        const usable = result.streams.filter(stream =>
          ['hls', 'http'].includes(stream.protocol) && stream.validation !== 'unverified'
          && records.has(stream.sourceId));
        // Most extractors report a resolution, but an unmeasured master would
        // rank below every measured stream even when it carries 4K. Probe the
        // first few unmeasured playlists (bounded, parallel, short timeout) so
        // ranking compares measured heights and bitrates, not guesses.
        const measured = new Map();
        const unmeasured = usable
          .filter(stream => stream.protocol === 'hls' && !stream.resolution?.height)
          .slice(0, 12);
        for (let offset = 0; offset < unmeasured.length; offset += 6) {
          if (signal?.aborted) return [];
          await Promise.all(unmeasured.slice(offset, offset + 6).map(async stream => {
            try {
              const timeout = AbortSignal.timeout(1800);
              const probeSignal = signal && typeof AbortSignal.any === 'function'
                ? AbortSignal.any([signal, timeout]) : timeout;
              const probe = await probePlaylist(stream.url, stream.headers || {}, probeSignal, blocked);
              if (probe?.valid) measured.set(stream, probe);
            } catch { /* keep the stream unmeasured; ranking treats it as Adaptive */ }
          }));
        }
        if (signal?.aborted) return [];
        return usable.flatMap(stream => {
          const source = records.get(stream.sourceId);
          const probe = measured.get(stream);
          const height = probe?.height || stream.resolution?.height || 0;
          try { return [relayDirectStream({
            url: stream.url,
            type: stream.protocol === 'hls' ? 'hls' : 'file',
            source: source.fmhy.name,
            domain: source.canonicalDomain,
            tier: height >= 2160 ? 'custom-4k' : 'generic',
            height,
            width: probe?.width || stream.resolution?.width || 0,
            bitrate: probe?.bitrate || Number(stream.bitrate) || Number(stream.bandwidth) || 0,
            frameRate: probe?.frameRate || 0,
            videoRange: probe?.videoRange || '',
            codec: probe?.codec || '',
            audioLanguages: normalizeSourceAudioLanguages([
              ...(Array.isArray(probe?.audioLanguages) ? probe.audioLanguages : []),
              ...(Array.isArray(stream.audioLanguages) ? stream.audioLanguages : []),
              ...(stream.language ? [stream.language] : []),
            ]),
            qualityLabel: probe?.qualityLabel,
            headers: stream.headers,
            subtitles: (stream.subtitles ?? []).map(t => ({
              url: t.url, label: t.label, language: t.language,
              format: /\.srt(?:$|\?)/i.test(t.url?.pathname || '') ? 'srt' : 'vtt',
            })),
          })]; } catch { return []; }
        });
      })().catch(() => []) : Promise.resolve([]);

      const customResults = await customTask;
      if (signal?.aborted) return [];
      const customMapped = [];
      for (const item of customResults) {
        if (item.type === 'embed') {
          customMapped.push(item);
        } else if (item.type === 'hls' || item.type === 'file') {
          try { customMapped.push(relayDirectStream(item)); } catch { /* skip malformed url */ }
        }
      }

      // Any playable custom result (direct or embed) is enough to start: give
      // the FMHY engine a short grace window to join the first ranked list,
      // then hand it to onMore instead of making the viewer stare at the
      // "checking sources" screen for the engine's full 18s deadline. Late
      // arrivals still append (and auto-upgrade in the player) when they land.
      const hasPlayable = customMapped.some(isPlayableSource);
      const hasMeasuredDirect = customMapped.some(item => (item.type === 'hls' || item.type === 'file') && (Number(item.height) || 0) > 0);
      if (hasPlayable && typeof onMore === 'function') {
        let settled = false;
        let settledResults = [];
        const tracked = webstreamTask.then(extra => {
          settled = true;
          settledResults = extra;
          return extra;
        });
        const graceMs = hasMeasuredDirect ? 1500 : 2500;
        let graceTimer;
        await Promise.race([
          tracked,
          new Promise(resolve => {
            if (signal?.aborted) return resolve();
            graceTimer = setTimeout(resolve, graceMs);
            graceTimer.unref?.();
            signal?.addEventListener('abort', () => {
              clearTimeout(graceTimer);
              resolve();
            }, { once: true });
          }),
        ]);
        clearTimeout(graceTimer);
        if (signal?.aborted) return [];
        if (settled) return [...customMapped, ...settledResults];
        void tracked.then(extra => {
          if (!signal?.aborted && Array.isArray(extra) && extra.length) {
            onMore(extra);
          }
        }).catch(() => {});
        return customMapped;
      }

      const webstreamResults = await webstreamTask;
      if (signal?.aborted) return [];
      return [...customMapped, ...webstreamResults];
    },
    close: () => server.close(),
  };
}

module.exports = { createResolver, srtToVtt };
