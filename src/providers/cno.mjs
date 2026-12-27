import { BROWSER_UA, fetchJson, firstText, pickProviderMatch, probeHlsMaster, publicHttpsUrl, sanitizeExternalId } from './http.mjs';

const ORIGIN = 'https://cno.to';
const HEADERS = { Referer: `${ORIGIN}/`, Origin: ORIGIN };

function tmdbImage(path, size = 'w500') {
  if (!path || typeof path !== 'string') return '';
  if (path.startsWith('https://')) return publicHttpsUrl(path);
  if (path.startsWith('/')) return `https://image.tmdb.org/t/p/${size}${path}`;
  return '';
}

function origin(raw) {
  return firstText(raw?.country, raw?.countries, raw?.origin_country);
}

function toCatalogItem(raw, fallbackType = 'movie', fallbackId = null) {
  const rawTitle = raw?.title || raw?.name;
  const rawIdVal = raw?.id ?? fallbackId;
  if (!raw || !rawTitle || rawIdVal == null) return null;
  const declared = raw.type || raw.media_type;
  const isTv = declared === 'tv' || declared === 'series' || fallbackType === 'series';
  const type = isTv ? 'series' : 'movie';
  const rawId = String(rawIdVal);
  const externalId = sanitizeExternalId(rawId);
  if (!externalId) return null;
  const tmdbId = /^\d+$/.test(rawId) ? Number(rawId) : null;
  const rawImdb = raw.imdbId || raw.imdb_id || raw.imdb;
  const imdbId = typeof rawImdb === 'string' && /^tt\d{7,12}$/.test(rawImdb) ? rawImdb : null;
  return {
    provider: 'cno',
    externalId,
    type,
    title: String(rawTitle).trim(),
    year: String(raw.year || raw.date || '').slice(0, 4),
    poster: tmdbImage(raw.poster, 'w500'),
    backdrop: tmdbImage(raw.backdrop, 'w1280'),
    overview: typeof raw.overview === 'string' ? raw.overview : '',
    rating: Number(raw.rating) || null,
    genres: Array.isArray(raw.genres) ? raw.genres.slice(0, 6) : [],
    country: origin(raw),
    language: firstText(raw.original_language, raw.originalLanguage, raw.language),
    popularity: Number(raw.popularity) || 0,
    imdbId,
    tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
    pageUrl: `${ORIGIN}/${type === 'series' ? 'show' : 'movie'}/${encodeURIComponent(rawId)}`,
    maxQuality: '4K',
    playable: raw.playable !== false,
  };
}

export const cnoAdapter = {
  id: 'cno',
  name: 'Cno.to',
  domains: ['cno.to', 'beta.cno.to'],
  primaryUrl: `${ORIGIN}/`,
  tier: 'custom-4k',
  maxQuality: '4K',
  sections: ['popular', 'new'],
  capabilities: { catalog: true, search: true, series: true, directStream: true },

  async browse({ type = 'movie', section = 'popular', page = 1, signal } = {}) {
    const apiType = type === 'series' ? 'tv' : 'movie';
    const safePage = Math.max(1, Number(page) || 1);
    const sort = section === 'new' ? '&sort=newest' : '';
    const res = await fetchJson(`${ORIGIN}/api/browse?type=${apiType}&page=${safePage}${sort}`, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    if (!res.ok || !Array.isArray(res.data?.results)) return { items: [], hasMore: false, nextPage: null };
    const items = res.data.results.map(item => toCatalogItem(item, type)).filter(Boolean);
    const totalPages = Number(res.data.totalPages) || 1;
    const hasMore = safePage < totalPages && items.length > 0;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async search({ query = '', type = 'movie', page = 1, signal } = {}) {
    const q = String(query).trim();
    if (!q) return this.browse({ type, page, signal });
    const safePage = Math.max(1, Number(page) || 1);
    const res = await fetchJson(`${ORIGIN}/api/search?q=${encodeURIComponent(q)}&page=${safePage}`, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    if (!res.ok || !Array.isArray(res.data?.results)) return { items: [], hasMore: false, nextPage: null };
    const wantApiType = type === 'series' ? 'tv' : 'movie';
    // Results without a type field are kept: the search endpoint omits it for some
    // rows, and dropping them hid whole titles from search.
    const items = res.data.results
      .filter(item => {
        const declared = item?.type || item?.media_type;
        return !declared || declared === wantApiType;
      })
      .map(item => toCatalogItem(item, type))
      .filter(Boolean);
    const totalPages = Number(res.data.totalPages) || 1;
    const hasMore = safePage < totalPages && items.length > 0;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async details({ externalId, type = 'movie', signal } = {}) {
    if (!externalId) return null;
    const apiType = type === 'series' ? 'tv' : 'movie';
    const res = await fetchJson(`${ORIGIN}/api/${apiType}/${encodeURIComponent(externalId)}`, { headers: HEADERS, signal });
    if (!res.ok || !res.data) return null;
    const base = toCatalogItem(res.data, type, externalId);
    if (!base) return null;
    const detail = {
      ...base,
      overview: res.data.overview || base.overview,
      runtime: res.data.runtime ? `${res.data.runtime} min` : '',
      logo: tmdbImage(res.data.logo, 'w500'),
    };
    if (type === 'series' && Array.isArray(res.data.seasonList)) {
      const seasons = res.data.seasonList.filter(s => Number.isInteger(s?.number) && s.number >= 0).slice(0, 24);
      const episodes = [];
      for (let i = 0; i < seasons.length; i += 4) {
        const chunk = seasons.slice(i, i + 4);
        const fetched = await Promise.all(chunk.map(s =>
          fetchJson(`${ORIGIN}/api/tv/${encodeURIComponent(externalId)}/season/${s.number}`, { headers: HEADERS, signal, timeoutMs: 5000 })
        ));
        for (const sRes of fetched) {
          if (!sRes.ok || !Array.isArray(sRes.data?.episodes)) continue;
          for (const ep of sRes.data.episodes) {
            if (!Number.isInteger(ep?.season) || !Number.isInteger(ep?.episode)) continue;
            episodes.push({
              season: ep.season,
              episode: ep.episode,
              title: ep.title || `Episode ${ep.episode}`,
              overview: ep.overview || '',
              thumbnail: tmdbImage(ep.still, 'w500'),
              released: ep.date || ep.airDate || ep.aired || null,
            });
          }
        }
      }
      detail.episodes = episodes;
    }
    return detail;
  },

  async resolve({ title, episode, providerRef, signal } = {}) {
    let targetId = providerRef?.externalId || (title?.tmdbId ? String(title.tmdbId) : '');
    if (!targetId && title?.title) {
      const found = await this.search({ query: title.title, type: episode ? 'series' : 'movie', page: 1, signal });
      const match = pickProviderMatch(found.items, {
        title: title.title, year: title.year, tmdbId: title.tmdbId,
        imdbId: /^tt\d{7,12}$/.test(title.imdbId || '') ? title.imdbId : title.id,
      });
      if (match) targetId = match.externalId;
    }
    if (!targetId) return [];

    const endpoints = episode
      ? [
        `${ORIGIN}/api/tv/${encodeURIComponent(targetId)}/episode/${episode.season}/${episode.episode}`,
        `${ORIGIN}/api/sources/tv/${encodeURIComponent(targetId)}/${episode.season}/${episode.episode}`,
      ]
      : [
        `${ORIGIN}/api/movie/${encodeURIComponent(targetId)}`,
        `${ORIGIN}/api/sources/movie/${encodeURIComponent(targetId)}`,
      ];
    let rawSources = [];
    for (const endpoint of endpoints) {
      const res = await fetchJson(endpoint, { headers: HEADERS, timeoutMs: 6000, signal }).catch(() => ({ ok: false, data: null }));
      if (res.blocked) return [];
      if (!res.ok) continue;
      rawSources = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.sources) ? res.data.sources : [];
      if (rawSources.length) break;
    }
    if (!rawSources.length) return [];

    const hlsCandidates = rawSources.filter(s => s?.kind === 'hls' && typeof s.url === 'string');
    const embedCandidates = rawSources.filter(s => s?.kind === 'embed' && typeof s.url === 'string');
    const probedHls = await Promise.all(hlsCandidates.map(async s => {
      const fullUrl = s.url.startsWith('http') ? publicHttpsUrl(s.url) : publicHttpsUrl(`${ORIGIN}${s.url.startsWith('/') ? '' : '/'}${s.url}`);
      if (!fullUrl) return null;
      const probe = await probeHlsMaster(fullUrl, { headers: HEADERS, timeoutMs: 5000, signal });
      if (!probe.valid) return null;
      return {
        url: fullUrl,
        type: 'hls',
        source: `Cno.to (${s.label || 'Dedicated'})`,
        providerId: 'cno',
        domain: 'cno.to',
        tier: 'custom-4k',
        // Report only what the master playlist measured; an unmeasured
        // rendition is Adaptive, not a guessed 1080p that outranks real 720p.
        height: probe.height || 0,
        bitrate: probe.bitrate || 0,
        frameRate: probe.frameRate || 0,
        videoRange: probe.videoRange || '',
        qualityLabel: probe.qualityLabel,
        codec: probe.codec,
        audioLanguages: probe.audioLanguages,
        headers: { ...HEADERS, 'User-Agent': BROWSER_UA },
        subtitles: [],
      };
    }));

    const embeds = embedCandidates.flatMap(s => {
      const safe = publicHttpsUrl(s.url);
      if (!safe) return [];
      return [{
        url: safe,
        type: 'embed',
        host: new URL(safe).hostname,
        source: `Cno.to (${s.label || 'Player'})`,
        providerId: 'cno',
        domain: 'cno.to',
        tier: 'custom-dedicated',
        height: 0,
        qualityLabel: 'Embed',
      }];
    });

    return [...probedHls.filter(Boolean), ...embeds];
  },
};
