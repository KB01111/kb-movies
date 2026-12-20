'use strict';

// OpenSubtitles lookup, subtitle parsing and automatic timing correction.
//
// The player streams releases it did not author, so a downloaded subtitle is
// often offset from the video, or drifts because it was timed for a different
// frame rate. We align the new subtitle against any subtitle track the stream
// already ships, using the same speech-activity signal that ffsubsync uses, and
// fall back to the frame rates reported by OpenSubtitles and HLS.

const { createHash } = require('node:crypto');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { MAX_SYNC_CUES, MAX_VTT_BYTES } = require('./subtitle-limits.cjs');
const { gunzipSync } = require('node:zlib');
const { fetchSafeBytes, publicHttpsUrl } = require('./providers/http.mjs');

const API_ROOT = 'https://api.opensubtitles.com/api/v1';
const API_ORIGINS = new Set(['https://api.opensubtitles.com', 'https://vip-api.opensubtitles.com']);
const LEGACY_ROOT = 'https://rest.opensubtitles.org/search';
const DEFAULT_LANGUAGE = 'en';
const SUBTITLE_HOSTS = ['opensubtitles.org', 'opensubtitles.com'];
const SEARCH_TTL = 6 * 60 * 60_000;
const TEXT_TTL = 24 * 60 * 60_000;
const MAX_CACHE_ITEMS = 80;
const MAX_SUBTITLE_BYTES = 8 * 1024 * 1024;
const MAX_CUES = 20_000;

const LANGUAGE_NAMES = {
  en: 'English', fr: 'French', de: 'German', es: 'Spanish', it: 'Italian', pt: 'Portuguese',
  nl: 'Dutch', pl: 'Polish', ru: 'Russian', uk: 'Ukrainian', tr: 'Turkish', ar: 'Arabic',
  he: 'Hebrew', hi: 'Hindi', ja: 'Japanese', ko: 'Korean', zh: 'Chinese', sv: 'Swedish',
  no: 'Norwegian', da: 'Danish', fi: 'Finnish', cs: 'Czech', el: 'Greek', hu: 'Hungarian',
  ro: 'Romanian', id: 'Indonesian', vi: 'Vietnamese', th: 'Thai', fa: 'Persian',
  sk: 'Slovak', sl: 'Slovenian', hr: 'Croatian', sr: 'Serbian', bg: 'Bulgarian', bs: 'Bosnian',
  mk: 'Macedonian', sq: 'Albanian', af: 'Afrikaans', is: 'Icelandic', ga: 'Irish', cy: 'Welsh',
  lt: 'Lithuanian', lv: 'Latvian', et: 'Estonian', be: 'Belarusian', ka: 'Georgian', hy: 'Armenian',
  az: 'Azerbaijani', kk: 'Kazakh', ky: 'Kyrgyz', uz: 'Uzbek', mn: 'Mongolian', bn: 'Bengali',
  ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada', mr: 'Marathi', gu: 'Gujarati',
  pa: 'Punjabi', ur: 'Urdu', ne: 'Nepali', si: 'Sinhala', ms: 'Malay', tl: 'Tagalog', my: 'Burmese',
  km: 'Khmer', lo: 'Lao', sw: 'Swahili', so: 'Somali', zu: 'Zulu', am: 'Amharic', eo: 'Esperanto',
  la: 'Latin', ca: 'Catalan', gl: 'Galician', eu: 'Basque', ht: 'Haitian Creole', mt: 'Maltese',
  ps: 'Pashto', ku: 'Kurdish', fil: 'Filipino',
};

const LANGUAGE_CODES = {
  en: 'eng', fr: 'fre', de: 'ger', es: 'spa', it: 'ita', pt: 'por', nl: 'dut', pl: 'pol',
  ru: 'rus', uk: 'ukr', tr: 'tur', ar: 'ara', he: 'heb', hi: 'hin', ja: 'jpn', ko: 'kor',
  zh: 'chi', sv: 'swe', no: 'nor', da: 'dan', fi: 'fin', cs: 'cze', el: 'ell', hu: 'hun',
  ro: 'rum', id: 'ind', vi: 'vie', th: 'tha', fa: 'per', sk: 'slo', sl: 'slv', hr: 'hrv',
  sr: 'srp', bg: 'bul', bs: 'bos', mk: 'mac', sq: 'alb', af: 'afr', is: 'ice', ga: 'gle',
  cy: 'wel', lt: 'lit', lv: 'lav', et: 'est', be: 'bel', ka: 'geo', hy: 'arm', az: 'aze',
  kk: 'kaz', ky: 'kir', uz: 'uzb', mn: 'mon', bn: 'ben', ta: 'tam', te: 'tel', ml: 'mal',
  kn: 'kan', mr: 'mar', gu: 'guj', pa: 'pan', ur: 'urd', ne: 'nep', si: 'sin', ms: 'may',
  tl: 'tgl', my: 'bur', km: 'khm', lo: 'lao', sw: 'swa', so: 'som', zu: 'zul', am: 'amh',
  eo: 'epo', la: 'lat', ca: 'cat', gl: 'glg', eu: 'baq', ht: 'hat', mt: 'mlt', ps: 'pus',
  ku: 'kur', fil: 'fil',
};

const CODE_TO_LANGUAGE = Object.fromEntries(Object.entries(LANGUAGE_CODES).map(([two, three]) => [three, two]));
Object.assign(CODE_TO_LANGUAGE, {
  eng: 'en', fra: 'fr', deu: 'de', nld: 'nl', zho: 'zh', cze: 'cs', rum: 'ro', slo: 'sk',
  slv: 'sl', hrv: 'hr', srp: 'sr', bul: 'bg', bos: 'bs', mac: 'mk', alb: 'sq', ice: 'is',
  gle: 'ga', wel: 'cy', geo: 'ka', arm: 'hy', may: 'ms', bur: 'my', per: 'fa', tgl: 'tl',
  baq: 'eu',
});
const NAME_TO_LANGUAGE = Object.fromEntries(Object.entries(LANGUAGE_NAMES).map(([code, name]) => [name.toLowerCase(), code]));
Object.assign(NAME_TO_LANGUAGE, {
  español: 'es', espanol: 'es', français: 'fr', francais: 'fr', deutsch: 'de', italiano: 'it',
  português: 'pt', portugues: 'pt', nederlands: 'nl', english: 'en', 'farsi': 'fa',
});

const SYNC_SCALES = [1, 25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25, 24 / 23.976, 23.976 / 24];

function normalizeLanguage(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw) return '';
  if (NAME_TO_LANGUAGE[raw]) return NAME_TO_LANGUAGE[raw];
  if (/^[a-z]{2}$/.test(raw)) return raw;
  if (CODE_TO_LANGUAGE[raw]) return CODE_TO_LANGUAGE[raw];
  if (/^[a-z]{3}$/.test(raw)) return raw;
  return raw.slice(0, 2);
}

function languageName(code) {
  return LANGUAGE_NAMES[normalizeLanguage(code)] || normalizeLanguage(code) || 'Subtitles';
}

function truthyFlag(value) {
  return value === true || value === 1 || value === '1';
}

function imdbDigits(value) {
  const match = /^tt(\d{7,12})$/.exec(String(value || ''));
  return match ? match[1] : '';
}

function cleanImdb(value) {
  return imdbDigits(value).replace(/^0+/, '');
}

function cleanTitle(value) {
  return String(value || '').replace(/[^\w\s'-]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

function approvedSubtitleUrl(raw) {
  const safe = publicHttpsUrl(String(raw || ''));
  if (!safe) return '';
  const host = new URL(safe).hostname.toLowerCase();
  if (!SUBTITLE_HOSTS.some(domain => host === domain || host.endsWith(`.${domain}`))) return '';
  return safe;
}

function searchKey({ title, episode }) {
  const imdb = cleanImdb(title?.imdbId || title?.id);
  const tmdb = Number(title?.tmdbId) || 0;
  const name = cleanTitle(title?.title || title?.name);
  const year = String(title?.year || '').trim();
  const identity = imdb ? `imdb:${imdb}` : tmdb ? `tmdb:${tmdb}` : `title:${name}`;
  return [identity, year, episode?.season ?? '', episode?.episode ?? ''].join('|');
}

function cached(map, key, now, onExpire) {
  const entry = map.get(key);
  if (!entry) return null;
  if (entry.expires <= now) {
    map.delete(key);
    onExpire?.(entry);
    return null;
  }
  return entry.value;
}

function remember(map, key, value, now, ttl) {
  map.set(key, { value, expires: now + ttl });
  while (map.size > MAX_CACHE_ITEMS) map.delete(map.keys().next().value);
}

function apiBase(value) {
  try {
    const url = new URL(value.includes('://') ? value : `https://${value}`);
    if (!API_ORIGINS.has(url.origin) || url.username || url.password || url.search || url.hash ||
        !['/', '/api/v1', '/api/v1/'].includes(url.pathname)) return '';
    return `${url.origin}/api/v1`;
  } catch {
    return '';
  }
}

async function defaultRequest(url, {
  method = 'GET', headers = {}, body, timeoutMs = 9000, maxBytes = MAX_SUBTITLE_BYTES,
  maxRedirects, signal,
} = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null && value !== '') clean[key] = String(value);
  }
  if (body) clean['content-type'] = clean['content-type'] || 'application/json';
  const authenticated = Object.keys(clean).some(key => /^(?:api-key|authorization)$/i.test(key));
  if (authenticated && !apiBase(new URL(url).origin)) return { ok: false, status: 0 };
  const response = await fetchSafeBytes(url, {
    headers: clean,
    timeoutMs,
    maxBytes,
    checkDns: true,
    maxRedirects: maxRedirects ?? (authenticated ? 0 : 3),
    ...(signal ? { signal } : {}),
    extraInit: { method, ...(body ? { body } : {}) },
  });
  const bytes = response.bytes || null;
  return {
    ok: Boolean(response.ok),
    status: Number(response.status) || 0,
    url: response.url || '',
    contentType: response.contentType || '',
    headers: response.headers || null,
    bytes,
    text: bytes ? new TextDecoder('utf-8').decode(bytes) : '',
  };
}

function jsonBody(response) {
  if (!response?.ok || !response.text) return null;
  try {
    return JSON.parse(response.text);
  } catch {
    return null;
  }
}

function decodeSubtitleBytes(bytes) {
  if (!bytes?.byteLength) return '';
  let buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
    try { buffer = gunzipSync(buffer, { maxOutputLength: MAX_SUBTITLE_BYTES }); } catch { return ''; }
  }
  let text;
  if (buffer[0] === 0xff && buffer[1] === 0xfe) text = buffer.toString('utf16le').replace(/^\uFEFF/, '');
  else text = buffer.toString('utf8');
  if (text.includes('\uFFFD')) {
    try { text = new TextDecoder('windows-1252').decode(buffer); } catch { /* keep UTF-8 */ }
  }
  return text.replace(/^\uFEFF/, '');
}

function formatTimestamp(seconds) {
  const total = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
  const ms = total % 1000;
  const s = Math.floor(total / 1000) % 60;
  const m = Math.floor(total / 60_000) % 60;
  const h = Math.floor(total / 3_600_000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

function parseClock(value, allowShort = false) {
  const raw = String(value || '').trim();
  const full = /^(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})[,.](\d{1,3})$/.exec(raw);
  if (full) {
    const hours = Number(full[1] || 0);
    const minutes = Number(full[2]);
    const seconds = Number(full[3]);
    let millis = Number(full[4]);
    if (full[4].length === 1) millis *= 100;
    else if (full[4].length === 2) millis *= 10;
    return hours * 3600 + minutes * 60 + seconds + millis / 1000;
  }
  if (allowShort) {
    const short = /^(\d{1,3}):(\d{1,2})[,.](\d{1,3})$/.exec(raw);
    if (short) {
      let millis = Number(short[3]);
      if (short[3].length === 1) millis *= 100;
      else if (short[3].length === 2) millis *= 10;
      return Number(short[1]) * 60 + Number(short[2]) + millis / 1000;
    }
  }
  return null;
}

function cleanCueText(value) {
  return String(value || '')
    .replace(/\{\\[^}]*\}/g, '')
    .replace(/\\N|\\n/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/\r/g, '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 8000);
}

function pushCue(cues, start, end, text) {
  if (cues.length >= MAX_CUES) return;
  const from = start;
  const to = end;
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from + 0.001) return;
  const body = cleanCueText(text);
  if (!body) return;
  cues.push({ start: from, end: to, text: body });
}

function forEachBlock(text, callback) {
  // Walk one block at a time instead of splitting the whole file into an array.
  // The separator accepts blank lines that contain spaces or tabs, and multiple
  // consecutive blank lines.
  const separator = /\n(?:[ \t]*\n)+/g;
  let start = 0;
  let match;
  while ((match = separator.exec(text))) {
    if (callback(text.slice(start, match.index)) === false) return;
    start = match.index + match[0].length;
  }
  callback(text.slice(start));
}

function parseSrt(text) {
  const cues = [];
  forEachBlock(text, block => {
    if (cues.length >= MAX_CUES) return false;
    const lines = block.split('\n');
    let offset = 0;
    while (offset < lines.length && !lines[offset].trim()) offset += 1;
    if (offset >= lines.length) return;
    const timingIndex = /-->/.test(lines[offset]) ? offset
      : /-->/.test(lines[offset + 1] || '') ? offset + 1 : -1;
    if (timingIndex < 0) return;
    const match = /^\s*([\d:,.]+)\s*-->\s*([\d:,.]+)(?:\s+.*)?$/.exec(lines[timingIndex]);
    if (!match) return;
    pushCue(cues, parseClock(match[1]), parseClock(match[2]), lines.slice(timingIndex + 1).join('\n'));
    return undefined;
  });
  return cues;
}

function parseVtt(text) {
  const cues = [];
  forEachBlock(text.replace(/^WEBVTT[^\n]*(?:\n|$)/, ''), block => {
    if (cues.length >= MAX_CUES) return false;
    const trimmed = block.trim();
    if (!trimmed || /^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(trimmed)) return;
    const lines = block.split('\n');
    let offset = 0;
    while (offset < lines.length && !lines[offset].trim()) offset += 1;
    if (offset >= lines.length) return;
    const timingIndex = /-->/.test(lines[offset]) ? offset
      : /-->/.test(lines[offset + 1] || '') ? offset + 1 : -1;
    if (timingIndex < 0) return;
    const match = /^\s*([\d:.]+)\s*-->\s*([\d:.]+)(?:\s+.*)?$/.exec(lines[timingIndex]);
    if (!match) return;
    pushCue(cues, parseClock(match[1], true), parseClock(match[2], true), lines.slice(timingIndex + 1).join('\n'));
    return undefined;
  });
  return cues;
}

function parseAss(text) {
  const cues = [];
  let section = '';
  let format = null;
  for (const line of text.split('\n')) {
    const header = /^\s*\[([^\]]+)\]/.exec(line);
    if (header) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    if (section !== 'events') continue;
    if (/^\s*Format\s*:/i.test(line)) {
      const fields = line.replace(/^\s*Format\s*:\s*/i, '').split(',').map(field => field.trim().toLowerCase());
      format = fields.includes('start') && fields.includes('end') && fields.includes('text') ? fields : null;
      continue;
    }
    if (!/^\s*Dialogue\s*:/i.test(line)) continue;
    if (cues.length >= MAX_CUES) break;
    const rest = line.replace(/^\s*Dialogue\s*:\s*/i, '');
    const fields = rest.split(',');
    const startIndex = format ? format.indexOf('start') : 1;
    const endIndex = format ? format.indexOf('end') : 2;
    const textIndex = format ? format.indexOf('text') : 9;
    if (fields.length <= Math.max(startIndex, endIndex, textIndex)) continue;
    const textLast = !format || format.lastIndexOf('text') === format.length - 1;
    const textFields = textLast ? fields.slice(textIndex) : [fields[textIndex]];
    pushCue(cues, parseClock(fields[startIndex], true), parseClock(fields[endIndex], true), textFields.join(','));
  }
  return cues;
}

function parseSubtitleCues(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
  if (!text) return [];
  const cues = /^WEBVTT/i.test(text) ? parseVtt(text)
    : /\[Script Info\]|^\s*Dialogue\s*:/mi.test(text) ? parseAss(text)
      : parseSrt(text);
  return cues.sort((a, b) => a.start - b.start || a.end - b.end);
}

function sanitizeCueText(text) {
  return String(text || '')
    // Keep the small set of WebVTT formatting tags; discard the rest so subtitle
    // payloads cannot inject markup into the app renderer.
    .replace(/<(?!(?:\/?)(?:i|b|u|em|strong|c|v|ruby|rt)\b)[^>]*>/gi, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '');
}

function cuesToVtt(cues) {
  const parts = ['WEBVTT', ''];
  for (const cue of cues) {
    const text = sanitizeCueText(cue.text).replaceAll('-->', '--&gt;');
    if (!text) continue;
    parts.push(`${formatTimestamp(cue.start)} --> ${formatTimestamp(cue.end)}`);
    parts.push(text, '');
  }
  return parts.join('\n');
}

function transformCues(cues, { scale = 1, offset = 0 } = {}) {
  const safeScale = Number.isFinite(scale) && scale > 0.5 && scale < 2 ? scale : 1;
  const safeOffset = Number.isFinite(offset) && Math.abs(offset) < 3600 ? offset : 0;
  const result = [];
  for (const cue of cues) {
    const start = cue.start * safeScale + safeOffset;
    const end = cue.end * safeScale + safeOffset;
    if (end <= 0) continue;
    pushCue(result, Math.max(0, start), end, cue.text);
  }
  return result;
}

function totalDuration(cues) {
  let total = 0;
  for (const cue of cues) total += Math.max(0, cue.end - cue.start);
  return total;
}

function mergeIntervals(cues) {
  const intervals = [];
  for (const { start, end } of cues) {
    const last = intervals.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else intervals.push({ start, end });
  }
  return intervals;
}

function measureOverlap(reference, candidate, offset) {
  let left = 0;
  let right = 0;
  let overlap = 0;
  while (left < reference.length && right < candidate.length) {
    const ref = reference[left];
    const cand = candidate[right];
    const start = Math.max(ref.start, cand.start + offset);
    const end = Math.min(ref.end, cand.end + offset);
    overlap += Math.max(0, end - start);
    if (ref.end <= cand.end + offset) left += 1;
    else right += 1;
  }
  return overlap;
}

// Count each reference interval against the union of candidate speech.
function countMatches(reference, intervals, offset) {
  const totals = [0];
  for (const { start, end } of intervals) totals.push(totals.at(-1) + end - start);
  function speechBefore(time) {
    let low = 0;
    let high = intervals.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (intervals[mid].end <= time) low = mid + 1;
      else high = mid;
    }
    return totals[low] + (low < intervals.length ? Math.max(0, time - intervals[low].start) : 0);
  }
  let matched = 0;
  for (const { start, end } of reference) {
    const covered = speechBefore(end - offset) - speechBefore(start - offset);
    if (covered >= (end - start) * 0.4) matched += 1;
  }
  return matched;
}

function scoreOverlap(referenceDuration, candidateDuration, overlap) {
  const dice = (2 * overlap) / Math.max(0.001, referenceDuration + candidateDuration);
  const coverage = overlap / Math.max(0.001, referenceDuration);
  const precision = overlap / Math.max(0.001, candidateDuration);
  return { dice, coverage, precision };
}

function scaleCues(cues, scale) {
  if (scale === 1) return cues;
  return cues.map(cue => ({ start: cue.start * scale, end: cue.end * scale, text: cue.text }));
}

// Bound the timing search without dropping speech from dense tracks.
function sampleCues(cues, max = MAX_SYNC_CUES) {
  if (!Array.isArray(cues) || cues.length <= max) return cues;
  const limit = Math.max(1, Math.floor(max));
  const intervals = mergeIntervals(cues);
  if (intervals.length <= limit) return intervals;

  const gaps = intervals.slice(1).map(({ start }, index) => start - intervals[index].end);
  const ranked = [...gaps].sort((a, b) => a - b);
  const mergeCount = intervals.length - limit;
  const cutoff = ranked[mergeCount - 1];
  const ties = ranked.filter(gap => gap === cutoff).length;
  const tiesToKeep = ranked.slice(mergeCount).filter(gap => gap === cutoff).length;
  let tieProgress = 0;

  const sampled = [intervals[0]];
  for (let index = 0; index < gaps.length; index += 1) {
    const gap = gaps[index];
    let keep = gap > cutoff;
    if (gap === cutoff) {
      // Spread the retained gaps across the track when several are equally small.
      tieProgress += tiesToKeep;
      if (tieProgress >= ties) {
        keep = true;
        tieProgress -= ties;
      }
    }
    if (keep) sampled.push(intervals[index + 1]);
    else sampled.at(-1).end = intervals[index + 1].end;
  }
  return sampled;
}

function measureLocalDuration(intervals, offset, minTime, maxTime) {
  let total = 0;
  for (let i = 0; i < intervals.length; i += 1) {
    const start = intervals[i].start + offset;
    const end = intervals[i].end + offset;
    if (end <= minTime) continue;
    if (start >= maxTime) break;
    total += Math.min(end, maxTime) - Math.max(start, minTime);
  }
  return total;
}

function estimateSync(candidateCues, referenceCues, { fps = 0, candidateFps = 0 } = {}) {
  const identity = { scale: 1, offset: 0, dice: 0, coverage: 0, matched: 0, overlap: 0, confident: false, identityConfirmed: false };
  if (!Array.isArray(candidateCues) || !Array.isArray(referenceCues) || !candidateCues.length || !referenceCues.length) {
    return identity;
  }
  candidateCues = sampleCues(candidateCues);
  referenceCues = sampleCues(referenceCues);
  const reference = mergeIntervals(referenceCues);
  const candidate = mergeIntervals(candidateCues);
  const referenceDuration = totalDuration(reference);
  const baseCandidateDuration = totalDuration(candidate);
  if (referenceDuration < 5 || baseCandidateDuration < 5) return identity;

  const refMin = reference[0].start;
  const refMax = reference[reference.length - 1].end;
  const referenceSpan = Math.max(0, refMax - refMin);
  const minOverlap = referenceDuration >= 20 ? 15 : Math.max(6, referenceDuration * 0.72);
  const minCoverage = referenceDuration >= 20 ? 0.5 : 0.72;

  const identityOverlap = measureOverlap(reference, candidate, 0);
  const identityScore = scoreOverlap(referenceDuration, baseCandidateDuration, identityOverlap);
  identity.dice = identityScore.dice;
  identity.coverage = identityScore.coverage;
  identity.matched = countMatches(referenceCues, candidate, 0);
  identity.overlap = identityOverlap;

  identity.identityConfirmed = identity.coverage >= minCoverage && identity.matched >= 5 && identity.overlap >= minOverlap;

  // Always check standard frame-rate ratios alongside any metadata-derived
  // ratio because subtitle FPS metadata is frequently inaccurate. Only allow a
  // non-unit scale when the reference spans enough runtime for that ratio to
  // create at least 2 seconds of measurable drift.
  const scales = [...SYNC_SCALES];
  if (candidateFps >= 10 && candidateFps <= 120 && fps >= 10 && fps <= 120) {
    const ratio = candidateFps / fps;
    if (ratio > 0.5 && ratio < 2 && Math.abs(ratio - 1) > 0.0005) scales.push(ratio);
  }
  const uniqueScales = [...new Set(scales
    .map(value => Math.round(value * 1e6) / 1e6)
    .filter(value => value > 0.5 && value < 2 && (value === 1 || Math.abs(value - 1) * referenceSpan >= 2.0)))];

  let unitBest = {
    ...identity,
    scale: 1,
    offset: 0,
    localDice: (2 * identityOverlap) / Math.max(0.001, referenceDuration + measureLocalDuration(candidate, 0, refMin - 5, refMax + 5)),
  };
  let best = null;

  for (const scale of uniqueScales) {
    const scaled = scaleCues(candidate, scale);
    const scaledDuration = baseCandidateDuration * scale;
    // A wrong frame rate drifts by minutes across a feature, so the wide pass
    // deliberately searches far enough to catch it. A plain offset needs less
    // range and benefits from a finer 0.5s coarse step for short dialogue cues.
    const limit = scale === 1 ? 180 : 900;
    const step = scale === 1 ? 0.5 : 1;
    const coarseOffsets = [];
    const coarseCov = [];
    let maxCov = -1;
    for (let offset = -limit; offset <= limit + 0.001; offset += step) {
      const measured = measureOverlap(reference, scaled, offset);
      const coverage = measured / Math.max(0.001, referenceDuration);
      coarseOffsets.push(offset);
      coarseCov.push(coverage);
      if (coverage > maxCov) maxCov = coverage;
    }
    if (!coarseOffsets.length) continue;

    // Refine up to 3 distinct coarse local peaks (>= 3s apart) instead of only
    // the single highest coarse sample so narrow peaks are never missed.
    const peakCandidates = [];
    for (let i = 0; i < coarseOffsets.length; i += 1) {
      const cov = coarseCov[i];
      if (cov < maxCov * 0.85) continue;
      if ((i > 0 && coarseCov[i - 1] > cov) || (i + 1 < coarseOffsets.length && coarseCov[i + 1] > cov)) continue;
      peakCandidates.push({ offset: coarseOffsets[i], cov });
    }
    peakCandidates.sort((a, b) => b.cov - a.cov || Math.abs(a.offset) - Math.abs(b.offset));
    const topPeaks = [];
    for (const peak of peakCandidates) {
      if (topPeaks.every(existing => Math.abs(existing.offset - peak.offset) >= 3)) {
        topPeaks.push(peak);
        if (topPeaks.length >= 3) break;
      }
    }
    if (!topPeaks.length) {
      let fallbackIdx = 0;
      for (let i = 1; i < coarseCov.length; i += 1) {
        if (coarseCov[i] > coarseCov[fallbackIdx]) fallbackIdx = i;
      }
      topPeaks.push({ offset: coarseOffsets[fallbackIdx], cov: coarseCov[fallbackIdx] });
    }

    const fine = 0.05;
    let bestScale = null;
    for (const peak of topPeaks) {
      const span = Math.max(1, step);
      for (let offset = peak.offset - span; offset <= peak.offset + span + 0.001; offset += fine) {
        const roundedOffset = Math.round(offset * 1000) / 1000;
        const measured = measureOverlap(reference, scaled, roundedOffset);
        const score = scoreOverlap(referenceDuration, scaledDuration, measured);
        if (!bestScale || score.coverage > bestScale.coverage + 1e-6 ||
            (Math.abs(score.coverage - bestScale.coverage) <= 1e-6 && score.dice > bestScale.dice + 1e-6) ||
            (Math.abs(score.coverage - bestScale.coverage) <= 1e-6 && Math.abs(score.dice - bestScale.dice) <= 1e-6 &&
              Math.abs(roundedOffset) < Math.abs(bestScale.offset))) {
          bestScale = {
            scale, offset: roundedOffset, dice: score.dice, coverage: score.coverage,
            overlap: measured,
          };
        }
      }
    }
    if (!bestScale) continue;

    const localDuration = measureLocalDuration(scaled, bestScale.offset, refMin - 5, refMax + 5);
    bestScale.localDice = (2 * bestScale.overlap) / Math.max(0.001, referenceDuration + localDuration);

    if (scale === 1) unitBest = bestScale;

    // Rank only alignments that pass the confidence gates. Keep the unit
    // result as the frame-rate comparison baseline even if it cannot be used.
    const changed = Math.abs(scale - 1) > 0.0005 || Math.abs(bestScale.offset) >= 0.15;
    if (!changed || bestScale.coverage < minCoverage || bestScale.overlap < minOverlap ||
        bestScale.coverage - identity.coverage < 0.01) continue;
    bestScale.matched = countMatches(referenceCues, scaled, bestScale.offset);
    if (bestScale.matched < 5) continue;

    if (scale === 1) {
      best = bestScale;
    } else {
      // Non-unit frame-rate scaling must clearly beat scale=1 on local F1/Dice
      // (not just raw coverage, which stretching inflates for free).
      const clearlyBeatsUnit = bestScale.localDice > unitBest.localDice + 0.03 ||
        (bestScale.coverage > unitBest.coverage + 0.03 && bestScale.localDice >= unitBest.localDice - 0.01);
      if (clearlyBeatsUnit && (!best || best.scale === 1 || bestScale.localDice > best.localDice + 1e-6 ||
          (Math.abs(bestScale.localDice - best.localDice) <= 1e-6 && bestScale.coverage > best.coverage + 1e-6))) {
        best = bestScale;
      }
    }
  }

  return best ? { ...best, confident: true, identityConfirmed: false } : identity;
}

function autoScaleForFps(candidateFps, videoFps) {
  const candidate = Number(candidateFps);
  const video = Number(videoFps);
  if (!(candidate >= 10 && candidate <= 120 && video >= 10 && video <= 120)) return 0;
  const scale = candidate / video;
  if (Math.abs(scale - 1) < 0.001 || scale < 0.9 || scale > 1.1) return 0;
  return Math.round(scale * 1e6) / 1e6;
}

// Frame-rate metadata alone is not enough: a subtitle can carry the fps of a
// release other than the one the file was timed for. When the video duration is
// known, only scale when that moves the final cue closer to the end.
function fpsScaleForCues(candidateFps, videoFps, cues, duration) {
  const scale = autoScaleForFps(candidateFps, videoFps);
  if (!scale) return 0;
  const seconds = Number(duration);
  const lastEnd = Array.isArray(cues) && cues.length ? Number(cues[cues.length - 1].end) : 0;
  if (!(seconds > 0) || !(lastEnd > 0)) return scale;
  const gap = lastEnd - seconds;
  if (Math.abs(gap) <= Math.max(30, seconds * 0.005)) return 0;
  const scaledGap = lastEnd * scale - seconds;
  return Math.abs(scaledGap) + Math.max(5, seconds * 0.002) < Math.abs(gap) ? scale : 0;
}

function hearingImpaired(candidate) {
  if (candidate?.hearingImpaired) return true;
  return /(?:^|[\s._-])(?:hi|sdh)(?:[\s._-]|$)/i.test(`${candidate?.name || ''} ${candidate?.release || ''}`);
}

function scoreCandidate(candidate, { language, episode, year, fps }) {
  let score = 0;
  const lang = normalizeLanguage(candidate.language);
  if (lang === language) score += 120;
  else if (lang.startsWith(language)) score += 80;
  else score -= 200;
  if (!hearingImpaired(candidate)) score += 30;
  else score -= 5;
  if (!candidate.machineTranslated) score += 25;
  else score -= 40;
  if (/^(?:srt|vtt)$/i.test(candidate.format || '')) score += 12;
  score += Math.min(30, Math.log10((Number(candidate.downloads) || 0) + 1) * 7);
  score += Math.min(10, Number(candidate.rating) || 0);
  if (episode?.season != null && candidate.season != null && Number(candidate.season) !== Number(episode.season)) score -= 80;
  if (episode?.episode != null && candidate.episode != null && Number(candidate.episode) !== Number(episode.episode)) score -= 80;
  if (!episode && year && candidate.year && Math.abs(Number(candidate.year) - Number(year)) > 1) score -= 50;
  if (fps && candidate.fps && Math.abs(Number(candidate.fps) - Number(fps)) < 0.02) score += 12;
  if (!candidate.id && !candidate.downloadLink) score -= 500;
  return score;
}

function chooseCandidate(candidates, context) {
  const language = normalizeLanguage(context.language);
  return candidates
    .filter(candidate => (candidate.id || candidate.downloadLink) && normalizeLanguage(candidate.language) === language)
    .map(candidate => ({ candidate, score: scoreCandidate(candidate, { ...context, language }) }))
    .filter(entry => entry.score > -100)
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .map(entry => entry.candidate);
}

function modernCandidate(item) {
  const attributes = item?.attributes || {};
  const files = Array.isArray(attributes.files) ? attributes.files : [];
  const file = files.find(entry => Number(entry?.file_id) > 0) || files[0] || {};
  const release = String(attributes.release || file.file_name || '');
  const format = String(file.file_format || attributes.format || /\.(srt|vtt|ass|ssa)$/i.exec(file.file_name || '')?.[1] || 'srt').toLowerCase();
  const feature = attributes.feature_details || {};
  return {
    provider: 'modern',
    id: String(file.file_id || ''),
    name: String(file.file_name || release),
    release,
    language: normalizeLanguage(attributes.language),
    languageName: languageName(attributes.language),
    downloads: Number(attributes.download_count) || 0,
    rating: Number(attributes.ratings) || 0,
    fps: Number(attributes.fps) || 0,
    format,
    hearingImpaired: truthyFlag(attributes.hearing_impaired),
    machineTranslated: truthyFlag(attributes.machine_translated) || truthyFlag(attributes.ai_translated),
    season: feature.season_number ?? null,
    episode: feature.episode_number ?? null,
    year: feature.year ?? null,
    downloadLink: '',
  };
}

function legacyCandidate(item) {
  const release = String(item?.MovieReleaseName || item?.SubFileName || '');
  return {
    provider: 'legacy',
    id: String(item?.IDSubtitleFile || ''),
    name: String(item?.SubFileName || release),
    release,
    language: normalizeLanguage(item?.SubLanguageID || item?.ISO639),
    languageName: String(item?.LanguageName || languageName(item?.SubLanguageID || item?.ISO639)),
    downloads: Number(item?.SubDownloadsCnt) || 0,
    rating: Number(item?.SubRating) || 0,
    fps: Number(item?.MovieFPS) || 0,
    format: String(item?.SubFormat || '').toLowerCase(),
    hearingImpaired: String(item?.SubHearingImpaired ?? '') === '1',
    machineTranslated: String(item?.SubAutoTranslation ?? '') === '1',
    season: Number(item?.SeriesSeason) || null,
    episode: Number(item?.SeriesEpisode) || null,
    year: Number(item?.MovieYear) || null,
    downloadLink: String(item?.SubDownloadLink || ''),
    lastTimestamp: item?.SubLastTS || '',
  };
}

function modernSearchUrl({ title, episode, language, page = 1 }) {
  const params = new URLSearchParams();
  params.set('languages', language);
  params.set('order_by', 'download_count');
  params.set('order_direction', 'desc');
  params.set('page', String(page));
  const imdb = cleanImdb(title?.imdbId || title?.id);
  if (episode?.season != null && episode?.episode != null) {
    params.set('season_number', String(episode.season));
    params.set('episode_number', String(episode.episode));
    if (imdb) params.set('parent_imdb_id', imdb);
    else if (Number(title?.tmdbId) > 0) params.set('parent_tmdb_id', String(title.tmdbId));
    else if (title?.title) params.set('query', String(title.title));
  } else {
    if (imdb) params.set('imdb_id', imdb);
    else if (Number(title?.tmdbId) > 0) params.set('tmdb_id', String(title.tmdbId));
    else if (title?.title) params.set('query', String(title.title));
    if (title?.year) params.set('year', String(title.year).slice(0, 4));
  }
  params.sort();
  return `${API_ROOT}/subtitles?${params.toString()}`;
}

function legacySearchUrl({ title, episode, language }) {
  const imdb = cleanImdb(title?.imdbId || title?.id);
  let path = '';
  if (imdb) {
    path = `/imdbid-${imdb.padStart(7, '0')}`;
    if (episode?.season != null && episode?.episode != null) {
      path += `/season-${episode.season}/episode-${episode.episode}`;
    }
  } else {
    const query = cleanTitle(title?.title || title?.name);
    if (!query) return '';
    path = `/query-${encodeURIComponent(query)}`;
    if (episode?.season != null && episode?.episode != null) {
      path += `/season-${episode.season}/episode-${episode.episode}`;
    }
  }
  const code = LANGUAGE_CODES[language] || language;
  return `${LEGACY_ROOT}${path}/sublanguageid-${code}`;
}

function alignInWorker(cues, references, options, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }
    const worker = new Worker(join(__dirname, 'subtitle-sync-worker.cjs'), {
      workerData: { cues: cues.map(({ start, end }) => ({ start, end })), references, options },
    });
    let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      worker.terminate().catch(() => {});
      settle(value);
    };
    const onAbort = () => finish(resolve, null);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', value => finish(resolve, value));
    worker.once('error', error => finish(reject, error));
    worker.once('exit', code => {
      if (!settled) finish(reject, new Error(`Subtitle sync worker exited without a result (${code})`));
    });
  });
}

function createSubtitleService({
  apiKey = process.env.OPENSUBTITLES_API_KEY || '',
  username = process.env.OPENSUBTITLES_USERNAME || '',
  password = process.env.OPENSUBTITLES_PASSWORD || '',
  userAgent = 'KB Movies',
  request = defaultRequest,
  now = Date.now,
} = {}) {
  const searches = new Map();
  const texts = new Map();
  const inflight = new Map();
  let textBytes = 0;
  let token = null;
  let tokenExpires = 0;
  let modernDisabled = false;
  let quotaUntil = 0;

  function rememberText(key, text, stamp) {
    const size = Buffer.byteLength(text, 'utf8');
    const previous = texts.get(key);
    if (previous) textBytes -= previous.size || 0;
    texts.set(key, { value: text, expires: stamp + TEXT_TTL, size });
    textBytes += size;
    while (texts.size > 16 || textBytes > 32 * 1024 * 1024) {
      const [oldKey, old] = texts.entries().next().value || [];
      if (oldKey === undefined) break;
      texts.delete(oldKey);
      textBytes -= old.size || 0;
    }
  }

  const headers = () => ({
    'user-agent': userAgent,
    'x-user-agent': userAgent,
    accept: 'application/json',
  });

  async function login(signal) {
    if (!apiKey || !username || !password) return '';
    if (signal?.aborted) return '';
    const stamp = now();
    if (token && tokenExpires > stamp + 60_000) return token;
    const response = await request(`${API_ROOT}/login`, {
      method: 'POST',
      headers: { ...headers(), 'api-key': apiKey },
      body: JSON.stringify({ username, password }),
      timeoutMs: 8000,
      maxBytes: 256 * 1024,
      ...(signal ? { signal } : {}),
    });
    const body = jsonBody(response);
    if (!body?.token) return '';
    const base = body.base_url == null || body.base_url === '' ? API_ROOT : apiBase(body.base_url);
    if (!base) return '';
    token = { value: String(body.token), base };
    tokenExpires = stamp + 23 * 60 * 60_000;
    return token;
  }

  async function modernSearch(target, language, signal, page = 1) {
    if (!apiKey || modernDisabled) return null;
    const response = await request(modernSearchUrl({ ...target, language, page }), {
      headers: { ...headers(), 'api-key': apiKey },
      timeoutMs: 9000,
      maxBytes: 3 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    const body = jsonBody(response);
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) modernDisabled = true;
      return null;
    }
    if (!body || !Array.isArray(body.data)) return null;
    const currentPage = Number(body.page) || page;
    const totalPages = Number(body.total_pages) || 0;
    const nextPage = currentPage < totalPages && currentPage < 3 ? currentPage + 1 : null;
    return {
      provider: 'modern',
      candidates: body.data.map(modernCandidate).filter(candidate => candidate.id),
      nextPage,
    };
  }

  async function legacySearch(target, language, signal) {
    const url = legacySearchUrl({ ...target, language });
    if (!url) return null;
    const response = await request(url, {
      headers: headers(),
      timeoutMs: 9000,
      maxBytes: 4 * 1024 * 1024,
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) return null;
    let body;
    try { body = JSON.parse(response.text); } catch { return null; }
    if (!Array.isArray(body)) return null;
    return { provider: 'legacy', candidates: body.map(legacyCandidate).filter(candidate => candidate.id || candidate.downloadLink) };
  }

  async function downloadSubtitleFile(raw, signal) {
    let link = approvedSubtitleUrl(raw);
    if (!link) return '';
    for (let hop = 0; hop < 4; hop += 1) {
      const response = await request(link, {
        headers: headers(),
        timeoutMs: 15_000,
        maxBytes: MAX_SUBTITLE_BYTES,
        maxRedirects: 0,
        ...(signal ? { signal } : {}),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers?.get?.('location');
        const next = location ? approvedSubtitleUrl(new URL(location, link).href) : '';
        if (!next) return '';
        link = next;
        continue;
      }
      if (!response.ok || !response.bytes) return '';
      return decodeSubtitleBytes(response.bytes);
    }
    return '';
  }

  async function downloadModern(candidate, signal) {
    const stamp = now();
    if (stamp < quotaUntil) return '';
    const id = Number(candidate.id);
    if (!Number.isInteger(id) || id <= 0) return '';
    const session = await login(signal).catch(() => '');
    if (!session) return '';
    const response = await request(`${session.base}/download`, {
      method: 'POST',
      headers: {
        ...headers(),
        'api-key': apiKey,
        authorization: `Bearer ${session.value}`,
      },
      body: JSON.stringify({ file_id: id }),
      timeoutMs: 10_000,
      maxBytes: 512 * 1024,
      ...(signal ? { signal } : {}),
    });
    const body = jsonBody(response);
    if (!response.ok || !body?.link) {
      if (response.status === 401 || response.status === 403 || response.status === 429) {
        quotaUntil = Math.max(quotaUntil, stamp + 6 * 60 * 60_000);
      }
      if (body?.remaining !== undefined && Number(body.remaining) <= 0) {
        const reset = Date.parse(body.reset_time_utc || '');
        quotaUntil = Number.isFinite(reset) ? reset : stamp + 6 * 60 * 60_000;
      }
      return '';
    }
    return downloadSubtitleFile(String(body.link), signal);
  }

  async function downloadLegacy(candidate, signal) {
    let link = String(candidate.downloadLink || '');
    if (/^http:\/\//i.test(link)) link = link.replace(/^http:/i, 'https:');
    return downloadSubtitleFile(link, signal);
  }

  async function download(provider, candidate, signal) {
    if (signal?.aborted) return '';
    const key = `${provider}:${candidate.id || candidate.downloadLink}`;
    const stamp = now();
    const cachedText = cached(texts, key, stamp, entry => { textBytes -= entry.size || 0; });
    if (cachedText) return cachedText;
    const text = provider === 'modern'
      ? await downloadModern(candidate, signal)
      : await downloadLegacy(candidate, signal);
    if (text) rememberText(key, text, stamp);
    return text;
  }

  async function align(cues, candidate, context) {
    if (context.signal?.aborted) return { scale: 1, offset: 0, dice: 0, confident: false, source: 'none' };
    if (context.references.length) {
      const estimate = await alignInWorker(cues, context.references, {
        fps: context.fps, candidateFps: candidate.fps,
      }, context.signal).catch(() => null);
      if (estimate) return { ...estimate, source: 'reference' };
    }
    if (context.signal?.aborted) return { scale: 1, offset: 0, dice: 0, confident: false, source: 'none' };
    const scale = fpsScaleForCues(candidate.fps, context.fps, cues, context.duration);
    if (scale) return { scale, offset: 0, dice: 0, confident: true, source: 'fps' };
    return { scale: 1, offset: 0, dice: 0, confident: false, source: 'none' };
  }

  async function tryCandidates(provider, candidates, ranking, context, language) {
    async function evaluate(candidate) {
      if (context.signal?.aborted) return null;
      const raw = await download(provider, candidate, context.signal).catch(() => '');
      if (!raw) return null;
      if (context.signal?.aborted) return null;
      const cues = parseSubtitleCues(raw);
      if (!cues.length) return null;
      const sync = await align(cues, candidate, context);
      if (context.signal?.aborted) return null;
      const timed = transformCues(cues, sync);
      if (!timed.length) return null;
      const text = cuesToVtt(timed);
      if (Buffer.byteLength(text) > MAX_VTT_BYTES) return null;
      const label = `${languageName(language)}${candidate.hearingImpaired ? ' (SDH)' : ''} · OpenSubtitles`;
      return {
        text,
        label,
        language,
        release: candidate.release || candidate.name || '',
        offset: sync.offset,
        scale: sync.scale,
        score: sync.dice,
        synced: Boolean(sync.confident),
        identityConfirmed: Boolean(sync.identityConfirmed),
        syncSource: sync.source,
      };
    }

    const ordered = chooseCandidate(candidates, ranking);
    if (!context.references.length) {
      // Without a reference track there is nothing to compare candidates
      // against, so keep the fast path: the first usable result wins.
      for (const candidate of ordered) {
        if (context.signal?.aborted) return null;
        const result = await evaluate(candidate);
        if (result) return result;
      }
      return null;
    }

    // With a reference track, a later candidate may sync much better than an
    // earlier one, so evaluate up to three and keep the best alignment.
    let best = null;
    for (const candidate of ordered.slice(0, 3)) {
      if (context.signal?.aborted) return null;
      const result = await evaluate(candidate);
      if (context.signal?.aborted) return null;
      if (!result) continue;
      const verified = result.synced || result.identityConfirmed;
      const bestVerified = best?.synced || best?.identityConfirmed;
      const better = !best
        || (verified && !bestVerified)
        || (verified === bestVerified && (result.score || 0) > (best.score || 0));
      // Ties keep the earlier candidate, preserving metadata rank as tiebreak.
      if (better) best = result;
    }
    return best;
  }

  async function resolve(target, language, context, key) {
    if (context.signal?.aborted) return null;
    let searchFailed = false;
    const ranking = { language, episode: target.episode, year: target.title?.year, fps: context.fps };
    for (const provider of ['modern', 'legacy']) {
      if (provider === 'modern' && !apiKey) continue;
      if (context.signal?.aborted) return null;
      const cacheKey = `${provider}:${key}`;
      const stamp = now();
      let found = cached(searches, cacheKey, stamp);
      if (!found) {
        found = await (provider === 'modern'
          ? modernSearch(target, language, context.signal)
          : legacySearch(target, language, context.signal))
          .catch(() => null);
        if (found) remember(searches, cacheKey, found, stamp, SEARCH_TTL);
        else searchFailed = true;
      }
      let page = 1;
      while (true) {
        const result = await tryCandidates(provider, found?.candidates || [], ranking, context, language);
        if (result) return result;
        if (context.signal?.aborted) return null;
        if (provider !== 'modern' || !found?.nextPage || found.nextPage <= page) break;
        page = found.nextPage;
        found = await modernSearch(target, language, context.signal, page).catch(() => null);
        if (!found) {
          searchFailed = true;
          break;
        }
      }
    }
    return searchFailed ? { failed: true } : null;
  }

  async function find({
    title, episode = null, language = DEFAULT_LANGUAGE, fps = 0, duration = 0, references = [], signal,
  } = {}) {
    if (signal?.aborted) return null;
    const lang = normalizeLanguage(language) || DEFAULT_LANGUAGE;
    const target = { title: title || {}, episode };
    const key = `${searchKey(target)}|${lang}`;
    const context = {
      fps: Number(fps) >= 10 && Number(fps) <= 120 ? Number(fps) : 0,
      duration: Number(duration) > 0 ? Number(duration) : 0,
      references: (Array.isArray(references) ? references : []).slice(0, 4).filter(text => typeof text === 'string' && Buffer.byteLength(text) <= MAX_VTT_BYTES),
      signal,
    };
    // Alignment depends on the stream's reference track, so only requests with
    // the same title, language, frame rate, duration and reference text share a result.
    const digest = createHash('sha256');
    for (const text of context.references) digest.update(`${Buffer.byteLength(text)}:`).update(text);
    const activeKey = JSON.stringify([key, context.fps, context.duration, digest.digest('hex')]);
    if (!signal) {
      const active = inflight.get(activeKey);
      if (active) return active;
    }
    let task;
    task = resolve(target, lang, context, key).catch(() => null).finally(() => {
      if (inflight.get(activeKey) === task) inflight.delete(activeKey);
    });
    if (!signal) inflight.set(activeKey, task);
    return task;
  }

  return { find, estimateSync, parseSubtitleCues, sampleCues, cuesToVtt, transformCues };
}

module.exports = {
  createSubtitleService,
  parseSubtitleCues,
  cuesToVtt,
  transformCues,
  estimateSync,
  sampleCues,
  autoScaleForFps,
  fpsScaleForCues,
  normalizeLanguage,
  languageName,
  formatTimestamp,
  decodeSubtitleBytes,
  modernCandidate,
  legacyCandidate,
  scoreCandidate,
  chooseCandidate,
  modernSearchUrl,
  legacySearchUrl,
  cleanImdb,
  searchKey,
  approvedSubtitleUrl,
};
