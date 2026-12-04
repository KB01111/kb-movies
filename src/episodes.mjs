export const imdbId = value => typeof value === 'string' && /^tt\d{7,12}$/.test(value);
export const providerTitleId = value => typeof value === 'string' && /^src~[a-z0-9-]+~[A-Za-z0-9._-]+$/.test(value);
export const titleId = value => imdbId(value) || providerTitleId(value);

export function parseProviderTitleId(value) {
  if (!providerTitleId(value)) return null;
  const [, provider, externalId] = value.split('~');
  return { provider, externalId };
}

export function playbackKey(value) {
  if (titleId(value)) return { type: 'movie', id: value };
  const match = typeof value === 'string' && /^((?:tt\d{7,12}|src~[a-z0-9-]+~[A-Za-z0-9._-]+)):(0|[1-9]\d{0,3}):([1-9]\d{0,4})$/.exec(value);
  return match ? { type: 'series', id: match[1], season: Number(match[2]), episode: Number(match[3]) } : null;
}

function safeHttpsThumb(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('https://')) return '';
  try {
    const url = new URL(raw);
    return url.username || url.password ? '' : url.href;
  } catch {
    return '';
  }
}

function parseAirDate(value) {
  if (typeof value === 'string') {
    const dateOnly = /^\s*(\d{4})-(\d{2})-(\d{2})\s*$/.exec(value);
    if (dateOnly) {
      const year = Number(dateOnly[1]);
      const month = Number(dateOnly[2]);
      const day = Number(dateOnly[3]);
      const date = new Date(year, month - 1, day);
      return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
        ? date.getTime()
        : null;
    }
  }
  const parsed = Date.parse(value ?? '');
  return Number.isFinite(parsed) ? parsed : null;
}

function startOfLocalDay(timestamp) {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function normalizeEpisodes(id, videos) {
  const episodes = new Map();
  for (const video of Array.isArray(videos) ? videos : []) {
    const season = video?.season;
    const episode = video?.episode ?? video?.number;
    if (!Number.isInteger(season) || !Number.isInteger(episode)) continue;
    const key = `${id}:${season}:${episode}`;
    if (!playbackKey(key) || video.id && video.id !== key || episodes.has(key)) continue;
    const aired = parseAirDate(video.released ?? video.firstAired ?? '');
    episodes.set(key, {
      key, season, episode, title: video.title || video.name || `Episode ${episode}`,
      description: video.overview ?? video.description ?? '',
      thumbnail: safeHttpsThumb(video.thumbnail ?? ''),
      aired: Number.isFinite(aired) ? aired : null,
    });
  }
  return [...episodes.values()].sort((a, b) =>
    Number(a.season === 0) - Number(b.season === 0) || a.season - b.season || a.episode - b.episode);
}

// Metadata air times are approximate and often timezone-shifted, so an episode
// is available from the start of its local release day rather than its exact
// scheduled minute. That matches how streaming services publish episodes and
// avoids leaving a same-day drop greyed out until an upstream timestamp passes.
export function released(episode, now = Date.now()) {
  const aired = episode?.aired;
  if (!Number.isFinite(aired)) return true;
  return startOfLocalDay(aired) <= now;
}

// A cached series refresh is due once a release day starts after the cache was
// written, or once the listed air time passes after a same-day refresh. This
// picks up a newly listed episode as soon as its release day arrives instead of
// waiting for the six-hour cache to expire.
export function releaseRefreshDue(episodes, refreshed, now = Date.now()) {
  if (!Number.isFinite(refreshed)) return false;
  return (Array.isArray(episodes) ? episodes : []).some(episode => {
    const aired = episode?.aired;
    if (!Number.isFinite(aired)) return false;
    const dayStart = startOfLocalDay(aired);
    return (dayStart > refreshed && dayStart <= now) || (aired > refreshed && aired <= now);
  });
}

// The earliest upcoming moment an episode becomes playable. An open details
// dialog uses this to refresh itself at the release boundary instead of polling.
export function nextReleaseAt(episodes, now = Date.now()) {
  let next = null;
  for (const episode of Array.isArray(episodes) ? episodes : []) {
    const aired = episode?.aired;
    if (!Number.isFinite(aired) || released(episode, now)) continue;
    const dayStart = startOfLocalDay(aired);
    if (dayStart > now && (next == null || dayStart < next)) next = dayStart;
  }
  return next;
}

export function watched(position) {
  return Boolean(position?.duration > 0 && position.seconds >= position.duration - Math.min(30, position.duration * 0.05));
}

export function nextEpisode(episodes, current, now = Date.now()) {
  const index = episodes.findIndex(item => item.key === current.key);
  if (index < 0) return null;
  return episodes.slice(index + 1).find(item => Boolean(item.season) === Boolean(current.season) && released(item, now)) ?? null;
}
