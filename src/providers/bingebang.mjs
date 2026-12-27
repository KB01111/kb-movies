import { decodeHtmlEntities, fetchJson, fetchText, firstText, publicHttpsUrl, sanitizeExternalId, titleMatchesQuery } from './http.mjs';

const ORIGIN = 'https://bingebang.sx';
const HEADERS = { Referer: `${ORIGIN}/` };

function tmdbImage(path, size = 'w500') {
  if (!path || typeof path !== 'string') return '';
  if (path.startsWith('https://')) return publicHttpsUrl(path);
  if (path.startsWith('/')) return `https://image.tmdb.org/t/p/${size}${path}`;
  return '';
}

function toApiCatalogItem(raw, fallbackType = 'movie') {
  const title = String(raw?.title || raw?.name || '').trim();
  if (!raw || !title) return null;
  const declared = raw.media_type || raw.type;
  const type = declared === 'tv' || declared === 'series' || fallbackType === 'series' ? 'series' : 'movie';
  const relUrl = typeof raw.url === 'string' && raw.url.startsWith('/') ? raw.url : '';
  const slugMatch = /\/(?:movie|tv)\/watch\/([^"'?#]+)/i.exec(relUrl);
  const externalId = sanitizeExternalId(slugMatch?.[1] || String(raw.id ?? ''));
  if (!externalId) return null;
  const imdbId = typeof raw.imdb_id === 'string' && /^tt\d{7,12}$/.test(raw.imdb_id)
    ? raw.imdb_id
    : typeof raw.imdbId === 'string' && /^tt\d{7,12}$/.test(raw.imdbId) ? raw.imdbId : null;
  const rawTmdb = Number(raw.tmdb_id ?? raw.tmdbId);
  return {
    provider: 'bingebang',
    externalId,
    type,
    title,
    year: String(raw.year || raw.release_date || raw.first_air_date || '').slice(0, 4),
    poster: tmdbImage(raw.poster_path || raw.poster, 'w500'),
    backdrop: tmdbImage(raw.backdrop_path || raw.backdrop, 'w1280'),
    overview: typeof raw.overview === 'string' ? raw.overview : '',
    rating: Number(raw.vote_average || raw.rating) || null,
    genres: Array.isArray(raw.genres) ? raw.genres.map(g => (typeof g === 'string' ? g : g?.name || '')).filter(Boolean).slice(0, 6) : [],
    country: firstText(raw.country, raw.origin_country),
    language: firstText(raw.original_language, raw.language),
    popularity: Number(raw.popularity) || 0,
    imdbId,
    tmdbId: Number.isSafeInteger(rawTmdb) && rawTmdb > 0 ? rawTmdb : null,
    pageUrl: relUrl ? `${ORIGIN}${relUrl}` : `${ORIGIN}/${type === 'series' ? 'tv' : 'movie'}/watch/${encodeURIComponent(externalId)}`,
    maxQuality: '4K',
    playable: true,
  };
}

function parseCards(html, type = 'movie') {
  const pathKind = type === 'series' ? 'tv' : 'movie';
  const seen = new Set();
  const items = [];
  // Match anchor tags pointing to /movie/watch/<slug> or /tv/watch/<slug>
  const anchorRe = new RegExp(`<a[^>]+href=["'](/${pathKind}/watch/([^"'?#]+))["'][^>]*>([\\s\\S]*?)</a>`, 'gi');
  for (const match of html.matchAll(anchorRe)) {
    const relUrl = match[1];
    const slug = match[2];
    const inner = match[3];
    const externalId = sanitizeExternalId(slug);
    if (!externalId || seen.has(externalId)) continue;
    const imgMatch = /<img[^>]+(?:data-src|src)=["']([^"']+)["'][^>]*>/i.exec(inner);
    const altMatch = /alt=["']([^"']+)["']/i.exec(inner);
    const headingMatch = /<(?:h[1-6]|span|div|p)[^>]*class=["'][^"']*title[^"']*["'][^>]*>([^<]+)</i.exec(inner);
    const slugParts = slug.replace(/-[a-z0-9]{6}$/i, '');
    const yearFromSlug = /(?:^|-)((?:19|20)\d{2})$/.exec(slugParts)?.[1] || '';
    const titleFromSlug = slugParts.replace(/-(?:19|20)\d{2}$/, '').replace(/-/g, ' ')
      .replace(/\b\w/g, c => c.toUpperCase());
    const title = decodeHtmlEntities(headingMatch?.[1] || altMatch?.[1] || titleFromSlug).replace(/\s+poster$/i, '').trim();
    if (!title || title.length < 2) continue;
    const rawPoster = imgMatch?.[1] || '';
    const poster = rawPoster.startsWith('//') ? publicHttpsUrl(`https:${rawPoster}`)
      : rawPoster.startsWith('/') ? publicHttpsUrl(`${ORIGIN}${rawPoster}`)
      : publicHttpsUrl(rawPoster);
    const yearMatch = /\b((?:19|20)\d{2})\b/.exec(inner.replace(/<[^>]*>/g, ' '));
    seen.add(externalId);
    items.push({
      provider: 'bingebang',
      externalId,
      type,
      title,
      year: yearFromSlug || yearMatch?.[1] || '',
      poster,
      backdrop: '',
      overview: '',
      rating: null,
      genres: [],
      imdbId: null,
      tmdbId: null,
      pageUrl: `${ORIGIN}${relUrl}`,
      maxQuality: '4K',
      playable: true,
    });
  }
  return items;
}

export const bingebangAdapter = {
  id: 'bingebang',
  name: 'BingeBang',
  domains: ['bingebang.sx'],
  primaryUrl: `${ORIGIN}/`,
  tier: 'custom-4k',
  maxQuality: '4K',
  sections: ['popular', 'new'],
  capabilities: { catalog: true, search: true, series: true, directStream: false },

  async browse({ type = 'movie', section = 'popular', page = 1, signal } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const apiType = type === 'series' ? 'tv' : 'movie';
    const sort = section === 'new' ? 'release_date.desc' : 'popularity.desc';
    const url = `${ORIGIN}/explore?type=${apiType}&sort=${sort}&page=${safePage}`;
    let res = await fetchText(url, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    let items = res.ok ? parseCards(res.text, type) : [];
    if (!items.length && safePage === 1) {
      res = await fetchText(`${ORIGIN}/${type === 'series' ? 'tv' : 'movies'}`, { headers: HEADERS, signal });
      if (res.ok) items = parseCards(res.text, type);
    }
    const hasMore = items.length >= 12;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async search({ query = '', type = 'movie', page = 1, signal } = {}) {
    const q = String(query).trim();
    if (!q) return this.browse({ type, page, signal });
    const safePage = Math.max(1, Number(page) || 1);
    const apiType = type === 'series' ? 'tv' : 'movie';
    const apiRes = await fetchJson(`${ORIGIN}/api/search/${apiType}?query=${encodeURIComponent(q)}&page=${safePage}`, { headers: HEADERS, signal })
      .catch(() => ({ ok: false, data: null }));
    if (apiRes.blocked) return { items: [], hasMore: false, nextPage: null, blocked: apiRes.blocked };
    if (apiRes.ok && Array.isArray(apiRes.data?.results)) {
      const items = apiRes.data.results
        .map(item => toApiCatalogItem(item, type))
        .filter(item => item && item.type === type && titleMatchesQuery(q, item.title));
      const totalPages = Number(apiRes.data.total_pages || apiRes.data.totalPages) || 1;
      const hasMore = safePage < totalPages && apiRes.data.results.length > 0;
      return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
    }
    let res = await fetchText(`${ORIGIN}/explore?type=${apiType}&q=${encodeURIComponent(q)}&page=${safePage}`, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    let cards = res.ok ? parseCards(res.text, type) : [];
    if (!cards.length) {
      // The site moved its search box around before; the dedicated page is the fallback.
      res = await fetchText(`${ORIGIN}/search?type=${apiType}&q=${encodeURIComponent(q)}`, { headers: HEADERS, signal });
      if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
      if (res.ok) cards = parseCards(res.text, type);
    }
    const items = cards.filter(item => titleMatchesQuery(q, item.title));
    return { items, hasMore: false, nextPage: null };
  },

  async details({ externalId, type = 'movie', pageUrl, signal } = {}) {
    const url = publicHttpsUrl(pageUrl) || `${ORIGIN}/${type === 'series' ? 'tv' : 'movie'}/watch/${encodeURIComponent(externalId)}`;
    const res = await fetchText(url, { headers: HEADERS, signal });
    if (!res.ok) return null;
    const html = res.text;
    const title = decodeHtmlEntities(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1]
      || /<title[^>]*>([^<]+)<\/title>/i.exec(html)?.[1] || '').replace(/\s*[·|–-]\s*BingeBang.*$/i, '').trim();
    const overview = decodeHtmlEntities(/<meta[^>]+(?:name|property)=["'](?:og:)?description["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] || '');
    const poster = publicHttpsUrl(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] || '');
    const imdbId = /\b(tt\d{7,12})\b/.exec(html)?.[1] || null;
    const tmdbMatch = /["']tmdb(?:_?id)?["']\s*[:=]\s*["']?(\d{2,9})/i.exec(html);
    const tmdbId = tmdbMatch ? Number(tmdbMatch[1]) : null;
    const year = /\b((?:19|20)\d{2})\b/.exec(externalId)?.[1] || '';
    if (!title) return null;
    return {
      provider: 'bingebang',
      externalId: sanitizeExternalId(externalId),
      type,
      title,
      year,
      poster,
      backdrop: poster,
      overview,
      rating: null,
      genres: [],
      imdbId,
      tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
      pageUrl: url,
      maxQuality: '4K',
      playable: true,
    };
  },
};
