import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

export const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const dnsCache = new Map();
const DNS_CACHE_TTL_MS = 5 * 60_000;

export function isPrivateIp(ip) {
  if (typeof ip !== 'string' || !ip) return true;
  let addr = ip.trim().toLowerCase();
  if (addr.startsWith('::ffff:')) {
    const mapped = addr.slice(7);
    if (isIP(mapped) === 4) addr = mapped;
  }
  const family = isIP(addr);
  if (family === 4) {
    const parts = addr.split('.').map(Number);
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true; // benchmark
    if (a >= 224) return true; // multicast & reserved
    return false;
  }
  if (family === 6) {
    const stripped = addr.split('%')[0];
    if (stripped === '::' || stripped === '::1') return true;
    const first = stripped.split(':')[0] || '0';
    const head = Number.parseInt(first, 16);
    if (!Number.isFinite(head)) return true;
    // Restrict media destinations to global unicast. This also excludes
    // alternate IPv4-mapped forms that were not handled by the dotted parser.
    return (head & 0xe000) !== 0x2000 || head === 0x2002;
  }
  return true;
}

async function isBlockedByDns(hostname, lookupFn = lookup) {
  const key = hostname.toLowerCase();
  if (lookupFn === lookup) {
    const cached = dnsCache.get(key);
    if (cached && cached.expires > Date.now()) return cached.blocked;
  }
  try {
    const records = await lookupFn(key, { all: true, verbatim: true });
    const blocked = Array.isArray(records) && records.some(rec => isPrivateIp(rec.address));
    if (lookupFn === lookup) {
      dnsCache.set(key, { blocked, expires: Date.now() + DNS_CACHE_TTL_MS });
      if (dnsCache.size > 512) dnsCache.delete(dnsCache.keys().next().value);
    }
    return blocked;
  } catch {
    return false;
  }
}

export function publicHttpsUrl(raw) {
  if (typeof raw !== 'string') return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !url.hostname.includes('.') || isIP(url.hostname) ||
        /\.(localhost|local|internal|lan|test)$/i.test(url.hostname)) {
      return '';
    }
    return url.href;
  } catch {
    return '';
  }
}

export function sanitizeExternalId(raw) {
  return String(raw ?? '').trim().replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 96);
}

// Provider payloads disagree on field names and often send an empty string for the
// one they do have, so metadata falls through to the next spelling instead of
// stopping at a blank value.
export function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const joined = value.filter(part => typeof part === 'string' && part.trim()).join(', ');
      if (joined) return joined;
    }
  }
  return '';
}

function normalizedTitle(value) {
  return String(value ?? '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function exactTitleMatch(items, title) {
  const wanted = normalizedTitle(title?.title);
  if (!wanted || !Array.isArray(items)) return null;
  const year = String(title?.year ?? '').slice(0, 4);
  const matches = items.filter(item => {
    if (normalizedTitle(item?.title) !== wanted) return false;
    const candidateYear = String(item?.year ?? '').slice(0, 4);
    return !year || !candidateYear || year === candidateYear;
  });
  return matches.find(item => year && String(item.year ?? '').slice(0, 4) === year) || matches[0] || null;
}

export function qualityLabelFor(height) {
  const n = Number(height) || 0;
  if (n >= 2160) return '4K';
  if (n >= 1440) return '1440p';
  if (n >= 1080) return '1080p';
  if (n >= 720) return '720p';
  return n > 0 ? `${n}p` : 'Adaptive';
}

export function isChallengeResponse(status, headers, body = '') {
  const cf = headers?.get?.('cf-mitigated') || '';
  if (cf) return true;
  if (status === 403 || status === 503) {
    if (/Just a moment\.\.\.|challenge-platform|cf-turnstile|Verify you are human|ddos-guard/i.test(body)) return true;
  }
  if (/\.within\.website\/x\/cmd\/anubis|Making sure you(&#39;|')re not a bot/i.test(body)) return true;
  return false;
}

function combineSignals(signal, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs);
  if (!signal) return timer;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timer]);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener('abort', onAbort, { once: true });
  timer.addEventListener('abort', onAbort, { once: true });
  return controller.signal;
}

export async function fetchSafeBytes(url, { headers = {}, timeoutMs = 6500, signal, maxBytes = 2 * 1024 * 1024, maxRedirects = 3, extraInit = {}, checkDns = false, lookupFn = lookup } = {}) {
  let current = publicHttpsUrl(url);
  if (!current) return { ok: false, status: 0, url: '', contentType: '', headers: null, bytes: null };
  const combined = combineSignals(signal, timeoutMs);
  const hasUserAgent = Object.keys(headers ?? {}).some(key => key.toLowerCase() === 'user-agent');
  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (checkDns && await isBlockedByDns(new URL(current).hostname, lookupFn)) {
      return { ok: false, status: 0, url: current, contentType: '', headers: null, bytes: null, blocked: 'ssrf' };
    }
    let response;
    try {
      response = await fetch(current, {
        ...extraInit,
        headers: {
          ...(!hasUserAgent && { 'User-Agent': BROWSER_UA }),
          'Accept': 'text/html,application/json,application/vnd.apple.mpegurl,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
          ...headers,
        },
        redirect: 'manual',
        signal: combined,
      });
    } catch {
      return { ok: false, status: 0, url: current, contentType: '', headers: null, bytes: null };
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel?.().catch(() => {});
      if (!location || hop === maxRedirects) {
        return { ok: false, status: response.status, url: current, contentType: '', headers: response.headers, bytes: null };
      }
      let nextUrl = '';
      try { nextUrl = publicHttpsUrl(new URL(location, current).href); } catch { nextUrl = ''; }
      if (!nextUrl) return { ok: false, status: 0, url: current, contentType: '', headers: response.headers, bytes: null, blocked: 'ssrf' };
      current = nextUrl;
      continue;
    }
    const contentType = response.headers.get('content-type') || '';
    if (!response.body) {
      return { ok: response.ok, status: response.status, url: current, contentType, headers: response.headers, bytes: new Uint8Array(0) };
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, url: current, contentType, headers: response.headers, bytes: null };
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      return { ok: false, status: 0, url: current, contentType, headers: response.headers, bytes: null };
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: response.ok, status: response.status, url: current, contentType, headers: response.headers, bytes: merged };
  }
  return { ok: false, status: 0, url: current, contentType: '', headers: null, bytes: null };
}

export async function fetchText(url, { headers = {}, timeoutMs = 6500, signal, maxBytes = 2 * 1024 * 1024 } = {}) {
  const res = await fetchSafeBytes(url, { headers, timeoutMs, signal, maxBytes });
  if (!res.bytes) return { ok: false, status: res.status, url: res.url, contentType: res.contentType, text: '', blocked: res.blocked };
  const text = new TextDecoder().decode(res.bytes);
  if (isChallengeResponse(res.status, res.headers, text)) {
    return { ok: false, status: res.status, url: res.url, contentType: res.contentType, text: '', blocked: 'challenge' };
  }
  return { ok: res.ok, status: res.status, url: res.url, contentType: res.contentType, text };
}

export async function fetchJson(url, opts = {}) {
  const res = await fetchText(url, {
    ...opts,
    headers: { Accept: 'application/json, */*;q=0.8', ...(opts.headers || {}) },
  });
  if (!res.ok) return { ...res, data: null };
  try {
    return { ...res, data: JSON.parse(res.text) };
  } catch {
    return { ...res, ok: false, data: null };
  }
}

export function parseHlsMaster(manifest) {
  const empty = {
    valid: false, height: 0, width: 0, bitrate: 0, frameRate: 0, videoRange: '',
    qualityLabel: 'Adaptive', codec: '', audioLanguages: [],
  };
  if (typeof manifest !== 'string' || !manifest.trimStart().startsWith('#EXTM3U')) {
    return empty;
  }
  // The best variant wins on height first, then bandwidth: a 1080p rendition at
  // 12 Mbps is visibly better than a 1080p rendition at 800 kbps, and ranking
  // needs the bitrate to tell them apart.
  let best = { height: 0, width: 0, bitrate: 0, frameRate: 0, videoRange: '', codec: '' };
  let maxHeight = 0;
  let maxBitrate = 0;
  const audioLanguages = new Set();
  for (const line of manifest.split(/\r?\n/)) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const resMatch = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
      const width = resMatch ? Number(resMatch[1]) : 0;
      const height = resMatch ? Number(resMatch[2]) : 0;
      const attributes = line.slice('#EXT-X-STREAM-INF:'.length).trimEnd().replace(/"[^"]*"/g, '""');
      const bandwidth = Number(/(?:^|,)\s*BANDWIDTH=(\d+)(?=,|$)/i.exec(attributes)?.[1])
        || Number(/(?:^|,)\s*AVERAGE-BANDWIDTH=(\d+)(?=,|$)/i.exec(attributes)?.[1]) || 0;
      maxBitrate = Math.max(maxBitrate, bandwidth);
      const candidate = {
        height,
        width,
        bitrate: bandwidth,
        frameRate: Number(/FRAME-RATE=([\d.]+)/i.exec(line)?.[1]) || 0,
        videoRange: /VIDEO-RANGE=([^,\s]+)/i.exec(line)?.[1] || '',
        codec: /CODECS="([^"]+)"/i.exec(line)?.[1] || '',
      };
      const better = candidate.height > best.height
        || (candidate.height === best.height && candidate.height > 0 && candidate.bitrate > best.bitrate)
        || (candidate.height === 0 && best.height === 0 && candidate.bitrate > best.bitrate);
      if (better) best = candidate;
      maxHeight = Math.max(maxHeight, height);
    } else if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO/i.test(line)) {
      const lang = /LANGUAGE="([^"]+)"/i.exec(line)?.[1] || /NAME="([^"]+)"/i.exec(line)?.[1];
      if (lang) audioLanguages.add(lang);
    }
  }
  const height = best.height || maxHeight;
  return {
    valid: true,
    height,
    width: best.width,
    bitrate: best.bitrate || maxBitrate,
    frameRate: best.frameRate,
    videoRange: best.videoRange,
    qualityLabel: qualityLabelFor(height),
    codec: best.codec,
    audioLanguages: [...audioLanguages],
  };
}

// Provider search results spell titles inconsistently ("The Matrix" vs
// "Matrix", punctuation, casing). Match on IDs first, then on a normalised
// title, and never fall back to the first result: playing the wrong title is
// worse than reporting no match and letting other sources answer.
export function normalizeMatchTitle(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// A subtitle after a colon or spaced dash belongs to the same work when a
// metadata provider lists the shortened title instead. Matching keeps the
// base title only for a connector's own comparison, never as a replacement
// for the full display title.
export function titleBase(value) {
  const raw = String(value ?? '').trim();
  const cut = raw.search(/\s*[:\u2013\u2014]\s*|\s+-\s+/);
  return normalizeMatchTitle(cut > 0 ? raw.slice(0, cut) : raw);
}

// Searches should find a work whether the query or the connector row carries
// the full subtitle ("The Continental: From the World of John Wick") or only
// the short title ("The Continental").
export function titleMatchesQuery(query, title) {
  const needle = normalizeMatchTitle(query);
  if (!needle) return true;
  const candidate = normalizeMatchTitle(title);
  if (!candidate) return false;
  if (candidate.includes(needle)) return true;
  const needleTokens = needle.split(' ').filter(Boolean);
  const candidateTokens = candidate.split(' ').filter(Boolean);
  if (candidateTokens.length && candidateTokens.every(token => needleTokens.includes(token))) return true;
  return needleTokens.every(token => candidateTokens.includes(token));
}

function stripLeadingArticle(title) {
  return title.replace(/^(?:the|a|an)\s+/, '');
}

export function pickProviderMatch(items, { title = '', year = '', tmdbId = null, imdbId = null } = {}) {
  if (!Array.isArray(items) || !items.length) return null;
  const wantedYear = String(year || '').slice(0, 4);
  const exact = normalizeMatchTitle(title);
  const stripped = stripLeadingArticle(exact);
  const wantedImdb = /^tt\d{7,12}$/.test(imdbId || '') ? imdbId : null;
  const wantedTmdb = Number.isSafeInteger(Number(tmdbId)) && Number(tmdbId) > 0 ? Number(tmdbId) : null;
  let best = null;
  let bestScore = 0;
  for (const item of items) {
    if (!item) continue;
    let score = 0;
    const itemImdb = /^tt\d{7,12}$/.test(item.imdbId || '') ? item.imdbId
      : /^tt\d{7,12}$/.test(item.externalId || '') ? item.externalId : null;
    const itemTmdb = Number.isSafeInteger(Number(item.tmdbId)) && Number(item.tmdbId) > 0
      ? Number(item.tmdbId)
      : (/^\d+$/.test(String(item.externalId || '')) ? Number(item.externalId) : null);
    if (wantedImdb && itemImdb === wantedImdb) {
      score = 1000;
    } else if (wantedTmdb && itemTmdb === wantedTmdb) {
      score = 900;
    } else {
      const itemTitle = normalizeMatchTitle(item.title);
      if (!itemTitle || !exact) continue;
      const itemYear = String(item.year || '').slice(0, 4);
      const yearMatches = Boolean(wantedYear && itemYear && itemYear === wantedYear);
      const yearUnknown = !wantedYear || !itemYear;
      // Both years known and different means a remake or a different title that
      // merely shares a name; a title-only match must not override that.
      if (itemTitle === exact) score = yearMatches ? 500 : yearUnknown ? 400 : 0;
      else if (stripLeadingArticle(itemTitle) === stripped) score = yearMatches ? 450 : yearUnknown ? 350 : 0;
      else {
        const wantedBase = titleBase(title);
        const itemBase = titleBase(item.title);
        const sameBase = Boolean(wantedBase && itemBase
          && (wantedBase === itemBase || stripLeadingArticle(wantedBase) === stripLeadingArticle(itemBase)));
        if (sameBase) score = yearMatches ? 430 : yearUnknown ? 360 : 0;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return bestScore >= 350 ? best : null;
}

export async function probeHlsMaster(url, { headers = {}, timeoutMs = 5500, signal } = {}) {
  const res = await fetchText(url, { headers, timeoutMs, signal });
  if (!res.ok) return { valid: false, blocked: res.blocked };
  return parseHlsMaster(res.text);
}

export function srtToVtt(text) {
  if (typeof text !== 'string') return 'WEBVTT\n\n';
  if (/^\s*WEBVTT/i.test(text)) return text;
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const converted = normalized.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2 --> $3.$4');
  return `WEBVTT\n\n${converted}`;
}

export function decodeHtmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .trim();
}
