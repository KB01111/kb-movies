import { decodeHtmlEntities, fetchText, normalizeMatchTitle, publicHttpsUrl, sanitizeExternalId } from './http.mjs';

const ORIGIN = 'https://fli.cx';
const HEADERS = { Referer: `${ORIGIN}/` };

function posterUrl(raw) {
  const value = String(raw || '');
  if (value.startsWith('//')) return publicHttpsUrl(`https:${value}`);
  if (value.startsWith('/')) return publicHttpsUrl(`${ORIGIN}${value}`);
  return publicHttpsUrl(value);
}

function filterSearchItems(items, query) {
  const needle = normalizeMatchTitle(query);
  if (!needle) return items;
  const tokens = needle.split(' ').filter(Boolean);
  return items.filter(item => {
    const title = normalizeMatchTitle(item.title);
    return title.includes(needle) || tokens.every(token => title.includes(token));
  });
}

function parseCards(html, type = 'movie') {
  const pathKind = type === 'series' ? 'tv' : 'movie';
  const seen = new Set();
  const items = [];
  const anchorRe = new RegExp(`<a[^>]+href=["'](/${pathKind}/([a-z0-9-]+))["'][^>]*>([\\s\\S]*?)</a>`, 'gi');
  for (const match of html.matchAll(anchorRe)) {
    const relUrl = match[1];
    const slug = match[2];
    const inner = match[3];
    const externalId = sanitizeExternalId(slug);
    if (!externalId || seen.has(externalId)) continue;
    const yearMatch = /-((?:19|20)\d{2})$/.exec(slug);
    const year = yearMatch?.[1] || '';
    const slugTitle = slug.replace(/-(?:19|20)\d{2}$/, '').replace(/-/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    const altMatch = /alt=["']([^"']+)["']/i.exec(inner);
    const title = decodeHtmlEntities(altMatch?.[1] || slugTitle).trim();
    if (!title || title.length < 2) continue;

    let poster = '';
    const nextImg = /\/_next\/image\?url=([^&"'\s]+)/i.exec(inner);
    if (nextImg) {
      try { poster = posterUrl(decodeURIComponent(nextImg[1])); } catch { poster = ''; }
    }
    if (!poster) {
      const imgSrc = /<img[^>]+src=["']([^"']+)["']/i.exec(inner)?.[1] || '';
      poster = posterUrl(imgSrc);
    }
    seen.add(externalId);
    items.push({
      provider: 'flicx',
      externalId,
      type,
      title,
      year,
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

export const flicxAdapter = {
  id: 'flicx',
  name: 'Flicx',
  domains: ['fli.cx'],
  primaryUrl: `${ORIGIN}/`,
  tier: 'custom-4k',
  maxQuality: '4K',
  sections: ['popular', 'new'],
  capabilities: { catalog: true, search: true, series: true, directStream: false },

  async browse({ type = 'movie', page = 1, signal } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const base = type === 'series' ? `${ORIGIN}/tv` : `${ORIGIN}/movies`;
    const url = safePage > 1 ? `${base}?page=${safePage}` : base;
    const res = await fetchText(url, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    if (!res.ok) return { items: [], hasMore: false, nextPage: null };
    const items = parseCards(res.text, type);
    const hasMore = items.length >= 12;
    return { items, hasMore, nextPage: hasMore ? safePage + 1 : null };
  },

  async search({ query = '', type = 'movie', page = 1, signal } = {}) {
    const q = String(query).trim();
    if (!q) return this.browse({ type, page, signal });
    let res = await fetchText(`${ORIGIN}/search?q=${encodeURIComponent(q)}`, { headers: HEADERS, signal });
    if (res.blocked) return { items: [], hasMore: false, nextPage: null, blocked: res.blocked };
    let items = res.ok ? filterSearchItems(parseCards(res.text, type), q) : [];
    if (!items.length) {
      // Older deployments accept the query as `query`; try it before reporting nothing.
      const alt = await fetchText(`${ORIGIN}/search?query=${encodeURIComponent(q)}`, { headers: HEADERS, signal });
      if (alt.blocked) return { items: [], hasMore: false, nextPage: null, blocked: alt.blocked };
      if (alt.ok) items = filterSearchItems(parseCards(alt.text, type), q);
    }
    return { items, hasMore: false, nextPage: null };
  },

  async details({ externalId, type = 'movie', pageUrl, signal } = {}) {
    const url = publicHttpsUrl(pageUrl) || `${ORIGIN}/${type === 'series' ? 'tv' : 'movie'}/${encodeURIComponent(externalId)}`;
    const res = await fetchText(url, { headers: HEADERS, signal });
    if (!res.ok) return null;
    const html = res.text;
    const title = decodeHtmlEntities(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1]
      || /<title[^>]*>([^<]+)<\/title>/i.exec(html)?.[1] || '').replace(/\s*[·|–:-]\s*Flicx.*$/i, '').trim();
    const overview = decodeHtmlEntities(/<meta[^>]+(?:name|property)=["'](?:og:)?description["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] || '');
    const poster = publicHttpsUrl(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i.exec(html)?.[1] || '');
    const imdbId = /\b(tt\d{7,12})\b/.exec(html)?.[1] || null;
    const tmdbMatch = /["']tmdb(?:_?id)?["']\s*[:=]\s*["']?(\d{2,9})/i.exec(html);
    const tmdbId = tmdbMatch ? Number(tmdbMatch[1]) : null;
    const year = /-((?:19|20)\d{2})$/.exec(externalId)?.[1] || '';
    if (!title) return null;
    return {
      provider: 'flicx',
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
