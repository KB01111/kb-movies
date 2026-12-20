import { BROWSER_UA, fetchJson, firstText, pickProviderMatch, probeHlsMaster, publicHttpsUrl, sanitizeExternalId } from './http.mjs';

const ORIGIN = 'https://bikiniflix.xyz';
const MEDIA_ORIGIN = 'https://media.bikiniflix.xyz';
const HEADERS = { Referer: `${ORIGIN}/`, Origin: ORIGIN };
const API_POLICY = { headers: HEADERS, checkDns: true, allowedOrigins: [ORIGIN] };
const MEDIA_POLICY = { headers: HEADERS, checkDns: true, allowedOrigins: [MEDIA_ORIGIN] };

function tmdbImage(path, size = 'w500') {
  if (!path || typeof path !== 'string') return '';
  if (path.startsWith('https://')) return publicHttpsUrl(path);
  if (path.startsWith('/')) return `https://image.tmdb.org/t/p/${size}${path}`;
  return '';
}

function resolveGenreNames(raw, genreMap) {
  if (Array.isArray(raw?.genres) && raw.genres.length) {
    return raw.genres.map(g => (typeof g === 'string' ? g : g?.name || '')).filter(Boolean).slice(0, 6);
  }
  if (Array.isArray(raw?.genreIds) && genreMap?.size) {
    return raw.genreIds.map(id => genreMap.get(Number(id))).filter(Boolean).slice(0, 6);
  }
  return [];
}

function toCatalogItem(raw, fallbackType = 'movie', genreMap = null, fallbackId = null) {
  const rawTitle = raw?.name || raw?.title;
  const rawIdVal = raw?.id ?? fallbackId;
  if (!raw || !rawTitle || rawIdVal == null) return null;
  const declared = raw.type || raw.media_type;
  const isTv = declared === 'tv' || declared === 'series' || fallbackType === 'series';
  const type = isTv ? 'series' : 'movie';
  const rawId = String(rawIdVal);
  const externalId = sanitizeExternalId(rawId);
  if (!externalId) return null;
  const tmdbId = /^\d+$/.test(rawId) ? Number(rawId) : null;
  const imdbId = typeof raw.imdbId === 'string' && /^tt\d{7,12}$/.test(raw.imdbId) ? raw.imdbId : null;
  return {
    provider: 'bikiniflix',
    externalId,
    type,
    title: String(rawTitle).trim(),
    year: String(raw.year || raw.releaseDate || '').slice(0, 4),
    poster: tmdbImage(raw.poster, 'w500'),
    backdrop: tmdbImage(raw.backdrop, 'w1280'),
    overview: typeof raw.overview === 'string' ? raw.overview : '',
    rating: Number(raw.rating) || null,
    genres: resolveGenreNames(raw, genreMap),
    country: firstText(raw.country, raw.countries, raw.origin_country),
    language: firstText(raw.originalLanguage, raw.original_language, raw.language),
    popularity: Number(raw.popularity) || 0,
    imdbId,
    tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
    pageUrl: `${ORIGIN}/watch/${type === 'series' ? 'tv' : 'movie'}/${encodeURIComponent(rawId)}`,
    maxQuality: '4K',
    playable: true,
  };
}

function mediaAssetUrl(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  const candidate = raw.startsWith('http') ? raw : `${MEDIA_ORIGIN}${raw.startsWith('/') ? '' : '/'}${raw}`;
  const safe = publicHttpsUrl(candidate);
  if (!safe) return '';
  try {
    return new URL(safe).origin === MEDIA_ORIGIN ? safe : '';
  } catch {
    return '';
  }
}

export const bikiniflixAdapter = {
  id: 'bikiniflix',
  name: 'Bikiniflix',
  domains: ['bikiniflix.xyz'],
  primaryUrl: `${ORIGIN}/`,
  tier: 'custom-4k',
  maxQuality: '4K',
  sections: ['popular', 'new'],
  capabilities: { catalog: true, search: true, series: true, directStream: true },

  async browse({ type = 'movie', section = 'popular', page = 1, signal } = {}) {
    const apiType = type === 'series' ? 'tv' : 'movie';
    const safePage = Math.max(1, Number(page) || 1);
    const sort = section === 'new' ? '&sort=new' : '';
    const res = await fetchJson(`${ORIGIN}/api/browse/${apiType}?page=${safePage}${sort}`, { ...API_POLICY, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    if (!res.ok || !Array.isArray(res.data?.items)) return { items: [], hasMore: false, nextPage: null };
    const genreMap = new Map(
      (Array.isArray(res.data.genres) ? res.data.genres : [])
        .filter(g => g && g.id != null && g.name)
        .map(g => [Number(g.id), String(g.name)])
    );
    const items = res.data.items.map(item => toCatalogItem(item, type, genreMap)).filter(Boolean);
    const totalPages = Number(res.data.pages) || 1;
    const hasMore = safePage < totalPages && items.length > 0;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async search({ query = '', type = 'movie', page = 1, signal } = {}) {
    const q = String(query).trim();
    if (!q) return this.browse({ type, page, signal });
    const safePage = Math.max(1, Number(page) || 1);
    const res = await fetchJson(`${ORIGIN}/api/search?q=${encodeURIComponent(q)}&page=${safePage}`, { ...API_POLICY, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    if (!res.ok || !Array.isArray(res.data?.items)) return { items: [], hasMore: false, nextPage: null };
    const rawItems = res.data.items;
    const wantApiType = type === 'series' ? 'tv' : 'movie';
    const items = rawItems
      .filter(item => {
        const declared = item?.type || item?.media_type;
        return !declared || declared === wantApiType;
      })
      .map(item => toCatalogItem(item, type))
      .filter(Boolean);
    const totalPages = Number(res.data.pages) || 1;
    const hasMore = safePage < totalPages && rawItems.length > 0;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async details({ externalId, type = 'movie', signal } = {}) {
    if (!externalId) return null;
    const apiType = type === 'series' ? 'tv' : 'movie';
    const res = await fetchJson(`${ORIGIN}/api/title/${apiType}/${encodeURIComponent(externalId)}`, { ...API_POLICY, signal });
    if (!res.ok || !res.data) return null;
    const base = toCatalogItem(res.data, type, null, externalId);
    if (!base) return null;
    const detail = {
      ...base,
      overview: res.data.overview || base.overview,
      runtime: res.data.runtime ? `${res.data.runtime} min` : '',
    };
    if (type === 'series' && Array.isArray(res.data.seasonList)) {
      const seasons = res.data.seasonList.filter(s => Number.isInteger(s?.number) && s.number >= 0).slice(0, 24);
      const episodes = [];
      for (let i = 0; i < seasons.length; i += 4) {
        const chunk = seasons.slice(i, i + 4);
        const fetched = await Promise.all(chunk.map(s =>
          fetchJson(`${ORIGIN}/api/title/tv/${encodeURIComponent(externalId)}/season/${s.number}`, { ...API_POLICY, signal, timeoutMs: 5000 })
            .then(sRes => ({ seasonNumber: s.number, sRes }))
        ));
        for (const { seasonNumber, sRes } of fetched) {
          if (!sRes.ok || !Array.isArray(sRes.data?.episodes)) continue;
          for (const ep of sRes.data.episodes) {
            const epNum = Number(ep?.number ?? ep?.episode);
            if (!Number.isInteger(epNum) || epNum < 1) continue;
            episodes.push({
              season: seasonNumber,
              episode: epNum,
              title: ep.name || ep.title || `Episode ${epNum}`,
              overview: ep.overview || '',
              thumbnail: tmdbImage(ep.still, 'w500'),
              released: ep.airDate || ep.air_date || null,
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
    if (!targetId || !/^\d+$/.test(targetId)) return [];

    const apiType = episode ? 'tv' : 'movie';
    const epPath = episode ? `/${episode.season}/${episode.episode}` : '';
    const params = new URLSearchParams({ format: 'png' });
    if (title?.title) params.set('title', String(title.title));
    const year = String(title?.year || '').slice(0, 4);
    if (/^\d{4}$/.test(year)) params.set('year', year);

    const endpoint = `${MEDIA_ORIGIN}/source1/${apiType}/${encodeURIComponent(targetId)}${epPath}?${params}`;
    const res = await fetchJson(endpoint, { ...MEDIA_POLICY, timeoutMs: 5000, signal });
    // Only accept unencoded standard HLS streams; encoded variants (e.g. png-xor)
    // require custom client decoding outside the standard HLS relay.
    if (!res.ok || res.data?.encoded !== 'none' || typeof res.data?.url !== 'string') return [];

    const fullUrl = mediaAssetUrl(res.data.url);
    if (!fullUrl) return [];

    const probe = await probeHlsMaster(fullUrl, { ...MEDIA_POLICY, timeoutMs: 4500, signal });
    if (!probe.valid) return [];

    const subtitles = [];
    const seenSubs = new Set();
    for (const cap of Array.isArray(res.data.captions) ? res.data.captions : []) {
      const subUrl = mediaAssetUrl(cap?.url);
      if (!subUrl || seenSubs.has(subUrl)) continue;
      seenSubs.add(subUrl);
      subtitles.push({
        url: subUrl,
        label: cap.label || cap.language || 'Subtitles',
        language: cap.language || '',
        format: /\.srt(?:$|\?)/i.test(subUrl) ? 'srt' : 'vtt',
      });
    }

    return [{
      url: fullUrl,
      type: 'hls',
      source: 'Bikiniflix (Dedicated)',
      providerId: 'bikiniflix',
      domain: 'bikiniflix.xyz',
      tier: 'custom-4k',
      height: probe.height || 0,
      width: probe.width || 0,
      bitrate: probe.bitrate || 0,
      frameRate: probe.frameRate || 0,
      videoRange: probe.videoRange || '',
      qualityLabel: probe.qualityLabel,
      codec: probe.codec,
      audioLanguages: probe.audioLanguages,
      headers: { ...HEADERS, 'User-Agent': BROWSER_UA },
      subtitles,
    }];
  },
};
