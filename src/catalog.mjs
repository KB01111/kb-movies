import { DatabaseSync } from 'node:sqlite';
import { FmhyDirectory } from './fmhy-directory.mjs';

const CINEMETA = 'https://v3-cinemeta.strem.io';
export const imdbId = value => typeof value === 'string' && /^tt\d{7,12}$/.test(value);

function httpsUrl(value) {
  if (typeof value !== 'string' || !value.startsWith('https://')) return '';
  try {
    const url = new URL(value);
    return url.username || url.password ? '' : url.href;
  } catch {
    return '';
  }
}

function toMovie(item) {
  const id = item.imdb_id ?? item.id;
  if (!imdbId(id) || !item.name || item.type !== 'movie') return null;
  const tmdbId = Number(item.moviedb_id);
  return {
    id, title: item.name, year: String(item.year ?? item.releaseInfo ?? '').slice(0, 4),
    tmdbId: Number.isSafeInteger(tmdbId) && tmdbId > 0 ? tmdbId : null,
    poster: httpsUrl(item.poster), backdrop: httpsUrl(item.background),
    description: item.description ?? '', runtime: item.runtime ?? '',
    genres: Array.isArray(item.genres) ? item.genres.slice(0, 6) : [],
    rating: Number(item.imdbRating) || null,
  };
}

async function fetchResource(url, kind = 'json') {
  const response = await fetch(url, { signal: AbortSignal.timeout(9000) });
  if (!response.ok) throw new Error(`Upstream returned ${response.status}`);
  return response[kind]();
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

  browse(section, query = '', offset = 0) {
    const path = section === 'new'
      ? `year/genre=${new Date().getFullYear()}&skip=${offset}`
      : `top/${query ? `search=${encodeURIComponent(query)}&` : ''}skip=${offset}`;
    return this.cached(`browse:${path}`, query ? 30 * 60_000 : 6 * 3_600_000, async () => {
      const { metas } = await fetchResource(`${CINEMETA}/catalog/movie/${path}.json`);
      const movies = new Map();
      this.db.exec('BEGIN');
      try {
        for (const item of metas) {
          const movie = toMovie(item);
          if (movie) movies.set(movie.id, this.store(movie));
        }
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      return [...movies.values()];
    }).catch(error => {
      if (!query || offset) throw error;
      const rows = this.db.prepare('SELECT data FROM movie WHERE instr(lower(title), lower(?)) > 0 ORDER BY title LIMIT 100').all(query);
      if (!rows.length) throw error;
      return { items: rows.map(row => JSON.parse(row.data)), stale: true };
    });
  }

  async movie(id) {
    const existing = this.readMovie.get(id);
    const stored = existing && JSON.parse(existing.data);
    if (stored?.tmdbId && stored.description) return stored;
    try {
      const { meta } = await fetchResource(`${CINEMETA}/meta/movie/${id}.json`);
      const movie = toMovie(meta);
      if (!movie || movie.id !== id) throw new Error('Movie metadata did not match.');
      return this.store(movie);
    } catch (error) {
      if (stored) return stored;
      throw error;
    }
  }

  probes() {
    return new Map(this.sourceProbes.all().map(entry => [entry.domain, entry]));
  }

  library() {
    const saved = this.db.prepare('SELECT movie.data FROM saved JOIN movie USING (id) ORDER BY saved.changed DESC').all();
    const recent = this.db.prepare('SELECT movie.data, seconds, duration FROM position JOIN movie USING (id) WHERE seconds >= 10 AND seconds < duration - 30 ORDER BY position.changed DESC LIMIT 24').all();
    return {
      saved: saved.map(row => JSON.parse(row.data)),
      recent: recent.map(row => ({ ...JSON.parse(row.data), seconds: row.seconds, duration: row.duration })),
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
