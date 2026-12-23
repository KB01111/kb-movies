import { EMBED_PROVIDERS, healthKey } from './providers/embed-registry.mjs';
import { audioSourceTier } from './ui/audio.js';

const registryHealthKeys = new Map(EMBED_PROVIDERS.flatMap(provider =>
  provider.hosts.map(host => [host, healthKey(provider.id, host)])));

const riveDomains = ['www.rivestream.app', 'rivestream.app', 'rivestream.st', 'rivestream.pro', 'rivestream.cz', 'watch.corsflix.net', 'watch.corsflix.dpdns.org'];
const lookupGroups = new Set(['Stream Aggregators', 'P-Stream Forks', 'Dedicated-Server', 'Multi-Server']);
const DAY = 86_400_000;

export function canCheckAdapter(site) {
  return lookupGroups.has(site.group) && site.url.startsWith('https:');
}

function sitePriority(site) {
  let score = 0;
  if (site.superstar) score += 8;
  else if (site.starred) score += 4;
  if (/^(?:4K|2160p)$/i.test(site.quality ?? '')) score += 3;
  if (site.group === 'Dedicated-Server') score += 2;
  return score;
}

export function nextAdapterChecks(sites, seeds, probes, now, limit) {
  const domains = new Map();
  for (const site of sites) {
    if (!canCheckAdapter(site) || seeds.has(site.domain) || domains.has(site.domain)) continue;
    const result = probes.get(site.domain);
    const dueAt = result
      ? Number(result.retry) || result.checked + (result.family ? 7 : 3) * DAY
      : 0;
    if (!result || now >= dueAt) domains.set(site.domain, site);
  }
  return [...domains.values()].sort((a, b) =>
    (probes.get(a.domain)?.checked ?? 0) - (probes.get(b.domain)?.checked ?? 0)
    || sitePriority(b) - sitePriority(a)
  ).slice(0, limit);
}

export function playbackRecords(sites, seeds, probes, families) {
  const byDomain = new Map();
  const compatible = new Set();
  for (const site of sites) {
    if (!site.url.startsWith('https:')) continue;
    const seed = seeds.get(site.domain);
    const probe = probes.get(site.domain);
    const family = seed?.family?.id ?? (canCheckAdapter(site) ? probe?.family : null);
    if (!families.has(family)) continue;
    compatible.add(site.domain);
    const item = { site, seed, family, checked: probe?.checked };
    if (!byDomain.has(site.domain)) byDomain.set(site.domain, item);
  }
  return { entries: [...byDomain.values()], compatible };
}

export function embedSources(directory, tmdbId, episode, extraEmbeds = [], health = null) {
  const candidates = [];
  if (Number.isSafeInteger(tmdbId) && tmdbId > 0) {
    const query = new URLSearchParams({ type: episode ? 'tv' : 'movie', id: tmdbId });
    if (episode) {
      query.set('season', episode.season);
      query.set('episode', episode.episode);
    }
    const rows = new Map(directory.filter(row => row.url.startsWith('https:')).map(row => [row.domain, row]));
    const discovered = directory.filter(row => row.group === 'Stream Aggregators' &&
      row.listingName?.toLowerCase() === 'rive' && !row.mirrorReference);
    for (const domain of new Set([...riveDomains, ...discovered.map(row => row.domain)])) {
      if (!rows.has(domain)) continue;
      const host = domain.endsWith('rivestream.app') ? 'watch.rivestream.app' : domain;
      if (candidates.some(item => item.host === host)) continue;
      candidates.push({
        type: 'embed', host, domain, height: 0,
        source: domain.includes('corsflix') ? 'CorsFlix' : rows.get(domain).name,
        url: `https://${host}/embed?${query}`,
      });
    }
  }
  for (const extra of Array.isArray(extraEmbeds) ? extraEmbeds : []) {
    if (!extra?.url || !extra?.host) continue;
    const key = registryHealthKeys.get(URL.parse(extra.url)?.hostname) ?? extra.healthKey;
    if (key && health?.isBenched(key)) continue;
    if (candidates.some(item => item.url === extra.url)) continue;
    candidates.push({
      type: 'embed',
      host: extra.host,
      domain: extra.domain || extra.host,
      providerId: extra.providerId,
      healthKey: key,
      tier: extra.tier,
      height: 0,
      source: extra.source || extra.host,
      url: extra.url,
      ...(extra.referer ? { referer: extra.referer } : {}),
      ...(Array.isArray(extra.audioLanguages) && extra.audioLanguages.length ? { audioLanguages: extra.audioLanguages } : {}),
      ...(extra.audioLabel ? { audioLabel: extra.audioLabel } : {}),
    });
  }
  return candidates;
}

// The renderer only needs a stable, URL-free description of each candidate;
// keeping type, tier and subtitle tracks lets it rank late arrivals and expose
// every source's subtitles without a second IPC round-trip.
export function serializeSource(source) {
  if (!source || typeof source !== 'object') return null;
  const { source: name, domain, providerId, type, tier, height, bitrate, qualityLabel, audioLanguages, audioLabel, subtitles } = source;
  const result = {
    source: name,
    domain,
    providerId,
    type,
    tier,
    height: Number(height) || 0,
    bitrate: Number(bitrate) || 0,
    qualityLabel,
  };
  if (Array.isArray(audioLanguages) && audioLanguages.length) result.audioLanguages = audioLanguages;
  if (audioLabel) result.audioLabel = audioLabel;
  if (Array.isArray(subtitles)) result.subtitles = subtitles;
  return result;
}

const TIER_RANK = { 'custom-4k': 0, 'custom-dedicated': 1, custom: 2 };

export function rankSources(streams, { preferredAudio = '' } = {}) {
  const unique = [...new Map(streams.map(stream => [stream.url, stream])).values()];
  return unique.sort((a, b) => {
    const tierRank = item => TIER_RANK[item.tier] ?? 3;
    // Preferred audio language and stream kind first, then measured height and
    // bitrate: two 1080p streams are not equal when one carries twelve times
    // the data. Unknown heights (0) stay behind measured ones.
    return audioSourceTier(a, preferredAudio) - audioSourceTier(b, preferredAudio)
      || (Number(b.height) || 0) - (Number(a.height) || 0)
      || (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0)
      || tierRank(a) - tierRank(b);
  });
}
