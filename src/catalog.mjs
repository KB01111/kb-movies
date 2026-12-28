import { DatabaseSync } from 'node:sqlite';
import { FmhyDirectory } from './fmhy-directory.mjs';
import { imdbId, titleId, parseProviderTitleId, normalizeEpisodes, playbackKey, nextEpisode, nextReleaseAt, released, releaseRefreshDue, watched } from './episodes.mjs';
import { getProviders, getProvider, browseProvider, searchProviders, getProviderDetails } from './providers/registry.mjs';
import { pickProviderMatch } from './providers/http.mjs';
import { canonicalGenres, GENRES } from './genres.mjs';
import { isIndianOrigin } from './region.mjs';

const CINEMETA = 'https://v3-cinemeta.strem.io';
const QUALITY_RANK = { '4K': 4, '2160p': 4, '1440p': 3, '1080p': 2, '720p': 1 };
// Bumped whenever the derived index below is rebuilt, so a stored library is
// reindexed once after an upgrade instead of on every launch.
const INDEX_VERSION = '2';
const LIBRARY_PAGE = 60;
const MOVIE_META_RETRY_MS = 60_000;
// A slow or dead adapter must not hold up a page. Provider rows that miss this
// window are reported as pending, and the request they belong to keeps running
// so the next page, keystroke or Load more reads them from the cache.
const FANOUT_DEADLINE_MS = 3000;
const FANOUT_PENDING = Symbol('fanout-pending');
const EMPTY_FANOUT = { items: [], hasMore: false, stale: false, offsetDelta: 0 };

// Resolves every task, substituting FANOUT_PENDING for one that has not
// settled after `ms`. The task itself is not cancelled.
export function settleWithin(tasks, ms) {
  return Promise.all(tasks.map(task => Promise.race([
    task,
    new Promise(resolve => {
      const timer = setTimeout(() => resolve(FANOUT_PENDING), ms);
      timer.unref?.();
    }),
  ])));
}

function httpsUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return '';
  try {
    const url = new URL(value);
    return url.username || url.password ? '' : url.href;
  } catch {
    return '';
  }
}

function normTitle(value) {
  return String(value ?? '').toLowerCase().replace(/&/g, ' and ').normalize('NFC')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

// Catalogue providers often omit the subtitle that the official title carries
// ("The Continental" vs "The Continental: From the World of John Wick").
// Matching on the base title keeps one canonical record for both spellings,
// while the year (and type) still gate the match so remakes stay separate.
function titleBase(value) {
  const raw = String(value ?? '').trim();
  const cut = raw.search(/\s*[:\u2013\u2014]\s*|\s+-\s+/);
  return normTitle(cut > 0 ? raw.slice(0, cut) : raw);
}

function stripLeadingArticle(title) {
  return String(title || '').replace(/^(?:the|a|an)\s+/, '');
}

function variantBase(value) {
  return stripLeadingArticle(titleBase(value));
}

function variantSearchBases(value) {
  const base = variantBase(value);
  if (!base) return [];
  return [...new Set([base, `the ${base}`, `a ${base}`, `an ${base}`])].slice(0, 4);
}

function sameTitleVariant(a, b) {
  const left = normTitle(a);
  const right = normTitle(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const leftBase = titleBase(a);
  const rightBase = titleBase(b);
  if (!leftBase || !rightBase) return false;
  // Two different full subtitles ("A: One" and "A: Two") are distinct works;
  // only a shortened title without a subtitle matches its longer counterpart.
  const leftHasSubtitle = leftBase !== left;
  const rightHasSubtitle = rightBase !== right;
  if (leftHasSubtitle && rightHasSubtitle) return false;
  return leftBase === rightBase || stripLeadingArticle(leftBase) === stripLeadingArticle(rightBase);
}

function fullerTitle(existing, incoming) {
  const prev = String(existing ?? '').trim();
  const next = String(incoming ?? '').trim();
  if (!prev) return next;
  if (!next) return prev;
  if (sameTitleVariant(prev, next)) {
    const prevNorm = normTitle(prev);
    const nextNorm = normTitle(next);
    const prevSubtitle = titleBase(prev) !== prevNorm;
    const nextSubtitle = titleBase(next) !== nextNorm;
    if (nextSubtitle && !prevSubtitle) return next;
    if (prevSubtitle && !nextSubtitle) return prev;
    if (next.length > prev.length) return next;
    if (prev.length > next.length) return prev;
    return next;
  }
  return next;
}

function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, match => `\\${match}`);
}

function searchTokens(query) {
  return [...new Set(normTitle(query).split(' ').filter(Boolean))].slice(0, 6);
}

function countryName(value) {
  if (Array.isArray(value)) return value.filter(part => typeof part === 'string' && part.trim()).join(', ');
  return typeof value === 'string' ? value.trim() : '';
}

// A title whose origin was detected from a language rather than a country keeps its
// real country, so the decision is stored as a flag and honoured by every read.
function hiddenOrigin(media) {
  return Boolean(media?.excluded) || isIndianOrigin(media);
}

export function rankSearchResults(items, query) {
  const needle = normTitle(query);
  if (!needle || !Array.isArray(items) || items.length < 2) return items;
  const words = needle.split(' ').filter(Boolean);
  const baseNeedle = titleBase(query);
  const score = item => {
    const title = normTitle(item.title);
    let pts = 0;
    if (title === needle) pts += 120;
    else if (baseNeedle && baseNeedle !== needle && title === baseNeedle) pts += 110;
    else if (title.startsWith(`${needle} `) || title.startsWith(needle)) pts += 70;
    else if (title.includes(` ${needle} `) || title.endsWith(` ${needle}`)) pts += 45;
    else if (title.includes(needle)) pts += 25;
    else if (words.length > 1 && words.every(w => title.includes(w))) pts += 18;
    if (item.maxQuality === '4K' || item.maxQuality === '2160p') pts += 6;
    if (item.rating) pts += Math.min(item.rating, 10) * 0.6;
    if (imdbId(item.id)) pts += 2;
    return pts;
  };
  return items
    .map((item, idx) => ({ item, idx, pts: score(item) }))
    .sort((a, b) => b.pts - a.pts || a.idx - b.idx)
    .map(entry => entry.item);
}

function pickHigherQuality(a = '', b = '') {
  return (QUALITY_RANK[b] || 0) > (QUALITY_RANK[a] || 0) ? b : a;
}

function validTmdbId(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function conflictingImdb(a, b) {
  const idA = imdbId(a?.id) ? a.id : (imdbId(a?.imdbId) ? a.imdbId : null);
  const idB = imdbId(b?.id) ? b.id : (imdbId(b?.imdbId) ? b.imdbId : null);
  return Boolean(idA && idB && idA !== idB);
}

function tmdbTransferAllowed(canonical, incoming, sameId = false) {
  if (imdbId(canonical?.id)) {
    return sameId
      ? (!incoming?.imdbId || incoming.imdbId === canonical.id)
      : incoming?.imdbId === canonical.id;
  }
  return !conflictingImdb(canonical, incoming);
}

function mergeCatalogItem(base, incoming, { allowTmdb = true } = {}) {
  const merged = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'id' || key === 'providers' || key === 'maxQuality' || key === 'excluded') continue;
    if (key === 'tmdbId' && !allowTmdb) continue;
    if (key === 'title') {
      merged.title = fullerTitle(merged.title, value);
      continue;
    }
    const existing = merged[key];
    const empty = existing == null || existing === '' || (Array.isArray(existing) && !existing.length);
    const hasValue = value != null && value !== '' && (!Array.isArray(value) || value.length > 0);
    if (empty && hasValue) merged[key] = value;
  }
  merged.providers = mergeProviders(base.providers, incoming.providers);
  merged.maxQuality = pickHigherQuality(base.maxQuality, incoming.maxQuality);
  return merged;
}

function mergeProviders(existing = [], incoming = []) {
  const map = new Map();
  for (const entry of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!entry?.id) continue;
    const prev = map.get(entry.id);
    map.set(entry.id, prev ? { ...prev, ...entry, externalId: entry.externalId || prev.externalId, pageUrl: entry.pageUrl || prev.pageUrl } : entry);
  }
  return [...map.values()];
}

function toTitle(item, type) {
  if (!item || item.type !== type) return null;
  const id = item.imdb_id ?? item.id;
  if (!imdbId(id) || !item.name) return null;
  const tmdbId = Number(item.moviedb_id);
  return {
    id, type, title: item.name, year: String(item.year ?? item.releaseInfo ?? '').slice(0, 4),
    tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
    poster: httpsUrl(item.poster), backdrop: httpsUrl(item.background), logo: httpsUrl(item.logo),
    description: item.description ?? '', runtime: item.runtime ?? '',
    genres: Array.isArray(item.genres) ? item.genres.slice(0, 6) : Array.isArray(item.genre) ? item.genre.slice(0, 6) : [],
    rating: Number(item.imdbRating) || null,
    country: countryName(item.country),
    // Discovery reports popularity and adapters rarely do. Omitting it when absent
    // keeps the ranking already recorded for the title instead of resetting it to 0.
    ...(Number(item.popularity) > 0 ? { popularity: Number(item.popularity) } : {}),
    providers: [],
    maxQuality: '',
  };
}

async function fetchResource(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(9000) });
  if (!response.ok) throw new Error(`Upstream returned ${response.status}`);
  return response.json();
}

export class Catalog {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS movie (id TEXT PRIMARY KEY, title TEXT NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS movie_title_lower ON movie (lower(title));
      CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, refreshed INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS saved (id TEXT PRIMARY KEY, changed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS library_alias (id TEXT PRIMARY KEY, canonical_id TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS library_alias_canonical ON library_alias (canonical_id);
      CREATE TABLE IF NOT EXISTS position (id TEXT PRIMARY KEY, seconds REAL NOT NULL, duration REAL NOT NULL, changed INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS position_changed ON position (changed DESC);
      CREATE TABLE IF NOT EXISTS user_saved (user_id TEXT NOT NULL, id TEXT NOT NULL, changed INTEGER NOT NULL, PRIMARY KEY (user_id, id));
      CREATE TABLE IF NOT EXISTS user_position (user_id TEXT NOT NULL, id TEXT NOT NULL, seconds REAL NOT NULL, duration REAL NOT NULL, changed INTEGER NOT NULL, PRIMARY KEY (user_id, id));
      CREATE INDEX IF NOT EXISTS user_position_changed ON user_position (user_id, changed DESC);
      CREATE TABLE IF NOT EXISTS source_probe (domain TEXT PRIMARY KEY, checked INTEGER NOT NULL, family TEXT, retry INTEGER);
      CREATE TABLE IF NOT EXISTS setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS provider_item (
        provider TEXT NOT NULL,
        type TEXT NOT NULL,
        external_id TEXT NOT NULL,
        canonical_id TEXT NOT NULL,
        title TEXT NOT NULL,
        norm_title TEXT NOT NULL,
        year TEXT NOT NULL,
        page_url TEXT NOT NULL,
        data TEXT NOT NULL,
        updated INTEGER NOT NULL,
        PRIMARY KEY (provider, type, external_id)
      );
      CREATE INDEX IF NOT EXISTS provider_item_canonical ON provider_item (canonical_id);
      CREATE INDEX IF NOT EXISTS provider_item_norm ON provider_item (norm_title, type, year);
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS movie_index (
        id TEXT PRIMARY KEY,
        norm_title TEXT NOT NULL,
        year TEXT NOT NULL,
        type TEXT NOT NULL,
        popularity REAL NOT NULL DEFAULT 0,
        rating REAL NOT NULL DEFAULT 0,
        updated INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS movie_index_norm ON movie_index (norm_title);
      CREATE INDEX IF NOT EXISTS movie_index_type ON movie_index (type, popularity DESC);
      CREATE INDEX IF NOT EXISTS movie_index_lookup ON movie_index (type, norm_title, year);
      CREATE INDEX IF NOT EXISTS movie_tmdb ON movie (
        coalesce(json_extract(data, '$.type'), 'movie'),
        CAST(json_extract(data, '$.tmdbId') AS INTEGER)
      );
      CREATE TABLE IF NOT EXISTS movie_genre (
        id TEXT NOT NULL,
        genre TEXT NOT NULL,
        PRIMARY KEY (id, genre)
      );
      CREATE INDEX IF NOT EXISTS movie_genre_genre ON movie_genre (genre, id);
    `);
    this.pending = new Map();
    this.movieMetaMisses = new Map();
    this.seriesRetryAt = new Map();
    this.seriesEnrichRetryAt = new Map();
    this.readCache = this.db.prepare('SELECT data, refreshed FROM cache WHERE key = ?');
    this.writeCache = this.db.prepare('INSERT OR REPLACE INTO cache VALUES (?, ?, ?)');
    this.sources = new FmhyDirectory(this.readCache, this.writeCache);
    // Older databases predate the explicit retry deadline column.
    if (!this.db.prepare('PRAGMA table_info(source_probe)').all().some(column => column.name === 'retry')) {
      this.db.exec('ALTER TABLE source_probe ADD COLUMN retry INTEGER');
    }
    this.sourceProbes = this.db.prepare('SELECT domain, checked, family, retry FROM source_probe');
    this.saveProbe = this.db.prepare('INSERT OR REPLACE INTO source_probe (domain, checked, family, retry) VALUES (?, ?, ?, ?)');
    this.upsertMovie = this.db.prepare('INSERT OR REPLACE INTO movie VALUES (?, ?, ?)');
    this.readMovie = this.db.prepare('SELECT data FROM movie WHERE id = ?');
    this.seriesPositions = this.db.prepare('SELECT id, seconds, duration FROM position WHERE id GLOB ? ORDER BY changed DESC, rowid DESC');
    this.seriesUserPositions = this.db.prepare(`
      SELECT id, seconds, duration FROM user_position
      WHERE user_id = ? AND id GLOB ? ORDER BY changed DESC, rowid DESC
    `);
    this.upsertProviderItem = this.db.prepare('INSERT OR REPLACE INTO provider_item VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    this.findProviderByKey = this.db.prepare('SELECT canonical_id FROM provider_item WHERE provider = ? AND type = ? AND external_id = ?');
    this.findProviderItemsByCanonical = this.db.prepare(
      'SELECT provider, type, external_id, page_url, data FROM provider_item WHERE canonical_id = ?'
    );
    this.relinkProviderCanonical = this.db.prepare(
      "UPDATE provider_item SET canonical_id = ? WHERE provider = ? AND type = ? AND external_id = ? AND canonical_id LIKE 'src~%'"
    );
    this.findCanonicalByNorm = this.db.prepare(`
      SELECT canonical_id FROM provider_item WHERE norm_title = ? AND type = ? AND (year = ? OR year = '' OR ? = '')
      ORDER BY CASE WHEN canonical_id LIKE 'tt%' THEN 0 ELSE 1 END LIMIT 1
    `);
    this.findMovieByTitle = this.db.prepare(`
      SELECT id, data FROM movie WHERE lower(title) = lower(?) AND coalesce(json_extract(data, '$.type'), 'movie') = ?
      ORDER BY CASE WHEN id LIKE 'tt%' THEN 0 ELSE 1 END LIMIT 5
    `);
    this.findMovieByTmdb = this.db.prepare(`
      SELECT id, data FROM movie
      WHERE coalesce(json_extract(data, '$.type'), 'movie') = ?
        AND CAST(json_extract(data, '$.tmdbId') AS INTEGER) = ?
      ORDER BY CASE WHEN id LIKE 'tt%' THEN 0 ELSE 1 END LIMIT 5
    `);
    this.findTitleVariantCandidates = this.db.prepare(`
      SELECT m.id, m.data FROM movie m JOIN movie_index i ON i.id = m.id
      WHERE i.type = ? AND (i.year = ? OR i.year = '' OR ? = '')
        AND (
          i.norm_title IN (?, ?, ?, ?)
          OR (i.norm_title >= ? AND i.norm_title < ?)
          OR (i.norm_title >= ? AND i.norm_title < ?)
          OR (i.norm_title >= ? AND i.norm_title < ?)
          OR (i.norm_title >= ? AND i.norm_title < ?)
        )
      ORDER BY CASE WHEN i.year = ? THEN 0 ELSE 1 END,
        CASE WHEN m.id LIKE 'tt%' THEN 0 ELSE 1 END LIMIT 25
    `);
    this.deleteMovie = this.db.prepare('DELETE FROM movie WHERE id = ?');
    this.movieHasRefs = this.db.prepare(`
      SELECT 1 FROM saved WHERE id = ?
      UNION ALL SELECT 1 FROM user_saved WHERE id = ?
      UNION ALL SELECT 1 FROM position WHERE id = ? OR id GLOB ?
      UNION ALL SELECT 1 FROM user_position WHERE id = ? OR id GLOB ?
      LIMIT 1
    `);
    this.readSettingStmt = this.db.prepare('SELECT value FROM setting WHERE key = ?');
    this.writeSettingStmt = this.db.prepare('INSERT OR REPLACE INTO setting VALUES (?, ?)');
    // Playback writes a position every few seconds and suggestions read the index
    // on every keystroke, so these statements are compiled once rather than per call.
    this.selectPosition = this.db.prepare('SELECT seconds, duration FROM position WHERE id = ?');
    this.writePosition = this.db.prepare('INSERT OR REPLACE INTO position VALUES (?, ?, ?, ?)');
    this.deletePosition = this.db.prepare('DELETE FROM position WHERE id = ?');
    this.deleteTitlePositions = this.db.prepare('DELETE FROM position WHERE id = ? OR id GLOB ?');
    this.clearTitle = this.db.prepare('DELETE FROM saved WHERE id = ?');
    this.addSaved = this.db.prepare('INSERT OR REPLACE INTO saved VALUES (?, ?)');
    this.readSaved = this.db.prepare('SELECT movie.data FROM saved JOIN movie USING (id) ORDER BY saved.changed DESC');
    this.readRecent = this.db.prepare(`
      WITH latest AS (
        SELECT id, seconds, duration, changed, substr(id, 1, instr(id || ':', ':') - 1) AS title_id,
          row_number() OVER (PARTITION BY substr(id, 1, instr(id || ':', ':') - 1) ORDER BY changed DESC, rowid DESC) AS visit
        FROM position WHERE seconds >= 10
      )
      SELECT movie.data, latest.* FROM latest JOIN movie ON movie.id = latest.title_id
      WHERE visit = 1 ORDER BY changed DESC
    `);
    // Per-user statements mirror the local ones so signed-in profiles never see
    // each other's watchlist or playback positions.
    this.selectUserPosition = this.db.prepare('SELECT seconds, duration FROM user_position WHERE user_id = ? AND id = ?');
    this.writeUserPosition = this.db.prepare('INSERT OR REPLACE INTO user_position VALUES (?, ?, ?, ?, ?)');
    this.deleteUserPosition = this.db.prepare('DELETE FROM user_position WHERE user_id = ? AND id = ?');
    this.deleteUserTitlePositions = this.db.prepare('DELETE FROM user_position WHERE user_id = ? AND (id = ? OR id GLOB ?)');
    this.clearUserTitle = this.db.prepare('DELETE FROM user_saved WHERE user_id = ? AND id = ?');
    this.addUserSaved = this.db.prepare('INSERT OR REPLACE INTO user_saved VALUES (?, ?, ?)');
    this.readUserSaved = this.db.prepare('SELECT movie.data FROM user_saved JOIN movie USING (id) WHERE user_saved.user_id = ? ORDER BY user_saved.changed DESC');
    this.readUserRecent = this.db.prepare(`
      WITH latest AS (
        SELECT id, seconds, duration, changed, substr(id, 1, instr(id || ':', ':') - 1) AS title_id,
          row_number() OVER (PARTITION BY substr(id, 1, instr(id || ':', ':') - 1) ORDER BY changed DESC, rowid DESC) AS visit
        FROM user_position WHERE user_id = ? AND seconds >= 10
      )
      SELECT movie.data, latest.* FROM latest JOIN movie ON movie.id = latest.title_id
      WHERE visit = 1 ORDER BY changed DESC
    `);
    this.readProfileMigration = this.db.prepare('SELECT value FROM meta WHERE key = ?');
    this.writeProfileMigration = this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)');
    this.copyLegacySaved = this.db.prepare(`
      INSERT OR IGNORE INTO user_saved (user_id, id, changed)
      SELECT ?, id, changed FROM saved
    `);
    this.copyLegacyPositions = this.db.prepare(`
      INSERT OR IGNORE INTO user_position (user_id, id, seconds, duration, changed)
      SELECT ?, id, seconds, duration, changed FROM position
    `);
    this.aliasSaved = this.db.prepare('SELECT changed FROM saved WHERE id = ?');
    this.readLibraryAlias = this.db.prepare('SELECT canonical_id FROM library_alias WHERE id = ?');
    this.writeLibraryAlias = this.db.prepare('INSERT INTO library_alias VALUES (?, ?) ON CONFLICT(id) DO NOTHING');
    this.readLibraryAliases = this.db.prepare('SELECT id FROM library_alias WHERE canonical_id = ?');
    this.aliasUserSaved = this.db.prepare('SELECT user_id, changed FROM user_saved WHERE id = ?');
    this.aliasUserSavedOne = this.db.prepare('SELECT changed FROM user_saved WHERE user_id = ? AND id = ?');
    this.aliasPositions = this.db.prepare(
      'SELECT id, seconds, duration, changed FROM position WHERE id = ? OR (id >= ? AND id < ?)'
    );
    this.aliasPositionOne = this.db.prepare('SELECT changed FROM position WHERE id = ?');
    this.aliasUserPositions = this.db.prepare(
      'SELECT user_id, id, seconds, duration, changed FROM user_position WHERE id = ? OR (id >= ? AND id < ?)'
    );
    this.aliasUserPositionOne = this.db.prepare('SELECT changed FROM user_position WHERE user_id = ? AND id = ?');
    // The local browse statement depends on the filter combination; it is compiled
    // once per shape (genre/type/token count) instead of once per call.
    this.libraryReads = new Map();
    this.upsertIndex = this.db.prepare('INSERT OR REPLACE INTO movie_index VALUES (?, ?, ?, ?, ?, ?, ?)');
    this.removeIndex = this.db.prepare('DELETE FROM movie_index WHERE id = ?');
    this.clearGenres = this.db.prepare('DELETE FROM movie_genre WHERE id = ?');
    this.addGenre = this.db.prepare('INSERT OR IGNORE INTO movie_genre VALUES (?, ?)');
    this.migrateIndex();
  }

  getSetting(key, fallback = null) {
    const row = this.readSettingStmt.get(key);
    if (!row) return fallback;
    try { return JSON.parse(row.value); } catch { return fallback; }
  }

  setSetting(key, value) {
    this.writeSettingStmt.run(key, JSON.stringify(value));
  }

  pruneCache(maxAgeMs = 7 * 86_400_000) {
    const cutoff = Date.now() - maxAgeMs;
    const result = this.db.prepare(`
      DELETE FROM cache
      WHERE refreshed < ?
        AND key NOT LIKE 'fmhy-directory-%'
        AND NOT (
          key LIKE 'series:%' AND (
            EXISTS (
              SELECT 1 FROM position
              WHERE substr(position.id, 1, instr(position.id || ':', ':') - 1) = substr(cache.key, 8)
            )
            OR EXISTS (
              SELECT 1 FROM user_position
              WHERE substr(user_position.id, 1, instr(user_position.id || ':', ':') - 1) = substr(cache.key, 8)
            )
          )
        )
    `).run(cutoff);
    return Number(result?.changes || 0);
  }

  providers() {
    return getProviders();
  }

  cached(key, maxAge, refresh, force = false) {
    const cached = this.readCache.get(key);
    if (!force && cached && Date.now() - cached.refreshed < maxAge) {
      return Promise.resolve({ items: JSON.parse(cached.data), refreshed: cached.refreshed, stale: false });
    }
    if (this.pending.has(key)) return this.pending.get(key);
    const task = Promise.resolve().then(refresh).then(items => {
      const refreshed = Date.now();
      this.writeCache.run(key, refreshed, JSON.stringify(items));
      return { items, refreshed, stale: false };
    }).catch(error => {
      if (!cached) throw error;
      return {
        items: JSON.parse(cached.data),
        refreshed: cached.refreshed,
        stale: true,
        ...(error?.blocked ? { blocked: error.blocked } : {}),
      };
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  store(movie) {
    const row = this.readMovie.get(movie.id);
    if (row) {
      const existing = JSON.parse(row.data);
      const mergedProviders = mergeProviders(existing.providers, movie.providers);
      const mergedQuality = pickHigherQuality(existing.maxQuality, movie.maxQuality);
      movie = {
        ...existing,
        ...Object.fromEntries(Object.entries(movie).map(([key, value]) => [
          key, value == null || value === '' || (Array.isArray(value) && !value.length) ? existing[key] ?? value : value,
        ])),
        ...(movie.title ? { title: fullerTitle(existing.title, movie.title) } : {}),
        providers: mergedProviders,
        maxQuality: mergedQuality,
      };
    } else {
      movie = {
        ...movie,
        providers: mergeProviders([], movie.providers),
        maxQuality: movie.maxQuality || '',
      };
    }
    this.upsertMovie.run(movie.id, movie.title, JSON.stringify(movie));
    this.indexMovie(movie);
    return movie;
  }

  // Every stored title is mirrored into the search index and its genre table, so
  // search and category browsing answer from this device without a network round trip.
  // An excluded title keeps its record, so it can still be opened deliberately, but it
  // leaves the index so no suggestion path can return it, including a reindex.
  indexMovie(movie) {
    if (!movie?.id) return;
    if (hiddenOrigin(movie)) {
      this.removeIndex.run(movie.id);
      this.clearGenres.run(movie.id);
      return;
    }
    const norm = normTitle(movie.title);
    if (!norm) return;
    this.upsertIndex.run(
      movie.id, norm, String(movie.year || '').slice(0, 4), movie.type === 'series' ? 'series' : 'movie',
      Number(movie.popularity) || 0, Number(movie.rating) || 0, Date.now(),
    );
    this.clearGenres.run(movie.id);
    for (const genre of canonicalGenres(movie.genres)) this.addGenre.run(movie.id, genre);
  }

  // Titles stored by an earlier version are reindexed once, then kept in step by store().
  migrateIndex() {
    if (this.db.prepare("SELECT value FROM meta WHERE key = 'index'").get()?.value === INDEX_VERSION) return;
    this.db.exec('BEGIN');
    try {
      this.db.exec('DELETE FROM movie_index; DELETE FROM movie_genre;');
      for (const row of this.db.prepare('SELECT data FROM movie').iterate()) this.indexMovie(JSON.parse(row.data));
      const updateProviderNorm = this.db.prepare(
        'UPDATE provider_item SET norm_title = ? WHERE provider = ? AND type = ? AND external_id = ?'
      );
      for (const row of this.db.prepare('SELECT provider, type, external_id, title FROM provider_item').iterate()) {
        updateProviderNorm.run(normTitle(row.title), row.provider, row.type, row.external_id);
      }
      this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('index', INDEX_VERSION);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  browseLibrary({ query = '', genre = '', type = '', limit = LIBRARY_PAGE, offset = 0 } = {}) {
    const category = GENRES.includes(genre) ? genre : '';
    const kind = type === 'movie' || type === 'series' ? type : '';
    const size = Math.min(Math.max(Number(limit) || LIBRARY_PAGE, 1), 120);
    const start = Math.max(0, Number(offset) || 0);
    const tokens = searchTokens(query);
    const filters = [];
    const params = [];
    if (category) {
      filters.push('EXISTS (SELECT 1 FROM movie_genre g WHERE g.id = m.id AND g.genre = ?)');
      params.push(category);
    }
    if (kind) {
      filters.push('i.type = ?');
      params.push(kind);
    }
    if (tokens.length) {
      // Match every query word, or a stored shorter title that the longer query
      // begins with ("The Continental" for "The Continental: From the World...").
      const tokenFilters = tokens.map(() => "i.norm_title LIKE ? ESCAPE '\\'");
      filters.push(`((${tokenFilters.join(' AND ')}) OR ? LIKE i.norm_title || ' %')`);
      params.push(...tokens.map(token => `%${escapeLike(token)}%`), normTitle(query));
    }
    const ranking = "CASE WHEN m.id LIKE 'tt%' THEN 0 ELSE 1 END, i.rating DESC, i.popularity DESC, i.norm_title, i.id";
    const bases = tokens.length
      ? [...new Set([normTitle(query), titleBase(query)].filter(Boolean))]
      : [];
    const order = bases.length
      ? ` ORDER BY CASE ${bases.map(() => "WHEN i.norm_title = ? THEN 0 WHEN i.norm_title LIKE ? ESCAPE '\\' THEN 1").join(' ')} ELSE 2 END, ${ranking}`
      : ` ORDER BY ${ranking}`;
    const relevance = bases.flatMap(base => [base, `${escapeLike(base)}%`]);
    const sql = `
      SELECT m.data FROM movie m JOIN movie_index i ON i.id = m.id
      ${filters.length ? `WHERE ${filters.join(' AND ')}` : ''}${order} LIMIT ? OFFSET ?
    `;
    let read = this.libraryReads.get(sql);
    if (!read) {
      read = this.db.prepare(sql);
      this.libraryReads.set(sql, read);
    }
    // Excluded titles are only known after the query runs, so read in batches from the
    // requested offset and keep going until the page is full or the index ends. Reading
    // from that offset is what keeps paging working past any fixed window size.
    const batch = Math.min(Math.max(size, 20), 200);
    const items = [];
    let cursor = start;
    while (items.length < size) {
      const rows = read.all(...params, ...relevance, batch, cursor);
      if (!rows.length) break;
      let consumed = 0;
      for (const row of rows) {
        consumed += 1;
        cursor += 1;
        const media = JSON.parse(row.data);
        if (hiddenOrigin(media)) continue;
        items.push(media);
        if (items.length >= size) break;
      }
      // Either the page filled mid-batch, which leaves the rest for the next call, or
      // this was the last batch and there is nothing more to read.
      if (consumed < rows.length || rows.length < batch) break;
    }
    return items;
  }

  searchLocal(query, { type = '', genre = '', limit = 8 } = {}) {
    if (!searchTokens(query).length) return [];
    return this.browseLibrary({ query, genre, type, limit });
  }

  // Cinema, series and provider results are thin on some pages; the local index
  // fills the rest of the row so a search never ends without matches.
  supplementLibrary(items, { query = '', genre = '', type = 'movie', offset = 0 } = {}) {
    const goal = query || genre ? LIBRARY_PAGE : 0;
    if (!goal || offset > 0 || items.length >= goal) return items;
    const merged = [...items];
    const ids = new Set(items.map(item => item.id));
    const sameWork = (a, b) => {
      if (a.id === b.id) return true;
      const yearA = String(a.year || '').slice(0, 4);
      const yearB = String(b.year || '').slice(0, 4);
      return Boolean(yearA && yearB && yearA === yearB) && sameTitleVariant(a.title, b.title);
    };
    for (const item of this.browseLibrary({ query, genre, type, limit: goal - items.length })) {
      if (ids.has(item.id) || merged.some(existing => sameWork(existing, item))) continue;
      ids.add(item.id);
      merged.push(item);
    }
    return merged;
  }

  // A title stored before origin filtering existed, or one whose origin only shows in
  // its language, is flagged in place so the local index stops suggesting it.
  markIndianOrigin(item) {
    const id = item.imdb_id ?? item.id;
    const known = imdbId(id) ? this.readMovie.get(id) : null;
    if (!known) return;
    const stored = JSON.parse(known.data);
    if (stored.excluded) return;
    this.store({
      ...stored,
      ...(countryName(stored.country) ? {} : { country: countryName(item.country) || 'India' }),
      excluded: true,
    });
  }

  // Finds a stored title whose catalogue spelling differs only by an omitted
  // subtitle (and agrees on type/year). Matching the base title keeps provider
  // rows attached to the IMDb-backed record instead of creating duplicates.
  findStoredTitleVariant(title, type, year, tmdbId = null) {
    const bases = variantSearchBases(title);
    const norm = normTitle(title);
    if (!bases.length || !norm) return null;
    while (bases.length < 4) bases.push(bases[bases.length - 1]);
    const wantedTmdb = validTmdbId(tmdbId);
    const ranges = bases.flatMap(base => [`${base} `, `${base} \uffff`]);
    const rows = this.findTitleVariantCandidates.all(type, year, year, ...bases, ...ranges, year);
    const wantedYear = String(year || '').slice(0, 4);
    for (const row of rows) {
      let parsed;
      try { parsed = JSON.parse(row.data); } catch { continue; }
      if (!parsed || parsed.excluded || !sameTitleVariant(title, parsed.title)) continue;
      const candidateTmdb = validTmdbId(parsed.tmdbId);
      if (wantedTmdb && candidateTmdb && wantedTmdb !== candidateTmdb) continue;
      const candidateYear = String(parsed.year || '').slice(0, 4);
      if (wantedYear && candidateYear) {
        if (wantedYear !== candidateYear) continue;
      } else if (norm !== normTitle(parsed.title)) {
        continue;
      }
      return parsed;
    }
    return null;
  }

  ingestProviderItem(item) {
    if (!item || !item.provider || !item.externalId || !item.title) return null;
    const type = item.type === 'series' ? 'series' : 'movie';
    const year = String(item.year || '').slice(0, 4);
    const norm = normTitle(item.title);
    const adapter = getProvider(item.provider);

    let canonicalId = imdbId(item.imdbId) ? item.imdbId : null;
    let matchedByVariant = false;
    if (!canonicalId) {
      const existing = this.findProviderByKey.get(item.provider, type, item.externalId);
      if (existing && titleId(existing.canonical_id)) canonicalId = existing.canonical_id;
    }
    if (!canonicalId && norm) {
      // Match against existing IMDb titles in local DB by title + year
      const matches = this.findMovieByTitle.all(item.title, type);
      const matched = matches.find(m => {
        const parsed = JSON.parse(m.data);
        return !year || !parsed.year || parsed.year === year;
      });
      if (matched) canonicalId = matched.id;
    }
    if (!canonicalId) {
      const tmdbId = validTmdbId(item.tmdbId);
      if (tmdbId) {
        const matched = this.findMovieByTmdb.all(type, tmdbId)
          .map(row => JSON.parse(row.data))
          .find(parsed => parsed && !parsed.excluded);
        if (matched) canonicalId = matched.id;
      }
    }
    if (!canonicalId && norm) {
      const byVariant = this.findStoredTitleVariant(item.title, type, year, item.tmdbId);
      if (byVariant) {
        canonicalId = byVariant.id;
        matchedByVariant = true;
      }
    }
    if (!canonicalId && norm) {
      const byNorm = this.findCanonicalByNorm.get(norm, type, year, year);
      if (byNorm && titleId(byNorm.canonical_id)) canonicalId = byNorm.canonical_id;
    }
    if (!canonicalId) {
      const candidate = `src~${item.provider}~${item.externalId}`;
      canonicalId = titleId(candidate) ? candidate : null;
    }
    if (!canonicalId) return null;

    // A provider item inherits the origin already known for its canonical title, so a
    // title filtered out of Cinemeta cannot re-enter through another adapter.
    const known = this.readMovie.get(canonicalId);
    const knownRecord = known ? JSON.parse(known.data) : null;
    if (knownRecord?.excluded) return null;
    const country = countryName(item.country) || countryName(knownRecord?.country);
    if (isIndianOrigin({ ...item, country })) return null;

    const providerEntry = {
      id: item.provider,
      name: adapter?.name || item.provider,
      domain: adapter?.domains?.[0] || '',
      externalId: item.externalId,
      pageUrl: httpsUrl(item.pageUrl),
      maxQuality: item.maxQuality || adapter?.maxQuality || '',
    };

    const allowTmdb = matchedByVariant || !imdbId(canonicalId) || item.imdbId === canonicalId;
    const stored = this.store({
      id: canonicalId,
      type,
      title: item.title,
      year,
      tmdbId: allowTmdb ? validTmdbId(item.tmdbId) : null,
      poster: httpsUrl(item.poster),
      backdrop: httpsUrl(item.backdrop),
      logo: httpsUrl(item.logo),
      description: item.overview || '',
      runtime: item.runtime || '',
      genres: Array.isArray(item.genres) ? item.genres.slice(0, 6) : [],
      rating: Number(item.rating) || null,
      country,
      // Adapters rarely report popularity; leaving it out keeps the ranking that
      // discovery already recorded for the same title.
      ...(Number(item.popularity) > 0 ? { popularity: Number(item.popularity) } : {}),
      providers: [providerEntry],
      maxQuality: providerEntry.maxQuality,
    });

    this.upsertProviderItem.run(
      item.provider, type, item.externalId, canonicalId,
      item.title, norm, year, providerEntry.pageUrl, JSON.stringify(item), Date.now(),
    );
    return stored;
  }

  ingestProviderItems(items) {
    if (!Array.isArray(items) || !items.length) return [];
    const stored = new Map();
    this.db.exec('BEGIN');
    try {
      for (const item of items) {
        const title = this.ingestProviderItem(item);
        if (title) stored.set(title.id, title);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return [...stored.values()];
  }

  browse(section, query = '', offset = 0, type = 'movie', genre = '') {
    const now = new Date();
    const currentYear = now.getFullYear();
    const category = GENRES.includes(genre) ? genre : '';
    const extras = [];
    if (query) extras.push(`search=${encodeURIComponent(query)}`);
    if (section === 'new') extras.push(`genre=${currentYear}`);
    else if (category) extras.push(`genre=${category}`);
    const path = `${section === 'new' ? 'year' : 'top'}/${extras.map(extra => `${extra}&`).join('')}skip=${offset}`;
    const cacheKey = `browse:${type}:${category}:${path}`;
    return this.cached(cacheKey, query ? 30 * 60_000 : 6 * 3_600_000, async () => {
      const { metas } = await fetchResource(`${CINEMETA}/catalog/${type}/${path}.json`);
      let combined = Array.isArray(metas) ? metas : [];
      // Early in the calendar year, current-year listings can be sparse; blend previous year's releases.
      if (section === 'new' && offset === 0 && now.getMonth() < 2 && combined.length < 12) {
        const prev = await fetchResource(`${CINEMETA}/catalog/${type}/year/genre=${currentYear - 1}&skip=0.json`).catch(() => null);
        if (Array.isArray(prev?.metas)) combined = [...combined, ...prev.metas];
      }
      const titles = new Map();
      this.db.exec('BEGIN');
      try {
        for (const item of combined) {
          if (isIndianOrigin(item)) {
            this.markIndianOrigin(item);
            continue;
          }
          const title = toTitle(item, type);
          if (!title) continue;
          const known = this.readMovie.get(title.id);
          if (known && JSON.parse(known.data).excluded) continue;
          // Every title is indexed for local search; the requested category is applied
          // by browseCatalog, which keeps the upstream page size for paging.
          titles.set(title.id, this.store(title));
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      return [...titles.values()];
    }).catch(error => {
      const local = this.browseLibrary({ query, genre: category, type, limit: 100, offset });
      if (local.length) return { items: local, stale: true };
      throw error;
    });
  }

  async browseCatalog({
    section = 'popular', query = '', offset = 0, page = 1, type = 'movie', source = 'all', genre = '', fanoutDeadlineMs = FANOUT_DEADLINE_MS,
  } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const trimmed = String(query || '').trim();
    const category = GENRES.includes(genre) ? genre : '';
    // Cinemeta reports genres for the titles it returns, so one it lists without the
    // requested category is simply not a match and must not reach a locally filtered
    // page. Adapter rows sometimes carry no genre metadata at all; those stay in the
    // row rather than vanishing from a provider that cannot classify its titles.
    const cinemaCategory = items => !category
      ? items
      : items.filter(item => canonicalGenres(item.genres).includes(category));
    const adapterCategory = items => !category
      ? items
      : items.filter(item => !item.genres?.length || canonicalGenres(item.genres).includes(category));

    if (source === 'cinemeta') {
      const res = await this.browse(section, trimmed, safeOffset, type, category);
      return {
        // Filtering by category happens here, so hasMore and nextOffset keep using the
        // upstream page size rather than the number of matches left after filtering.
        items: cinemaCategory(res.items),
        stale: Boolean(res.stale),
        hasMore: !res.stale && res.items.length >= 20,
        nextPage: safePage + 1,
        nextOffset: safeOffset + res.items.length,
        providerStatus: { cinemeta: res.stale ? 'cached' : 'ok' },
      };
    }

    if (source !== 'all') {
      const provider = getProvider(source);
      if (!provider) throw new Error('Unknown catalog provider.');
      const cacheKey = `prov:${source}:${type}:${category}:${section}:${trimmed || '_'}:p${safePage}`;
      try {
        const cachedRes = await this.cached(cacheKey, trimmed ? 15 * 60_000 : 2 * 3_600_000, async () => {
          const res = trimmed
            ? await searchProviders(trimmed, { type, source, page: safePage, signal: AbortSignal.timeout(7500) })
            : await browseProvider(source, { type, section, page: safePage, signal: AbortSignal.timeout(7500) });
          if (res.blocked) {
            const error = new Error(`Provider blocked: ${res.blocked}`);
            error.blocked = res.blocked;
            throw error;
          }
          const stored = this.ingestProviderItems(res.items || []);
          if (!trimmed && !stored.length) throw new Error('Provider returned empty catalog');
          return {
            items: adapterCategory(stored),
            hasMore: Boolean(res.hasMore),
            nextPage: res.nextPage ?? null,
          };
        });
        const payload = cachedRes.items;
        return {
          items: payload.items || [],
          stale: Boolean(cachedRes.stale),
          hasMore: Boolean(payload.hasMore),
          nextPage: payload.nextPage ?? null,
          nextOffset: safeOffset + (payload.items?.length || 0),
          providerStatus: {
            [source]: cachedRes.blocked || (cachedRes.stale ? 'cached' : (payload.items?.length ? 'ok' : 'empty')),
          },
        };
      } catch (error) {
        return {
          items: [],
          stale: false,
          hasMore: false,
          nextPage: null,
          nextOffset: safeOffset,
          providerStatus: { [source]: error?.blocked || 'error' },
        };
      }
    }

    // Unified "all" mode: fan out across Cinemeta + custom direct providers in parallel!
    const providerStatus = {};
    const cinemetaTask = this.browse(section, trimmed, safeOffset, type, category).then(res => {
      providerStatus.cinemeta = res.stale ? 'cached' : 'ok';
      return {
        items: cinemaCategory(res.items),
        hasMore: !res.stale && res.items.length >= 20,
        stale: Boolean(res.stale),
        offsetDelta: res.items.length,
      };
    }).catch(() => {
      providerStatus.cinemeta = 'error';
      return { items: [], hasMore: false, stale: false, offsetDelta: 0 };
    });

    // Both fan-outs follow the adapters' declared capabilities, so a connector
    // added to the registry is searched and browsed without a second list here.
    const fanoutProviders = getProviders()
      .filter(provider => trimmed ? provider.capabilities.search : provider.capabilities.catalog)
      .map(provider => provider.id);
    const providerTasks = [];
    for (const pid of fanoutProviders) {
      const pKey = `prov:${pid}:${type}:${category}:${section}:${trimmed || '_'}:p${safePage}`;
      providerTasks.push(
        this.cached(pKey, trimmed ? 15 * 60_000 : 2 * 3_600_000, async () => {
          const res = trimmed
            ? await searchProviders(trimmed, { type, source: pid, page: safePage, signal: AbortSignal.timeout(6000) })
            : await browseProvider(pid, { type, section, page: safePage, signal: AbortSignal.timeout(6000) });
          if (res.blocked) {
            const error = new Error(`Provider blocked: ${res.blocked}`);
            error.blocked = res.blocked;
            throw error;
          }
          const stored = this.ingestProviderItems(res.items || []);
          if (!trimmed && !stored.length) throw new Error('Provider returned empty catalog');
          return {
            items: adapterCategory(stored),
            hasMore: Boolean(res.hasMore),
          };
        }).then(r => {
          const p = r.items;
          providerStatus[pid] = r.blocked || (r.stale ? 'cached' : (p.items?.length ? 'ok' : 'empty'));
          return { items: p.items || [], hasMore: Boolean(p.hasMore), stale: Boolean(r.stale), offsetDelta: 0 };
        }).catch(error => {
          providerStatus[pid] = error?.blocked || 'error';
          return { items: [], hasMore: false, stale: false, offsetDelta: 0 };
        })
      );
    }

    // Cinemeta stays authoritative and is still awaited in full; the adapters are
    // bounded, so a slow host costs the deadline instead of the page.
    const [cinemetaPart, providerParts] = await Promise.all([
      cinemetaTask,
      settleWithin(providerTasks, fanoutDeadlineMs),
    ]);
    const settled = [cinemetaPart, ...providerParts.map((part, index) => {
      if (part !== FANOUT_PENDING) return part;
      providerStatus[fanoutProviders[index]] = 'pending';
      return EMPTY_FANOUT;
    })];
    const merged = new Map();
    const byNormKey = new Map();
    const variantIndex = new Map();
    const tmdbIndex = new Map();
    const toPersist = new Map();
    const relinks = [];
    const absorbedRows = new Map();
    const normKey = item => `${item.type === 'series' ? 'series' : 'movie'}::${normTitle(item.title)}::${String(item.year || '').slice(0, 4)}`;
    const variantKey = item => {
      const base = variantBase(item.title);
      const year = String(item.year || '').slice(0, 4);
      return base && year ? `variant:${base}::${year}` : '';
    };
    const tmdbKey = item => {
      const id = validTmdbId(item.tmdbId);
      return id ? `tmdb:${item.type === 'series' ? 'series' : 'movie'}:${id}` : '';
    };
    const registerKeys = (item, id) => {
      byNormKey.set(normKey(item), id);
      const vk = variantKey(item);
      if (vk) {
        const variants = variantIndex.get(vk) || new Set();
        variants.add(id);
        variantIndex.set(vk, variants);
      }
      const tk = tmdbKey(item);
      if (tk) tmdbIndex.set(tk, id);
    };
    const moveKeys = (oldId, newId) => {
      for (const [key, id] of byNormKey) if (id === oldId) byNormKey.set(key, newId);
      for (const [key, id] of tmdbIndex) if (id === oldId) tmdbIndex.set(key, newId);
      for (const [key, variants] of variantIndex) {
        if (!variants.delete(oldId)) continue;
        variants.add(newId);
        if (!variants.size) variantIndex.delete(key);
      }
    };
    const findExistingMatch = (item, nk) => {
      const exactId = byNormKey.get(nk);
      if (exactId && merged.has(exactId) && merged.get(exactId).type === item.type) {
        return { id: exactId, kind: 'exact' };
      }
      const tk = tmdbKey(item);
      if (tk && tmdbIndex.has(tk) && merged.has(tmdbIndex.get(tk))) {
        return { id: tmdbIndex.get(tk), kind: 'tmdb' };
      }
      const vk = variantKey(item);
      for (const id of variantIndex.get(vk) || []) {
        if (id === item.id || !merged.has(id)) continue;
        const prev = merged.get(id);
        if (prev.type !== item.type || conflictingImdb(prev, item)) continue;
        const prevTmdb = validTmdbId(prev.tmdbId);
        const itemTmdb = validTmdbId(item.tmdbId);
        if (prevTmdb && itemTmdb && prevTmdb !== itemTmdb) continue;
        if (sameTitleVariant(prev.title, item.title)) return { id, kind: 'variant' };
      }
      return null;
    };
    const recordPersist = (canonical, providerRow, sameId) => {
      if (!imdbId(canonical.id)) return;
      if (tmdbTransferAllowed(canonical, providerRow, sameId) && providerRow.imdbId === canonical.id) {
        const itemType = canonical.type === 'series' ? 'series' : 'movie';
        for (const ref of Array.isArray(providerRow.providers) ? providerRow.providers : []) {
          if (ref?.id && ref?.externalId) relinks.push([canonical.id, ref.id, itemType, ref.externalId]);
        }
      }
      toPersist.set(canonical.id, canonical);
    };
    const mergeRow = item => {
      const nk = normKey(item);
      if (merged.has(item.id)) {
        const prev = merged.get(item.id);
        const allowTmdb = tmdbTransferAllowed(prev, item, true);
        const next = mergeCatalogItem(prev, item, { allowTmdb });
        merged.set(item.id, next);
        registerKeys(next, item.id);
        if (imdbId(item.id) && (
          (!validTmdbId(prev.tmdbId) && validTmdbId(next.tmdbId))
          || next.title !== prev.title
          || next.providers.length > (prev.providers?.length || 0)
          || next.maxQuality !== prev.maxQuality
        )) {
          recordPersist(next, item, true);
        }
        return;
      }
      const match = findExistingMatch(item, nk);
      if (match && merged.has(match.id)) {
        const prev = merged.get(match.id);
        if (conflictingImdb(prev, item)) {
          merged.set(item.id, item);
          registerKeys(item, item.id);
          return;
        }
        if (imdbId(item.id) && !imdbId(match.id)) {
          const allowTmdb = match.kind !== 'exact' || tmdbTransferAllowed(item, prev, false);
          const next = mergeCatalogItem(item, prev, { allowTmdb });
          merged.delete(match.id);
          merged.set(item.id, next);
          moveKeys(match.id, item.id);
          registerKeys(next, item.id);
          recordPersist(next, prev, false);
          if (!imdbId(prev.id)) absorbedRows.set(prev.id, { canonical: next, providerRefs: prev.providers || [] });
          return;
        }
        const allowTmdb = match.kind !== 'exact' || tmdbTransferAllowed(prev, item, false);
        const next = mergeCatalogItem(prev, item, { allowTmdb });
        merged.set(match.id, next);
        registerKeys(next, match.id);
        if (imdbId(match.id)) recordPersist(next, item, false);
        if (imdbId(match.id) && !imdbId(item.id)) {
          const pending = absorbedRows.get(item.id) || { canonicalId: match.id, providerRefs: [] };
          pending.canonicalId = match.id;
          pending.providerRefs = mergeProviders(pending.providerRefs, item.providers || []);
          absorbedRows.set(item.id, pending);
        }
        return;
      }
      merged.set(item.id, item);
      if (normTitle(item.title)) registerKeys(item, item.id);
    };
    for (const part of settled) {
      for (const item of part.items) mergeRow(item);
    }

    this.persistCatalogMerges(toPersist, relinks);

    // A provider row ingested before its Cinemeta counterpart settled may have
    // lived under a src~ id. Keep the old record for cached page/series
    // references and retire it from search without relinking provider_item until
    // an adapter confirms the IMDb id.
    for (const [absorbedId, info] of absorbedRows) {
      try {
        const canonicalId = info.canonicalId || info.canonical?.id;
        if (!canonicalId) continue;
        this.moveAliasReferences(absorbedId, canonicalId);
        this.removeIndex.run(absorbedId);
        this.clearGenres.run(absorbedId);
      } catch {
        // A cleanup failure must not fail a search that already has its results.
      }
    }

    let items = [...merged.values()];
    items = this.supplementLibrary(items, { query: trimmed, genre: category, type, offset: safeOffset });
    // Relevance ordering last, so adapter hits, Cinemeta hits and library hits are
    // ranked against each other rather than concatenated in arrival order.
    if (trimmed && items.length > 1) {
      items = rankSearchResults(items, trimmed);
    }

    const cinemetaDelta = settled[0]?.offsetDelta || 0;
    const hasMore = settled.some(s => s.hasMore);
    return {
      items,
      stale: settled.every(s => s.stale || !s.items.length) && items.length > 0,
      hasMore,
      nextPage: hasMore ? safePage + 1 : null,
      nextOffset: safeOffset + cinemetaDelta,
      providerStatus,
    };
  }

  movieEnrichment(id) {
    const now = Date.now();
    const miss = this.movieMetaMisses.get(id);
    if (miss?.retryAt > now) return Promise.resolve(miss.meta);
    const key = `movie-enrichment:${id}`;
    if (this.pending.has(key)) return this.pending.get(key);
    const task = fetchResource(`${CINEMETA}/meta/movie/${id}.json`)
      .then(result => toTitle(result.meta, 'movie')).catch(() => null)
      .then(meta => {
        const refreshed = Date.now();
        for (const [imdb, entry] of this.movieMetaMisses) {
          if (entry.retryAt <= refreshed) this.movieMetaMisses.delete(imdb);
        }
        // Cache incomplete or failed lookups briefly so repeated reads do not
        // hammer Cinemeta when TMDB id or description is absent.
        if (!meta?.tmdbId || !meta?.description) {
          this.movieMetaMisses.set(id, { meta, retryAt: refreshed + MOVIE_META_RETRY_MS });
        }
        return meta;
      }).finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }

  async movie(id) {
    const existing = this.readMovie.get(id);
    const stored = existing && JSON.parse(existing.data);
    if (stored?.type === 'series') throw new Error('Select an episode to play this series.');
    if (stored?.tmdbId && stored.description) return stored;

    const providerKey = parseProviderTitleId(id);
    if (providerKey) {
      const ref = stored?.providers?.find(p => p.id === providerKey.provider);
      const detail = await getProviderDetails(providerKey.provider, {
        externalId: providerKey.externalId, type: 'movie', pageUrl: ref?.pageUrl,
      }).catch(() => null);
      if (detail) {
        // HTML adapter details often carry an IMDb id but no TMDB id. Without
        // one, every TMDB-keyed source (embed registry, FMHY engine, Rive)
        // stays locked out, so borrow the TMDB id from Cinemeta when known.
        const metaImdb = imdbId(detail.imdbId) ? detail.imdbId : imdbId(stored?.imdbId) ? stored.imdbId : null;
        const needsTmdb = !detail.tmdbId && !stored?.tmdbId;
        const needsDescription = !detail.overview && !stored?.description;
        const meta = (needsTmdb || needsDescription) && metaImdb
          ? await this.movieEnrichment(metaImdb)
          : null;
        return this.store({
          ...(stored || {}),
          id,
          type: 'movie',
          title: detail.title || stored?.title || providerKey.externalId,
          year: detail.year || meta?.year || stored?.year || '',
          imdbId: imdbId(detail.imdbId) ? detail.imdbId : (stored?.imdbId || null),
          tmdbId: detail.tmdbId || meta?.tmdbId || stored?.tmdbId || null,
          poster: httpsUrl(detail.poster) || meta?.poster || stored?.poster || '',
          backdrop: httpsUrl(detail.backdrop) || meta?.backdrop || stored?.backdrop || '',
          logo: httpsUrl(detail.logo) || meta?.logo || stored?.logo || '',
          description: detail.overview || meta?.description || stored?.description || '',
          runtime: detail.runtime || meta?.runtime || stored?.runtime || '',
          genres: detail.genres?.length ? detail.genres : (meta?.genres?.length ? meta.genres : (stored?.genres || [])),
          rating: detail.rating || meta?.rating || stored?.rating || null,
          providers: mergeProviders(stored?.providers, [{
            id: providerKey.provider,
            name: getProvider(providerKey.provider)?.name || providerKey.provider,
            domain: getProvider(providerKey.provider)?.domains?.[0] || '',
            externalId: providerKey.externalId,
            pageUrl: httpsUrl(detail.pageUrl) || ref?.pageUrl || '',
            maxQuality: detail.maxQuality || ref?.maxQuality || '',
          }]),
          maxQuality: pickHigherQuality(stored?.maxQuality, detail.maxQuality),
        });
      }
      if (stored) {
        // Provider page unreachable: still unlock TMDB-keyed sources from a
        // known IMDb id rather than returning a permanently unplayable record.
        if (!stored.tmdbId && imdbId(stored.imdbId)) {
          const meta = await this.movieEnrichment(stored.imdbId);
          if (meta?.tmdbId) {
            return this.store({
              ...stored,
              tmdbId: meta.tmdbId,
              description: stored.description || meta.description || '',
              poster: stored.poster || meta.poster || '',
            });
          }
        }
        return stored;
      }
      throw new Error('Movie metadata unavailable.');
    }

    try {
      const { meta } = await fetchResource(`${CINEMETA}/meta/movie/${id}.json`);
      const movie = toTitle(meta, 'movie');
      if (!movie || movie.id !== id) throw new Error('Movie metadata did not match.');
      return this.store(movie);
    } catch (error) {
      if (stored) return stored;
      throw error;
    }
  }

  seriesRefreshDue(key, now = Date.now()) {
    const cached = this.readCache.get(key);
    if (!cached) return false;
    try {
      return releaseRefreshDue(JSON.parse(cached.data)?.episodes, cached.refreshed, now);
    } catch {
      return false;
    }
  }

  async providerSeries(id, providerKey, { cachedEpisodes = [] } = {}) {
    const existing = this.readMovie.get(id);
    const stored = existing && JSON.parse(existing.data);
    const ref = stored?.providers?.find(p => p.id === providerKey.provider);
    const detail = await getProviderDetails(providerKey.provider, {
      externalId: providerKey.externalId, type: 'series', pageUrl: ref?.pageUrl,
    });
    if (!detail) throw new Error('Series metadata unavailable.');
    // If provider resolved an IMDb ID and has no episodes yet, we can enrich from Cinemeta too.
    // The same lookup also supplies the TMDB id when episodes exist but the
    // provider page never exposed one; without it TMDB-keyed sources and the
    // FMHY engine cannot resolve any episode of this series.
    let videos = detail.episodes || [];
    let metaTitle = null;
    const metaImdb = imdbId(detail.imdbId) ? detail.imdbId : imdbId(stored?.imdbId) ? stored.imdbId : null;
    if (metaImdb && (!videos.length || (!detail.tmdbId && !stored?.tmdbId))) {
      const cm = await fetchResource(`${CINEMETA}/meta/series/${metaImdb}.json`).catch(() => null);
      metaTitle = cm?.meta ? toTitle(cm.meta, 'series') : null;
      if (!videos.length && Array.isArray(cm?.meta?.videos)) {
        videos = cm.meta.videos
          .filter(v => !v?.id || String(v.id).startsWith(`${metaImdb}:`))
          .map(({ id: _cmId, ...rest }) => rest);
      }
    }
    const title = this.store({
      ...(stored || {}),
      id,
      type: 'series',
      title: detail.title || stored?.title || providerKey.externalId,
      year: detail.year || metaTitle?.year || stored?.year || '',
      imdbId: imdbId(detail.imdbId) ? detail.imdbId : (stored?.imdbId || null),
      tmdbId: detail.tmdbId || metaTitle?.tmdbId || stored?.tmdbId || null,
      poster: httpsUrl(detail.poster) || metaTitle?.poster || stored?.poster || '',
      backdrop: httpsUrl(detail.backdrop) || metaTitle?.backdrop || stored?.backdrop || '',
      logo: httpsUrl(detail.logo) || metaTitle?.logo || stored?.logo || '',
      description: detail.overview || metaTitle?.description || stored?.description || '',
      runtime: detail.runtime || metaTitle?.runtime || stored?.runtime || '',
      genres: detail.genres?.length ? detail.genres : (metaTitle?.genres?.length ? metaTitle.genres : (stored?.genres || [])),
      rating: detail.rating || metaTitle?.rating || stored?.rating || null,
      providers: mergeProviders(stored?.providers, [{
        id: providerKey.provider,
        name: getProvider(providerKey.provider)?.name || providerKey.provider,
        domain: getProvider(providerKey.provider)?.domains?.[0] || '',
        externalId: providerKey.externalId,
        pageUrl: httpsUrl(detail.pageUrl) || ref?.pageUrl || '',
        maxQuality: detail.maxQuality || ref?.maxQuality || '',
      }]),
      maxQuality: pickHigherQuality(stored?.maxQuality, detail.maxQuality),
    });
    const episodes = videos.length ? normalizeEpisodes(id, videos) : cachedEpisodes;
    return { title, episodes };
  }

  async cinemetaSeries(id) {
    const { meta } = await fetchResource(`${CINEMETA}/meta/series/${id}.json`);
    const title = toTitle(meta, 'series');
    if (!title || title.id !== id) throw new Error('Series metadata did not match.');
    return { title: this.store(title), episodes: normalizeEpisodes(id, meta.videos) };
  }

  persistCatalogMerges(toPersist, relinks) {
    if (!toPersist.size) return;
    this.db.exec('BEGIN');
    try {
      const persistedIds = new Set();
      for (const entry of toPersist.values()) {
        const known = this.readMovie.get(entry.id);
        if (known && JSON.parse(known.data).excluded) continue;
        this.store(entry);
        persistedIds.add(entry.id);
      }
      for (const [canonicalId, provider, itemType, externalId] of relinks) {
        if (persistedIds.has(canonicalId)) {
          this.relinkProviderCanonical.run(canonicalId, provider, itemType, externalId);
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // An alias record retired from search may still own watchlist and progress
  // rows from before it merged into its IMDb-backed canonical record.
  moveAliasReferences(fromId, toId) {
    if (!parseProviderTitleId(fromId) || !imdbId(toId)) return;
    // Keep library identity stable if a later search suggests a different match.
    toId = this.readLibraryAlias.get(fromId)?.canonical_id ?? toId;
    const prefixStart = `${fromId}:`;
    const prefixEnd = `${fromId}:\uffff`;
    this.db.exec('BEGIN');
    try {
      this.writeLibraryAlias.run(fromId, toId);
      this.copyAliasEpisodes(fromId, toId);
      const saved = this.aliasSaved.get(fromId);
      if (saved) {
        const existing = this.aliasSaved.get(toId);
        if (!existing || saved.changed > existing.changed) this.addSaved.run(toId, saved.changed);
        this.clearTitle.run(fromId);
      }
      for (const row of this.aliasUserSaved.all(fromId)) {
        const existing = this.aliasUserSavedOne.get(row.user_id, toId);
        if (!existing || row.changed > existing.changed) this.addUserSaved.run(row.user_id, toId, row.changed);
        this.clearUserTitle.run(row.user_id, fromId);
      }
      for (const row of this.aliasPositions.all(fromId, prefixStart, prefixEnd)) {
        const nextId = row.id === fromId ? toId : `${toId}${row.id.slice(fromId.length)}`;
        const existing = this.aliasPositionOne.get(nextId);
        if (!existing || row.changed > existing.changed) this.writePosition.run(nextId, row.seconds, row.duration, row.changed);
        this.deletePosition.run(row.id);
      }
      for (const row of this.aliasUserPositions.all(fromId, prefixStart, prefixEnd)) {
        const nextId = row.id === fromId ? toId : `${toId}${row.id.slice(fromId.length)}`;
        const existing = this.aliasUserPositionOne.get(row.user_id, nextId);
        if (!existing || row.changed > existing.changed) {
          this.writeUserPosition.run(row.user_id, nextId, row.seconds, row.duration, row.changed);
        }
        this.deleteUserPosition.run(row.user_id, row.id);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // Library identity is separate from provider routing, which still uses the
  // original title and episode IDs until the provider verifies a match.
  libraryKey(key) {
    const id = playbackKey(key)?.id;
    if (!id || !parseProviderTitleId(id)) return key;
    const alias = this.readLibraryAlias.get(id);
    return alias ? `${alias.canonical_id}${key.slice(id.length)}` : key;
  }

  copyAliasEpisodes(fromId, toId) {
    const alias = this.readCache.get(`series:${fromId}`);
    const canonical = this.readMovie.get(toId);
    if (!alias || !canonical) return;
    const key = `series:${toId}`;
    const existing = this.readCache.get(key);
    if (existing && JSON.parse(existing.data).episodes?.length) return;
    const { episodes } = JSON.parse(alias.data);
    if (!Array.isArray(episodes) || !episodes.length) return;
    this.writeCache.run(key, alias.refreshed, JSON.stringify({
      title: JSON.parse(canonical.data),
      episodes: episodes.map(episode => ({ ...episode, key: `${toId}${episode.key.slice(fromId.length)}` })),
    }));
  }

  overlayStoredTitle(title) {
    if (!title?.id) return title;
    const storedRow = this.readMovie.get(title.id);
    if (!storedRow) return title;
    const stored = JSON.parse(storedRow.data);
    return mergeCatalogItem(title, {
      tmdbId: validTmdbId(stored.tmdbId),
      imdbId: imdbId(stored.imdbId) ? stored.imdbId : null,
      providers: stored.providers || [],
      maxQuality: stored.maxQuality || '',
    }, { allowTmdb: tmdbTransferAllowed(title, stored, true) });
  }

  async series(id) {
    const cacheKey = `series:${id}`;
    const now = Date.now();
    const retryAt = this.seriesRetryAt.get(cacheKey);
    const cachedRow = this.readCache.get(cacheKey);
    const cachedData = cachedRow ? JSON.parse(cachedRow.data) : null;
    if (retryAt > now && cachedData) {
      return { ...cachedData, title: this.overlayStoredTitle(cachedData.title), stale: true, retryAt };
    }
    const providerKey = parseProviderTitleId(id);
    const enrichRetryAt = this.seriesEnrichRetryAt.get(id) || 0;
    const needsTmdbEnrich = Boolean(providerKey && cachedData?.title && !cachedData.title.tmdbId && enrichRetryAt <= now);
    const force = this.seriesRefreshDue(cacheKey, now) || needsTmdbEnrich;
    let refreshed = false;
    const result = await this.cached(cacheKey, 6 * 3_600_000, () => {
      refreshed = true;
      return providerKey
        ? this.providerSeries(id, providerKey, { cachedEpisodes: cachedData?.episodes || [] })
        : this.cinemetaSeries(id);
    }, force);
    if (providerKey) {
      if (result.items?.title?.tmdbId) this.seriesEnrichRetryAt.delete(id);
      else if (refreshed) this.seriesEnrichRetryAt.set(id, Date.now() + MOVIE_META_RETRY_MS);
    }
    const nextRetryAt = result.stale ? Date.now() + 60_000 : null;
    if (result.stale) this.seriesRetryAt.set(cacheKey, nextRetryAt);
    else this.seriesRetryAt.delete(cacheKey);
    const libraryId = this.libraryKey(id);
    if (libraryId !== id) this.copyAliasEpisodes(id, libraryId);
    return { ...result.items, title: this.overlayStoredTitle(result.items?.title), stale: result.stale, retryAt: nextRetryAt };
  }

  // Some Cinemeta series records (e.g. tt10709628) omit moviedb_id, leaving
  // every TMDB-keyed source unused. Check already-ingested provider_item rows
  // first, then confirm an exact IMDb match via custom adapter details.
  async enrichMissingTmdb(title, { signal } = {}) {
    if (!title || validTmdbId(title.tmdbId)) return title;
    const wantedImdb = imdbId(title.id) ? title.id : imdbId(title.imdbId) ? title.imdbId : null;
    if (!wantedImdb || !title.title) return title;
    const mediaType = title.type === 'series' ? 'series' : 'movie';

    const localRows = this.findProviderItemsByCanonical.all(wantedImdb);
    for (const row of localRows) {
      let data = null;
      try { data = JSON.parse(row.data); } catch { continue; }
      const tmdb = validTmdbId(data?.tmdbId);
      if (!tmdb || data?.imdbId !== wantedImdb) continue;
      const adapter = getProvider(row.provider);
      const stored = this.store({
        ...title,
        id: title.id,
        tmdbId: tmdb,
        providers: mergeProviders(title.providers, [{
          id: row.provider,
          name: adapter?.name || row.provider,
          domain: adapter?.domains?.[0] || '',
          externalId: row.external_id,
          pageUrl: httpsUrl(row.page_url),
          maxQuality: data?.maxQuality || adapter?.maxQuality || '',
        }]),
        maxQuality: pickHigherQuality(title.maxQuality, data?.maxQuality || adapter?.maxQuality || ''),
      });
      this.seriesEnrichRetryAt.delete(wantedImdb);
      return stored;
    }

    const now = Date.now();
    if ((this.seriesEnrichRetryAt.get(wantedImdb) || 0) > now) return title;
    const timeout = AbortSignal.timeout(4500);
    const combined = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, timeout])
      : (signal || timeout);

    let searchRes;
    try {
      searchRes = await searchProviders(title.title, {
        type: mediaType, source: 'all', page: 1, signal: combined,
      });
    } catch {
      if (!signal?.aborted) this.seriesEnrichRetryAt.set(wantedImdb, Date.now() + MOVIE_META_RETRY_MS);
      return title;
    }
    if (signal?.aborted) return title;

    const byProvider = new Map();
    for (const item of searchRes?.items || []) {
      if (!item?.provider || !item?.externalId) continue;
      if (imdbId(item.imdbId) && item.imdbId !== wantedImdb) continue;
      const list = byProvider.get(item.provider) || [];
      list.push(item);
      byProvider.set(item.provider, list);
    }
    const candidates = [...byProvider.values()]
      .map(items => pickProviderMatch(items, { title: title.title, year: title.year, imdbId: wantedImdb }))
      .filter(Boolean)
      .sort((a, b) => (Number(b.imdbId === wantedImdb) - Number(a.imdbId === wantedImdb))
        || (Number(Boolean(validTmdbId(b.tmdbId))) - Number(Boolean(validTmdbId(a.tmdbId)))))
      .slice(0, 4);

    if (!candidates.length) {
      if (!signal?.aborted) this.seriesEnrichRetryAt.set(wantedImdb, Date.now() + MOVIE_META_RETRY_MS);
      return title;
    }

    const detailTimeout = AbortSignal.timeout(3500);
    const detailSignal = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, detailTimeout])
      : (signal || detailTimeout);
    const settledDetails = await Promise.allSettled(candidates.map(candidate =>
      getProviderDetails(candidate.provider, {
        externalId: candidate.externalId,
        type: mediaType,
        pageUrl: candidate.pageUrl,
        signal: detailSignal,
      }).then(detail => ({ candidate, detail }))
    ));
    if (signal?.aborted) return title;

    let tmdbId = null;
    const matchedProviders = [];
    let bestDetail = null;
    for (const res of settledDetails) {
      if (res.status !== 'fulfilled' || !res.value.detail) continue;
      const { candidate, detail } = res.value;
      const candidateTmdb = validTmdbId(detail.tmdbId) || validTmdbId(candidate.tmdbId);
      if (detail.imdbId !== wantedImdb || !candidateTmdb) continue;
      if (!tmdbId) {
        tmdbId = candidateTmdb;
        bestDetail = detail;
      }
      const adapter = getProvider(candidate.provider);
      matchedProviders.push({
        id: candidate.provider,
        name: adapter?.name || candidate.provider,
        domain: adapter?.domains?.[0] || '',
        externalId: candidate.externalId,
        pageUrl: httpsUrl(detail.pageUrl) || httpsUrl(candidate.pageUrl),
        maxQuality: detail.maxQuality || candidate.maxQuality || adapter?.maxQuality || '',
      });
    }

    if (!tmdbId) {
      if (!signal?.aborted) this.seriesEnrichRetryAt.set(wantedImdb, Date.now() + MOVIE_META_RETRY_MS);
      return title;
    }

    const stored = this.store({
      ...title,
      id: title.id,
      tmdbId,
      year: title.year || bestDetail?.year || '',
      poster: title.poster || httpsUrl(bestDetail?.poster) || '',
      backdrop: title.backdrop || httpsUrl(bestDetail?.backdrop) || '',
      logo: title.logo || httpsUrl(bestDetail?.logo) || '',
      description: title.description || bestDetail?.overview || '',
      runtime: title.runtime || bestDetail?.runtime || '',
      genres: title.genres?.length ? title.genres : (bestDetail?.genres || []),
      rating: title.rating || bestDetail?.rating || null,
      providers: mergeProviders(title.providers, matchedProviders),
      maxQuality: matchedProviders.reduce((acc, entry) => pickHigherQuality(acc, entry.maxQuality), title.maxQuality || ''),
    });
    this.seriesEnrichRetryAt.delete(wantedImdb);
    return stored;
  }

  async seriesDetails(id, userId = null) {
    const { title, episodes, stale, retryAt } = await this.series(id);
    const now = Date.now();
    const libraryId = this.libraryKey(id);
    const positions = (userId
      ? this.seriesUserPositions.all(userId, `${libraryId}:*`)
      : this.seriesPositions.all(`${libraryId}:*`))
      .map(position => libraryId === id ? position : { ...position, id: `${id}${position.id.slice(libraryId.length)}` });
    const byId = new Map(positions.map(position => [position.id, position]));
    const latest = positions.find(position => episodes.some(episode => episode.key === position.id && released(episode, now)));
    const last = latest && episodes.find(episode => episode.key === latest.id);
    const suggested = last
      ? (watched(latest) ? nextEpisode(episodes, last, now) ?? last : last)
      : episodes.find(episode => released(episode, now));
    let nextRefreshAt = nextReleaseAt(episodes, now);
    for (const { aired } of episodes) {
      if (Number.isFinite(aired) && aired > now && (nextRefreshAt == null || aired < nextRefreshAt)) {
        nextRefreshAt = aired;
      }
    }
    return {
      title, suggestedKey: suggested?.key, nextRefreshAt, stale, retryAt,
      episodes: episodes.map(episode => ({
        ...episode, playable: released(episode, now), watched: watched(byId.get(episode.key)),
        position: byId.get(episode.key) ?? null,
      })),
    };
  }

  async playback(key) {
    const requested = playbackKey(key);
    if (!requested) throw new Error('Invalid title or episode.');
    if (requested.type === 'movie') {
      const title = await this.movie(requested.id);
      return { title, providerRefs: title.providers || [] };
    }
    const { title, episodes } = await this.series(requested.id);
    const episode = episodes.find(item => item.key === key);
    if (!episode || !released(episode)) throw new Error('Episode unavailable.');
    return { title, episode, episodes, next: nextEpisode(episodes, episode), providerRefs: title.providers || [] };
  }

  probes() {
    return new Map(this.sourceProbes.all().map(entry => [entry.domain, entry]));
  }

  // Before sign-in this device stored one unscoped watchlist and progress set.
  // The first account to sign in on an upgraded database inherits that data once,
  // so no existing viewer loses their library, and later accounts start empty.
  claimLegacyProfile(userId) {
    if (!userId) return false;
    if (this.readProfileMigration.get('legacyProfileClaimed')) return false;
    this.db.exec('BEGIN');
    try {
      this.copyLegacySaved.run(userId);
      this.copyLegacyPositions.run(userId);
      this.writeProfileMigration.run('legacyProfileClaimed', new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return true;
  }

  library(userId = null) {
    const saved = userId ? this.readUserSaved.all(userId) : this.readSaved.all();
    // Read in full rather than through an iterator: the statement is prepared once
    // for the life of the catalog, and an iterator left half-consumed would keep it
    // busy for the next call.
    const recent = userId ? this.readUserRecent.all(userId) : this.readRecent.all();
    const entries = [];
    for (const row of recent) {
      const media = JSON.parse(row.data);
      if (row.id === media.id) {
        if (row.seconds < row.duration - 30) entries.push({ ...media, seconds: row.seconds, duration: row.duration });
      } else {
        const cache = this.readCache.get(`series:${media.id}`);
        if (!cache) continue;
        const { episodes } = JSON.parse(cache.data);
        const current = episodes.find(item => item.key === row.id);
        if (!current || !released(current)) continue;
        const finished = watched(row);
        const target = finished ? nextEpisode(episodes, current) : current;
        if (target) entries.push({
          ...media, seconds: finished ? 0 : row.seconds, duration: finished ? 0 : row.duration,
          resumeEpisode: target,
        });
      }
      if (entries.length >= 24) break;
    }
    return {
      saved: saved.map(row => {
        const title = JSON.parse(row.data);
        const aliasIds = this.readLibraryAliases.all(title.id).map(alias => alias.id);
        return aliasIds.length ? { ...title, aliasIds } : title;
      }),
      recent: entries,
    };
  }

  save(id, enabled, userId = null) {
    id = this.libraryKey(id);
    if (!this.readMovie.get(id)) throw new Error('Movie is missing from the local catalog.');
    if (userId) {
      if (enabled) this.addUserSaved.run(userId, id, Date.now());
      else this.clearUserTitle.run(userId, id);
    } else if (enabled) this.addSaved.run(id, Date.now());
    else this.clearTitle.run(id);
    return this.library(userId);
  }

  async movieDetails(id, userId = null) {
    const title = await this.movie(id);
    const position = this.position(id, userId);
    return { title, position, watched: watched(position) };
  }

  position(id, userId = null) {
    id = this.libraryKey(id);
    return (userId ? this.selectUserPosition.get(userId, id) : this.selectPosition.get(id)) ?? null;
  }

  progress(id, seconds, duration, userId = null) {
    if (Number.isFinite(duration) && duration > 0 && Number.isFinite(seconds) && seconds >= 0 && seconds <= duration) {
      id = this.libraryKey(id);
      if (userId) this.writeUserPosition.run(userId, id, seconds, duration, Date.now());
      else this.writePosition.run(id, seconds, duration, Date.now());
    }
  }

  clearPosition(id, userId = null) {
    id = this.libraryKey(id);
    if (titleId(id)) {
      if (userId) this.deleteUserTitlePositions.run(userId, id, `${id}:*`);
      else this.deleteTitlePositions.run(id, `${id}:*`);
    } else if (playbackKey(id)) {
      if (userId) this.deleteUserPosition.run(userId, id);
      else this.deletePosition.run(id);
    }
    return this.library(userId);
  }

  markWatched(key, isWatched = true, userId = null) {
    key = this.libraryKey(key);
    const parsed = playbackKey(key);
    if (!parsed) throw new Error('Invalid title or episode.');
    if (!isWatched) {
      if (userId) this.deleteUserPosition.run(userId, key);
      else this.deletePosition.run(key);
    } else {
      const existing = this.position(key, userId);
      const duration = existing?.duration > 0 ? existing.duration : (parsed.type === 'series' ? 2700 : 3600);
      if (userId) this.writeUserPosition.run(userId, key, duration, duration, Date.now());
      else this.writePosition.run(key, duration, duration, Date.now());
    }
    return this.library(userId);
  }
}
