const riveDomains = ['www.rivestream.app', 'rivestream.app', 'rivestream.st', 'rivestream.pro', 'rivestream.cz', 'watch.corsflix.net', 'watch.corsflix.dpdns.org'];
const lookupGroups = new Set(['Stream Aggregators', 'P-Stream Forks', 'Dedicated-Server', 'Multi-Server']);
const DAY = 86_400_000;

export function canCheckAdapter(site) {
  return lookupGroups.has(site.group) && site.url.startsWith('https:');
}

export function nextAdapterChecks(sites, seeds, probes, now, limit) {
  const domains = new Map();
  for (const site of sites) {
    if (!canCheckAdapter(site) || seeds.has(site.domain) || domains.has(site.domain)) continue;
    const result = probes.get(site.domain);
    if (!result || now - result.checked >= (result.family ? 7 : 3) * DAY) domains.set(site.domain, site);
  }
  return [...domains.values()].sort((a, b) =>
    (probes.get(a.domain)?.checked ?? 0) - (probes.get(b.domain)?.checked ?? 0)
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

export function embedSources(directory, tmdbId, episode) {
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return [];
  const query = new URLSearchParams({ type: episode ? 'tv' : 'movie', id: tmdbId });
  if (episode) {
    query.set('season', episode.season);
    query.set('episode', episode.episode);
  }
  const rows = new Map(directory.filter(row => row.url.startsWith('https:')).map(row => [row.domain, row]));
  const discovered = directory.filter(row => row.group === 'Stream Aggregators' &&
    row.listingName?.toLowerCase() === 'rive' && !row.mirrorReference);
  const candidates = [];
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
  return candidates;
}

export function rankSources(streams) {
  const unique = [...new Map(streams.map(stream => [stream.url, stream])).values()];
  return unique.sort((a, b) => {
    const rank = item => item.type === 'embed' ? 1 : 0;
    return rank(a) - rank(b) || b.height - a.height;
  });
}
