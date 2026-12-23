import { BROWSER_UA, fetchJson, fetchText, firstText, pickProviderMatch, probeHlsMaster, publicHttpsUrl, sanitizeExternalId } from './http.mjs';
import { formatAudioLanguage, normalizeSourceAudioLanguages } from '../ui/audio.js';

const ORIGIN = 'https://play4u.org';
const HEADERS = { Referer: `${ORIGIN}/`, Origin: ORIGIN };

export function unsealPlay4u(raw, sealKey = 'pa4u-stream-seal-v1') {
  if (typeof raw !== 'string') return '';
  if (raw.startsWith('https://')) return publicHttpsUrl(raw);
  if (!raw.startsWith('pa!~')) return '';
  try {
    const b64 = raw.slice(4).replace(/-/g, '+').replace(/_/g, '/');
    const buf = Buffer.from(b64, 'base64');
    let out = '';
    for (let i = 0; i < buf.length; i += 1) {
      out += String.fromCharCode(buf[i] ^ sealKey.charCodeAt(i % sealKey.length));
    }
    return publicHttpsUrl(out);
  } catch {
    return '';
  }
}

function origin(raw) {
  return firstText(raw?.country, raw?.country_name, raw?.origin_country);
}

function toCatalogItem(raw, fallbackType = 'movie') {
  if (!raw || !raw.title) return null;
  const imdb = raw.imdb_id || raw.imdb || (typeof raw.key === 'string' && /^tt\d{7,12}$/.test(raw.key) ? raw.key : null);
  const externalId = sanitizeExternalId(imdb || raw.key || String(raw.id ?? ''));
  if (!externalId) return null;
  const type = raw.type === 'series' || raw.type_slug === 'series' || fallbackType === 'series' ? 'series' : 'movie';
  const tmdbId = Number(raw.tmdb_id);
  const poster = publicHttpsUrl(raw.poster || raw.poster_url || (raw.poster_path ? `https://image.tmdb.org/t/p/w500${raw.poster_path}` : ''));
  const backdrop = publicHttpsUrl(raw.backdrop || raw.cover_url || '');
  return {
    provider: 'play4u',
    externalId,
    type,
    title: String(raw.title).trim(),
    year: String(raw.year || raw.release_date || '').slice(0, 4),
    poster,
    backdrop,
    overview: typeof raw.overview === 'string' ? raw.overview : '',
    rating: Number(raw.rating || raw.imdb_rating) || null,
    genres: Array.isArray(raw.genres) ? raw.genres.slice(0, 6) : [],
    country: origin(raw),
    language: firstText(raw.original_language, raw.language),
    popularity: Number(raw.popularity) || 0,
    imdbId: imdb && /^tt\d{7,12}$/.test(imdb) ? imdb : null,
    tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
    pageUrl: `${ORIGIN}/${type === 'series' ? 'series' : 'watch'}/${encodeURIComponent(imdb || externalId)}`,
    maxQuality: '1080p',
    playable: true,
  };
}

function extractInlineJson(html, varName) {
  const marker = `window.${varName}`;
  const start = html.indexOf(marker);
  if (start < 0) return null;
  const eq = html.indexOf('=', start + marker.length);
  if (eq < 0) return null;
  const brace = html.indexOf('{', eq);
  if (brace < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = brace; i < html.length; i += 1) {
    const ch = html[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(html.slice(brace, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function extractSealKey(html) {
  return /window\.__PA_SEAL_KEY__\s*=\s*["']([^"']+)["']/.exec(html)?.[1] || 'pa4u-stream-seal-v1';
}

export const play4uAdapter = {
  id: 'play4u',
  name: 'Play4u',
  domains: ['play4u.org', 'hdplay4u.tv', 'vegaplay.im'],
  primaryUrl: `${ORIGIN}/`,
  tier: 'custom-dedicated',
  maxQuality: '1080p',
  sections: ['popular', 'new'],
  capabilities: { catalog: true, search: true, series: true, directStream: true },

  async browse({ type = 'movie', page = 1, signal } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const apiType = type === 'series' ? 'series' : 'movie';
    const res = await fetchJson(`${ORIGIN}/api/search.php?page=${safePage}&type=${apiType}`, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    if (!res.ok || !Array.isArray(res.data?.items)) return { items: [], hasMore: false, nextPage: null };
    const items = res.data.items.map(item => toCatalogItem(item, type)).filter(Boolean);
    const totalPages = Number(res.data.pages) || 1;
    const hasMore = safePage < totalPages && items.length > 0;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async search({ query = '', type = 'movie', page = 1, signal } = {}) {
    const q = String(query).trim();
    if (!q) return this.browse({ type, page, signal });
    const safePage = Math.max(1, Number(page) || 1);
    const apiType = type === 'series' ? 'series' : 'movie';
    const res = await fetchJson(`${ORIGIN}/api/search.php?page=${safePage}&type=${apiType}&q=${encodeURIComponent(q)}`, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    if (!res.ok || !Array.isArray(res.data?.items)) return { items: [], hasMore: false, nextPage: null };
    const items = res.data.items.map(item => toCatalogItem(item, type)).filter(Boolean);
    const totalPages = Number(res.data.pages) || 1;
    const hasMore = safePage < totalPages;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async details({ externalId, type = 'movie', pageUrl, signal } = {}) {
    const url = publicHttpsUrl(pageUrl) || `${ORIGIN}/${type === 'series' ? 'series' : 'watch'}/${encodeURIComponent(externalId)}`;
    const res = await fetchText(url, { headers: HEADERS, signal });
    if (!res.ok) return null;
    const playData = extractInlineJson(res.text, '__PA_PLAY__');
    const seriesData = extractInlineJson(res.text, '__PA_SERIES__');
    const raw = seriesData || playData?.movie || playData?.item || (playData?.title ? { ...playData, id: externalId } : null);
    if (!raw) return null;
    const base = toCatalogItem(raw, type);
    if (!base) return null;
    const rawSeasons = Array.isArray(seriesData?.seasons)
      ? seriesData.seasons
      : seriesData?.seasons && typeof seriesData.seasons === 'object'
        ? Object.values(seriesData.seasons)
        : [];
    if (type === 'series' && rawSeasons.length) {
      const episodes = [];
      for (const s of rawSeasons) {
        if (!s || typeof s !== 'object') continue;
        const sNum = Number(s.season_number ?? s.number ?? s.season);
        const rawEps = Array.isArray(s.episodes)
          ? s.episodes
          : s.episodes && typeof s.episodes === 'object' ? Object.values(s.episodes) : [];
        for (const ep of rawEps) {
          const eNum = Number(ep?.episode_number ?? ep?.number ?? ep?.episode);
          if (!Number.isInteger(sNum) || !Number.isInteger(eNum)) continue;
          episodes.push({
            season: sNum,
            episode: eNum,
            title: ep.title || ep.name || `Episode ${eNum}`,
            overview: ep.overview || '',
            thumbnail: publicHttpsUrl(ep.still_url || ep.still || ''),
            released: ep.air_date || null,
          });
        }
      }
      if (episodes.length) base.episodes = episodes;
    }
    return base;
  },

  async resolve({ title, episode, providerRef, signal } = {}) {
    let key = providerRef?.externalId || (/^tt\d{7,12}$/.test(title?.id ?? '') ? title.id
      : /^tt\d{7,12}$/.test(title?.imdbId ?? '') ? title.imdbId : '');
    if (!key && title?.title) {
      const found = await this.search({ query: title.title, type: episode ? 'series' : 'movie', page: 1, signal });
      const match = pickProviderMatch(found.items, {
        title: title.title, year: title.year, tmdbId: title.tmdbId,
        imdbId: /^tt\d{7,12}$/.test(title.imdbId || '') ? title.imdbId : title.id,
      });
      if (match) key = match.imdbId || match.externalId;
    }
    if (!key) return [];

    const pageUrl = episode
      ? `${ORIGIN}/series/${encodeURIComponent(key)}?s=${episode.season}&e=${episode.episode}`
      : `${ORIGIN}/watch/${encodeURIComponent(key)}`;
    const res = await fetchText(pageUrl, { headers: HEADERS, timeoutMs: 6500, signal });
    if (!res.ok) return [];
    const sealKey = extractSealKey(res.text);
    const playData = extractInlineJson(res.text, '__PA_PLAY__');
    if (!playData?.ok || !Array.isArray(playData.streams)) return [];

    // Subtitle tracks are often attached to only one stream variant, so collect
    // every track before the stream list is trimmed for playback candidates.
    const subtitles = [];
    const seenSubtitleUrls = new Set();
    for (const stream of playData.streams) {
      for (const sub of Array.isArray(stream?.subtitles) ? stream.subtitles : []) {
        const subUrl = unsealPlay4u(sub?.url || sub?.src, sealKey);
        if (!subUrl || seenSubtitleUrls.has(subUrl)) continue;
        seenSubtitleUrls.add(subUrl);
        subtitles.push({
          url: subUrl,
          label: sub.label || sub.language || 'Subtitles',
          language: sub.lang || sub.language || '',
          format: /\.srt(?:$|\?)/i.test(subUrl) ? 'srt' : 'vtt',
        });
      }
    }

    const declaredLanguages = (stream) => (Array.isArray(stream?.languages) ? stream.languages : [])
      .map(entry => (typeof entry === 'string' ? entry : (entry?.code || entry?.name || '')))
      .filter(Boolean);

    const hlsCandidates = playData.streams
      .slice(0, 4)
      .map(stream => ({ stream, hlsUrl: unsealPlay4u(stream?.m3u8_url, sealKey) }))
      .filter(entry => Boolean(entry.hlsUrl));

    if (!hlsCandidates.length) {
      const embedUrl = publicHttpsUrl(playData.embed_url);
      if (!embedUrl) return [];
      return [{
        url: embedUrl,
        type: 'embed',
        host: new URL(embedUrl).hostname,
        source: 'Play4u (Player)',
        providerId: 'play4u',
        domain: 'play4u.org',
        referer: `${ORIGIN}/`,
        tier: 'custom-dedicated',
        height: 0,
        qualityLabel: 'Embed',
      }];
    }

    const streams = await Promise.all(hlsCandidates.map(async ({ stream, hlsUrl }) => {
      const probe = await probeHlsMaster(hlsUrl, { headers: HEADERS, timeoutMs: 5500, signal });
      if (!probe.valid) return null;
      const audioLanguages = normalizeSourceAudioLanguages(
        [...(probe.audioLanguages || []), ...declaredLanguages(stream), stream.lang, stream.language, stream.audio].filter(Boolean),
        stream.label || '',
      );
      const audioLabel = audioLanguages.length === 1 ? formatAudioLanguage(audioLanguages[0]) : '';
      return {
        url: hlsUrl,
        type: 'hls',
        source: stream.label ? `Play4u (${stream.label})` : 'Play4u',
        providerId: 'play4u',
        domain: 'play4u.org',
        tier: 'custom-dedicated',
        // Report only what the master playlist measured; an unmeasured
        // rendition is Adaptive, not a guessed 1080p that outranks real 720p.
        height: probe.height || 0,
        bitrate: probe.bitrate || 0,
        frameRate: probe.frameRate || 0,
        videoRange: probe.videoRange || '',
        qualityLabel: probe.qualityLabel,
        codec: probe.codec,
        audioLanguages,
        ...(audioLabel ? { audioLabel } : {}),
        headers: { ...HEADERS, 'User-Agent': BROWSER_UA },
        subtitles,
      };
    }));
    return streams.filter(Boolean);
  },
};
