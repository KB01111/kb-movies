import { DatabaseSync } from 'node:sqlite';
import { FmhyDirectory } from './fmhy-directory.mjs';
import { imdbId, normalizeEpisodes, playbackKey, nextEpisode, released, watched } from './episodes.mjs';

const CINEMETA = 'https://v3-cinemeta.strem.io';

function httpsUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return '';
  try {
    const url = new URL(value);
    return url.username || url.password ? '' : url.href;
  } catch {
    return '';
  }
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
      CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, refreshed INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS saved (id TEXT PRIMARY KEY, changed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS position (id TEXT PRIMARY KEY, seconds REAL NOT NULL, duration REAL NOT NULL, changed INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS position_changed ON position (changed DESC);
      CREATE TABLE IF NOT EXISTS source_probe (domain TEXT PRIMARY KEY, checked INTEGER NOT NULL, family TEXT);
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
      movie = Object.fromEntries(Object.entries(movie).map(([key, value]) => [
        key, value == null || value === '' || (Array.isArray(value) && !value.length) ? existing[key] ?? value : value,
      ]));
    }
    this.upsertMovie.run(movie.id, movie.title, JSON.stringify(movie));
    return movie;
  }

  browse(section, query = '', offset = 0, type = 'movie') {
    const path = section === 'new'
      ? `year/genre=${new Date().getFullYear()}&skip=${offset}`
      : `top/${query ? `search=${encodeURIComponent(query)}&` : ''}skip=${offset}`;
    const cacheKey = type === 'movie' ? `browse:${path}` : `browse:series:${path}`;
    return this.cached(cacheKey, query ? 30 * 60_000 : 6 * 3_600_000, async () => {
      const { metas } = await fetchResource(`${CINEMETA}/catalog/${type}/${path}.json`);
      const titles = new Map();
      this.db.exec('BEGIN');
      try {
        for (const item of metas) {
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

  async movie(id) {
    const existing = this.readMovie.get(id);
    const stored = existing && JSON.parse(existing.data);
    if (stored?.type === 'series') throw new Error('Select an episode to play this series.');
    if (stored?.tmdbId && stored.description) return stored;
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
    if (requested.type === 'movie') return { title: await this.movie(requested.id) };
    const { title, episodes } = await this.series(requested.id);
    const episode = episodes.find(item => item.key === key);
    if (!episode || !released(episode)) throw new Error('Episode unavailable.');
    return { title, episode, episodes, next: nextEpisode(episodes, episode) };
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

  position(id) {
    return this.db.prepare('SELECT seconds, duration FROM position WHERE id = ?').get(id) ?? null;
  }

  progress(id, seconds, duration) {
    if (Number.isFinite(duration) && duration > 0 && Number.isFinite(seconds) && seconds >= 0 && seconds <= duration) {
      this.db.prepare('INSERT OR REPLACE INTO position VALUES (?, ?, ?, ?)').run(id, seconds, duration, Date.now());
    }
  }
}
