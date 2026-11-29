import { DatabaseSync } from 'node:sqlite';
import { FmhyDirectory } from './fmhy-directory.mjs';
import { imdbId, titleId, parseProviderTitleId, normalizeEpisodes, playbackKey, nextEpisode, released, watched } from './episodes.mjs';
import { getProviders, getProvider, browseProvider, searchProviders, getProviderDetails } from './providers/registry.mjs';

const CINEMETA = 'https://v3-cinemeta.strem.io';
const QUALITY_RANK = { '4K': 4, '2160p': 4, '1440p': 3, '1080p': 2, '720p': 1 };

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
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function rankSearchResults(items, query) {
  const needle = normTitle(query);
  if (!needle || !Array.isArray(items) || items.length < 2) return items;
  const words = needle.split(' ').filter(Boolean);
  const score = item => {
    const title = normTitle(item.title);
    let pts = 0;
    if (title === needle) pts += 120;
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
    genres: Array.isArray(item.genres) ? item.genres.slice(0, 6) : [],
    rating: Number(item.imdbRating) || null,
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
      CREATE TABLE IF NOT EXISTS position (id TEXT PRIMARY KEY, seconds REAL NOT NULL, duration REAL NOT NULL, changed INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS position_changed ON position (changed DESC);
      CREATE TABLE IF NOT EXISTS source_probe (domain TEXT PRIMARY KEY, checked INTEGER NOT NULL, family TEXT);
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
    `);
    this.pending = new Map();
    this.readCache = this.db.prepare('SELECT data, refreshed FROM cache WHERE key = ?');
    this.writeCache = this.db.prepare('INSERT OR REPLACE INTO cache VALUES (?, ?, ?)');
    this.sources = new FmhyDirectory(this.readCache, this.writeCache);
    this.sourceProbes = this.db.prepare('SELECT domain, checked, family FROM source_probe');
    this.saveProbe = this.db.prepare('INSERT OR REPLACE INTO source_probe VALUES (?, ?, ?)');
    this.upsertMovie = this.db.prepare('INSERT OR REPLACE INTO movie VALUES (?, ?, ?)');
    this.readMovie = this.db.prepare('SELECT data FROM movie WHERE id = ?');
    this.seriesPositions = this.db.prepare('SELECT id, seconds, duration FROM position WHERE id GLOB ? ORDER BY changed DESC, rowid DESC');
    this.upsertProviderItem = this.db.prepare('INSERT OR REPLACE INTO provider_item VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    this.findProviderByKey = this.db.prepare('SELECT canonical_id FROM provider_item WHERE provider = ? AND type = ? AND external_id = ?');
    this.findCanonicalByNorm = this.db.prepare(`
      SELECT canonical_id FROM provider_item WHERE norm_title = ? AND type = ? AND (year = ? OR year = '' OR ? = '')
      ORDER BY CASE WHEN canonical_id LIKE 'tt%' THEN 0 ELSE 1 END LIMIT 1
    `);
    this.findMovieByTitle = this.db.prepare(`
      SELECT id, data FROM movie WHERE lower(title) = lower(?) AND coalesce(json_extract(data, '$.type'), 'movie') = ?
      ORDER BY CASE WHEN id LIKE 'tt%' THEN 0 ELSE 1 END LIMIT 5
    `);
    this.readSettingStmt = this.db.prepare('SELECT value FROM setting WHERE key = ?');
    this.writeSettingStmt = this.db.prepare('INSERT OR REPLACE INTO setting VALUES (?, ?)');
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
          key LIKE 'series:%' AND EXISTS (
            SELECT 1 FROM position
            WHERE substr(position.id, 1, instr(position.id || ':', ':') - 1) = substr(cache.key, 8)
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
      return { items: JSON.parse(cached.data), refreshed: cached.refreshed, stale: true };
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
    return movie;
  }

  ingestProviderItem(item) {
    if (!item || !item.provider || !item.externalId || !item.title) return null;
    const type = item.type === 'series' ? 'series' : 'movie';
    const year = String(item.year || '').slice(0, 4);
    const norm = normTitle(item.title);
    const adapter = getProvider(item.provider);

    let canonicalId = imdbId(item.imdbId) ? item.imdbId : null;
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
    if (!canonicalId && norm) {
      const byNorm = this.findCanonicalByNorm.get(norm, type, year, year);
      if (byNorm && titleId(byNorm.canonical_id)) canonicalId = byNorm.canonical_id;
    }
    if (!canonicalId) {
      const candidate = `src~${item.provider}~${item.externalId}`;
      canonicalId = titleId(candidate) ? candidate : null;
    }
    if (!canonicalId) return null;

    const providerEntry = {
      id: item.provider,
      name: adapter?.name || item.provider,
      domain: adapter?.domains?.[0] || '',
      externalId: item.externalId,
      pageUrl: httpsUrl(item.pageUrl),
      maxQuality: item.maxQuality || adapter?.maxQuality || '',
    };

    const stored = this.store({
      id: canonicalId,
      type,
      title: item.title,
      year,
      tmdbId: Number.isSafeInteger(item.tmdbId) && item.tmdbId > 0 ? item.tmdbId : null,
      poster: httpsUrl(item.poster),
      backdrop: httpsUrl(item.backdrop),
      logo: httpsUrl(item.logo),
      description: item.overview || '',
      runtime: item.runtime || '',
      genres: Array.isArray(item.genres) ? item.genres.slice(0, 6) : [],
      rating: Number(item.rating) || null,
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

  browse(section, query = '', offset = 0, type = 'movie') {
    const now = new Date();
    const currentYear = now.getFullYear();
    const path = section === 'new'
      ? `year/genre=${currentYear}&skip=${offset}`
      : `top/${query ? `search=${encodeURIComponent(query)}&` : ''}skip=${offset}`;
    const cacheKey = type === 'movie' ? `browse:${path}` : `browse:series:${path}`;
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
          const title = toTitle(item, type);
          if (title) titles.set(title.id, this.store(title));
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      return [...titles.values()];
    }).catch(error => {
      if (!query || offset) throw error;
      const rows = this.db.prepare(`
        SELECT data FROM movie WHERE instr(lower(title), lower(?)) > 0
        AND coalesce(json_extract(data, '$.type'), 'movie') = ? ORDER BY title LIMIT 100
      `).all(query, type);
      if (!rows.length) throw error;
      return { items: rows.map(row => JSON.parse(row.data)), stale: true };
    });
  }

  async browseCatalog({ section = 'popular', query = '', offset = 0, page = 1, type = 'movie', source = 'all' } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeOffset = Math.max(0, Number(offset) || 0);
    const trimmed = String(query || '').trim();

    if (source === 'cinemeta') {
      const res = await this.browse(section, trimmed, safeOffset, type);
      return {
        items: res.items,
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
      const cacheKey = `prov:${source}:${type}:${section}:${trimmed || '_'}:p${safePage}`;
      let blockedReason = null;
      try {
        const cachedRes = await this.cached(cacheKey, trimmed ? 15 * 60_000 : 2 * 3_600_000, async () => {
          const res = trimmed
            ? await searchProviders(trimmed, { type, source, page: safePage, signal: AbortSignal.timeout(7500) })
            : await browseProvider(source, { type, section, page: safePage, signal: AbortSignal.timeout(7500) });
          if (res.blocked) {
            blockedReason = res.blocked;
            throw new Error(`Provider blocked: ${res.blocked}`);
          }
          const stored = this.ingestProviderItems(res.items || []);
          if (!trimmed && !stored.length) throw new Error('Provider returned empty catalog');
          return {
            items: stored,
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
          providerStatus: { [source]: payload.items?.length ? (cachedRes.stale ? 'cached' : 'ok') : 'empty' },
        };
      } catch {
        return {
          items: [],
          stale: false,
          hasMore: false,
          nextPage: null,
          nextOffset: safeOffset,
          providerStatus: { [source]: blockedReason || 'error' },
        };
      }
    }

    // Unified "all" mode: fan out across Cinemeta + custom direct providers in parallel!
    const providerStatus = {};
    const tasks = [
      this.browse(section, trimmed, safeOffset, type).then(res => {
        providerStatus.cinemeta = res.stale ? 'cached' : 'ok';
        return { items: res.items, hasMore: !res.stale && res.items.length >= 20, stale: Boolean(res.stale), offsetDelta: res.items.length };
      }).catch(() => {
        providerStatus.cinemeta = 'error';
        return { items: [], hasMore: false, stale: false, offsetDelta: 0 };
      }),
    ];

    const fanoutProviders = trimmed ? ['cno', 'play4u', 'bingebang', 'flicx'] : ['cno', 'play4u'];
    for (const pid of fanoutProviders) {
      const pKey = `prov:${pid}:${type}:${section}:${trimmed || '_'}:p${safePage}`;
      tasks.push(
        this.cached(pKey, trimmed ? 15 * 60_000 : 2 * 3_600_000, async () => {
          const res = trimmed
            ? await searchProviders(trimmed, { type, source: pid, page: safePage, signal: AbortSignal.timeout(6000) })
            : await browseProvider(pid, { type, section, page: safePage, signal: AbortSignal.timeout(6000) });
          if (res.blocked) throw new Error(`Provider blocked: ${res.blocked}`);
          const stored = this.ingestProviderItems(res.items || []);
          if (!trimmed && !stored.length) throw new Error('Provider returned empty catalog');
          return {
            items: stored,
            hasMore: Boolean(res.hasMore),
          };
        }).then(r => {
          const p = r.items;
          providerStatus[pid] = p.items?.length ? (r.stale ? 'cached' : 'ok') : 'empty';
          return { items: p.items || [], hasMore: Boolean(p.hasMore), stale: Boolean(r.stale), offsetDelta: 0 };
        }).catch(() => {
          providerStatus[pid] = 'error';
          return { items: [], hasMore: false, stale: false, offsetDelta: 0 };
        })
      );
    }

    const settled = await Promise.all(tasks);
    const merged = new Map();
    const byNormKey = new Map();
    for (const part of settled) {
      for (const item of part.items) {
        const nk = `${normTitle(item.title)}::${item.year || ''}`;
        if (merged.has(item.id)) {
          const prev = merged.get(item.id);
          merged.set(item.id, {
            ...prev,
            providers: mergeProviders(prev.providers, item.providers),
            maxQuality: pickHigherQuality(prev.maxQuality, item.maxQuality),
          });
          continue;
        }
        // Prefer IMDb-backed record over src~ duplicate for same title+year
        const existingId = byNormKey.get(nk);
        if (existingId && merged.has(existingId)) {
          const prev = merged.get(existingId);
          if (imdbId(item.id) && !imdbId(existingId)) {
            merged.delete(existingId);
            merged.set(item.id, {
              ...item,
              providers: mergeProviders(prev.providers, item.providers),
              maxQuality: pickHigherQuality(prev.maxQuality, item.maxQuality),
            });
            byNormKey.set(nk, item.id);
          } else {
            merged.set(existingId, {
              ...prev,
              providers: mergeProviders(prev.providers, item.providers),
              maxQuality: pickHigherQuality(prev.maxQuality, item.maxQuality),
            });
          }
          continue;
        }
        merged.set(item.id, item);
        if (normTitle(item.title)) byNormKey.set(nk, item.id);
      }
    }

    let items = [...merged.values()];
    if (!items.length && trimmed && safeOffset === 0) {
      const rows = this.db.prepare(`
        SELECT data FROM movie WHERE instr(lower(title), lower(?)) > 0
        AND coalesce(json_extract(data, '$.type'), 'movie') = ? ORDER BY title LIMIT 100
      `).all(trimmed, type);
      items = rows.map(row => JSON.parse(row.data));
    }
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
        return this.store({
          ...(stored || {}),
          id,
          type: 'movie',
          title: detail.title || stored?.title || providerKey.externalId,
          year: detail.year || stored?.year || '',
          imdbId: imdbId(detail.imdbId) ? detail.imdbId : (stored?.imdbId || null),
          tmdbId: detail.tmdbId || stored?.tmdbId || null,
          poster: httpsUrl(detail.poster) || stored?.poster || '',
          backdrop: httpsUrl(detail.backdrop) || stored?.backdrop || '',
          logo: httpsUrl(detail.logo) || stored?.logo || '',
          description: detail.overview || stored?.description || '',
          runtime: detail.runtime || stored?.runtime || '',
          genres: detail.genres?.length ? detail.genres : (stored?.genres || []),
          rating: detail.rating || stored?.rating || null,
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
      if (stored) return stored;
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

  series(id) {
    return this.cached(`series:${id}`, 6 * 3_600_000, async () => {
      const providerKey = parseProviderTitleId(id);
      if (providerKey) {
        const existing = this.readMovie.get(id);
        const stored = existing && JSON.parse(existing.data);
        const ref = stored?.providers?.find(p => p.id === providerKey.provider);
        const detail = await getProviderDetails(providerKey.provider, {
          externalId: providerKey.externalId, type: 'series', pageUrl: ref?.pageUrl,
        });
        if (!detail) throw new Error('Series metadata unavailable.');
        // If provider resolved an IMDb ID and has no episodes yet, we can enrich from Cinemeta too.
        let videos = detail.episodes || [];
        if (!videos.length && imdbId(detail.imdbId)) {
          const cm = await fetchResource(`${CINEMETA}/meta/series/${detail.imdbId}.json`).catch(() => null);
          if (Array.isArray(cm?.meta?.videos)) {
            videos = cm.meta.videos
              .filter(v => !v?.id || String(v.id).startsWith(`${detail.imdbId}:`))
              .map(({ id: _cmId, ...rest }) => rest);
          }
        }
        const title = this.store({
          ...(stored || {}),
          id,
          type: 'series',
          title: detail.title || stored?.title || providerKey.externalId,
          year: detail.year || stored?.year || '',
          imdbId: imdbId(detail.imdbId) ? detail.imdbId : (stored?.imdbId || null),
          tmdbId: detail.tmdbId || stored?.tmdbId || null,
          poster: httpsUrl(detail.poster) || stored?.poster || '',
          backdrop: httpsUrl(detail.backdrop) || stored?.backdrop || '',
          logo: httpsUrl(detail.logo) || stored?.logo || '',
          description: detail.overview || stored?.description || '',
          runtime: detail.runtime || stored?.runtime || '',
          genres: detail.genres?.length ? detail.genres : (stored?.genres || []),
          rating: detail.rating || stored?.rating || null,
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
        return { title, episodes: normalizeEpisodes(id, videos) };
      }

      const { meta } = await fetchResource(`${CINEMETA}/meta/series/${id}.json`);
      const title = toTitle(meta, 'series');
      if (!title || title.id !== id) throw new Error('Series metadata did not match.');
      return { title: this.store(title), episodes: normalizeEpisodes(id, meta.videos) };
    }).then(result => result.items);
  }

  async seriesDetails(id) {
    const { title, episodes } = await this.series(id);
    const positions = this.seriesPositions.all(`${id}:*`);
    const byId = new Map(positions.map(position => [position.id, position]));
    const latest = positions.find(position => episodes.some(episode => episode.key === position.id && released(episode)));
    const last = latest && episodes.find(episode => episode.key === latest.id);
    const suggested = last
      ? (watched(latest) ? nextEpisode(episodes, last) ?? last : last)
      : episodes.find(episode => released(episode));
    return {
      title, suggestedKey: suggested?.key,
      episodes: episodes.map(episode => ({
        ...episode, playable: released(episode), watched: watched(byId.get(episode.key)),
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

  library() {
    const saved = this.db.prepare('SELECT movie.data FROM saved JOIN movie USING (id) ORDER BY saved.changed DESC').all();
    const recent = this.db.prepare(`
      WITH latest AS (
        SELECT id, seconds, duration, changed, substr(id, 1, instr(id || ':', ':') - 1) AS title_id,
          row_number() OVER (PARTITION BY substr(id, 1, instr(id || ':', ':') - 1) ORDER BY changed DESC, rowid DESC) AS visit
        FROM position WHERE seconds >= 10
      )
      SELECT movie.data, latest.* FROM latest JOIN movie ON movie.id = latest.title_id
      WHERE visit = 1 ORDER BY changed DESC
    `).iterate();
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
      saved: saved.map(row => JSON.parse(row.data)),
      recent: entries,
    };
  }

  save(id, enabled) {
    if (!this.readMovie.get(id)) throw new Error('Movie is missing from the local catalog.');
    if (enabled) this.db.prepare('INSERT OR REPLACE INTO saved VALUES (?, ?)').run(id, Date.now());
    else this.db.prepare('DELETE FROM saved WHERE id = ?').run(id);
    return this.library();
  }

  async movieDetails(id) {
    const title = await this.movie(id);
    const position = this.position(id);
    return { title, position, watched: watched(position) };
  }

  position(id) {
    return this.db.prepare('SELECT seconds, duration FROM position WHERE id = ?').get(id) ?? null;
  }

  progress(id, seconds, duration) {
    if (Number.isFinite(duration) && duration > 0 && Number.isFinite(seconds) && seconds >= 0 && seconds <= duration) {
      this.db.prepare('INSERT OR REPLACE INTO position VALUES (?, ?, ?, ?)').run(id, seconds, duration, Date.now());
    }
  }

  clearPosition(id) {
    if (titleId(id)) {
      this.db.prepare('DELETE FROM position WHERE id = ? OR id GLOB ?').run(id, `${id}:*`);
    } else if (playbackKey(id)) {
      this.db.prepare('DELETE FROM position WHERE id = ?').run(id);
    }
    return this.library();
  }

  markWatched(key, isWatched = true) {
    const parsed = playbackKey(key);
    if (!parsed) throw new Error('Invalid title or episode.');
    if (!isWatched) {
      this.db.prepare('DELETE FROM position WHERE id = ?').run(key);
    } else {
      const existing = this.position(key);
      const duration = existing?.duration > 0 ? existing.duration : (parsed.type === 'series' ? 2700 : 3600);
      this.db.prepare('INSERT OR REPLACE INTO position VALUES (?, ?, ?, ?)').run(key, duration, duration, Date.now());
    }
    return this.library();
  }
}
