import { isIP } from 'node:net';
import { createHash } from 'node:crypto';

export const FMHY_PAGE = 'https://fmhy.net/video#streaming-sites';
const DOCUMENT = 'https://raw.githubusercontent.com/fmhy/edit/main/docs/video.md';
const KEY = 'fmhy-directory-v3';
const REFRESH_MS = 6 * 60 * 60_000;
const RETRY_MS = 15 * 60_000;
const MAX_DOCUMENT_BYTES = 512 * 1024;

const links = /\[([^\]\n]+)\]\(<?(https?:\/\/(?:[^()<>\s]|\([^()\s]*\))+)>?(?:\s+"[^"]*")?\)/gi;
const title = value => value.replace(/[\p{Cf}*_]/gu, '').trim();

function linkUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.port || !url.hostname.includes('.') || isIP(url.hostname) ||
        /\.(localhost|local|internal|lan)$/i.test(url.hostname)) return null;
    return url;
  } catch {
    return null;
  }
}

export function parseDirectory(markdown) {
  let depth = 0;
  let group = 'Streaming Sites';
  let entry = '';
  const sites = new Map();
  const groups = new Set();

  function addEntry() {
    if (!entry || !/^(?:[\p{S}\p{M}\p{Cf}\s*]|↪)*\[/u.test(entry)) return;
    // Ignore descriptive text when looking for the separator so titles containing a dash work.
    const separator = entry.replaceAll(links, match => 'x'.repeat(match.length)).search(/\s+-\s+/);
    const resource = separator === -1 ? entry : entry.slice(0, separator);
    const notes = separator === -1 ? '' : entry.slice(separator).replace(/^\s+-\s+/, '');
    const destinations = [...resource.matchAll(links)].flatMap(match => {
      const url = linkUrl(match[2]);
      return url ? [{ name: title(match[1]), url }] : [];
    });
    const primary = destinations[0];
    if (!primary) return;

    const listing = `${group}:${primary.name.toLowerCase()}`;
    const references = [...notes.matchAll(links)].flatMap(match => {
      const url = linkUrl(match[2]);
      return url ? [{ name: title(match[1]), url: url.href }] : [];
    });
    for (const reference of references) {
      if (/\bmirrors?\b/i.test(reference.name)) {
        destinations.push({ name: primary.name, url: new URL(reference.url), mirrorReference: true });
      }
    }
    const superstar = entry.includes('🌟');
    const starred = superstar || entry.includes('⭐');
    const tags = notes
      .replace(links, '')
      .split(/\s*\/\s*/)
      .map(part => part.replace(/[\p{S}\p{M}\p{Cf}*_]/gu, '').trim())
      .filter(part => part && part.length <= 36 && !/^\d+\s+Sources?$/i.test(part) && !/^(?:4K|2160p|1080p|720p|480p)$/i.test(part))
      .slice(0, 6);
    destinations.forEach(({ name, url, mirrorReference = false }, index) => {
      const key = `${listing}:${url.href}`;
      if (!sites.has(key)) sites.set(key, {
        name: /^\d+$|^beta$/i.test(name) ? primary.name : name,
        listing, listingName: primary.name, mirror: index > 0, mirrorReference,
        url: url.href, domain: url.hostname, group,
        quality: notes.match(/\b(?:4K|2160p|1080p|720p|480p)\b/i)?.[0] ?? '',
        serverCount: Number(notes.match(/\b(\d+)\s+Sources?\b/i)?.[1]) || null,
        starred, superstar, tags,
        references: index === 0 ? references : [],
      });
    });
  }

  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      if (!depth) {
        if (/^[^\p{L}]*Streaming Sites\s*(?:\{#streaming-sites\})?$/iu.test(title(heading[2]))) depth = heading[1].length;
        continue;
      }
      addEntry();
      entry = '';
      if (heading[1].length <= depth) break;
      group = title(heading[2]).replace(/^[^\p{L}\p{N}]+/u, '');
      groups.add(group);
      continue;
    }
    if (!depth) continue;
    const bullet = /^ {0,3}(?:[-*+]|\d+\.)\s+(.+)$/.exec(line);
    if (bullet) {
      addEntry();
      entry = bullet[1];
    } else if (entry && /^\s{2,}\S/.test(line)) {
      entry += ` ${line.trim()}`;
    } else if (entry) {
      addEntry();
      entry = '';
    }
  }
  addEntry();
  if (!groups.size || !sites.size) throw new Error('FMHY streaming listings could not be parsed');
  return [...sites.values()];
}

async function readDocument(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let document = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return document + decoder.decode();
      bytes += value.length;
      if (bytes > MAX_DOCUMENT_BYTES) throw new Error('FMHY document exceeds the size limit');
      document += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

export class FmhyDirectory {
  constructor(readCache, writeCache, { fetcher = fetch, now = Date.now } = {}) {
    this.fetcher = fetcher;
    this.now = now;
    this.save = snapshot => writeCache.run(KEY, snapshot.checked, JSON.stringify(snapshot));
    const stored = readCache.get(KEY);
    const previousV2 = stored ? null : readCache.get('fmhy-directory-v2');
    const previousV1 = stored || previousV2 ? null : readCache.get('fmhy-directory-v1');
    if (stored) {
      this.snapshot = JSON.parse(stored.data);
    } else if (previousV2) {
      const parsed = JSON.parse(previousV2.data);
      // Retain v2 items for offline use, but drop checked/etag/lastModified/digest
      // so the next refresh re-fetches and re-parses with the updated tag parser.
      this.snapshot = {
        items: Array.isArray(parsed?.items) ? parsed.items : [],
        checked: 0,
        refreshed: Number(parsed?.refreshed) || previousV2.refreshed || 0,
      };
    } else if (previousV1) {
      this.snapshot = {
        items: JSON.parse(previousV1.data), checked: 0, refreshed: previousV1.refreshed,
      };
    } else {
      this.snapshot = null;
    }
    this.retryAt = 0;
    this.pending = null;
  }

  current() {
    if (!this.snapshot) return null;
    const { items, checked, refreshed } = this.snapshot;
    return { items, checked, refreshed, stale: Boolean(this.retryAt) || this.now() - checked >= REFRESH_MS };
  }

  contains(url) {
    return typeof url === 'string' && Boolean(linkUrl(url)) && /^https?:\/\//i.test(url) &&
      Boolean(this.snapshot?.items.some(item => item.url === url));
  }

  read(force = false) {
    if (!force && this.snapshot) return Promise.resolve(this.current());
    return this.sync(force);
  }

  sync(force = false) {
    if (this.pending) return this.pending;
    const now = this.now();
    if (!force && (now < this.retryAt || this.snapshot?.checked && now - this.snapshot.checked < REFRESH_MS)) {
      return this.snapshot ? Promise.resolve(this.current()) : Promise.reject(new Error('FMHY refresh unavailable'));
    }
    this.pending = this.update().finally(() => { this.pending = null; });
    return this.pending;
  }

  async update() {
    try {
      const headers = {};
      if (this.snapshot?.etag) headers['If-None-Match'] = this.snapshot.etag;
      else if (this.snapshot?.lastModified) headers['If-Modified-Since'] = this.snapshot.lastModified;
      const response = await this.fetcher(DOCUMENT, {
        headers, redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      const now = this.now();
      let next;
      if (response.status === 304 && this.snapshot?.digest) {
        next = { ...this.snapshot, checked: now };
      } else {
        if (!response.ok) throw new Error(`FMHY returned ${response.status}`);
        const document = await readDocument(response);
        const digest = createHash('sha256').update(document).digest('hex');
        if (this.snapshot?.digest === digest) {
          next = { ...this.snapshot, checked: now };
        } else {
          const items = parseDirectory(document);
          const oldListings = new Set(this.snapshot?.items.map(item => item.listing).filter(Boolean));
          const newListings = new Set(items.map(item => item.listing));
          if (oldListings.size && newListings.size < oldListings.size / 2) {
            throw new Error('FMHY returned a partial directory');
          }
          next = { items, checked: now, refreshed: now, digest };
        }
        next.etag = response.headers.get('etag');
        next.lastModified = response.headers.get('last-modified');
      }
      this.save(next);
      this.snapshot = next;
      this.retryAt = 0;
    } catch (error) {
      this.retryAt = this.now() + RETRY_MS;
      if (!this.snapshot) throw error;
    }
    return this.current();
  }
}
