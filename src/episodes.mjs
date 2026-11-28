export const imdbId = value => typeof value === 'string' && /^tt\d{7,12}$/.test(value);

export function playbackKey(value) {
  if (imdbId(value)) return { type: 'movie', id: value };
  const match = typeof value === 'string' && /^(tt\d{7,12}):(0|[1-9]\d{0,3}):([1-9]\d{0,4})$/.exec(value);
  return match ? { type: 'series', id: match[1], season: Number(match[2]), episode: Number(match[3]) } : null;
}

export function normalizeEpisodes(id, videos) {
  const episodes = new Map();
  for (const video of Array.isArray(videos) ? videos : []) {
    const season = video?.season;
    const episode = video?.episode ?? video?.number;
    if (!Number.isInteger(season) || !Number.isInteger(episode)) continue;
    const key = `${id}:${season}:${episode}`;
    if (!playbackKey(key) || video.id && video.id !== key || episodes.has(key)) continue;
    const aired = Date.parse(video.released ?? video.firstAired ?? '');
    episodes.set(key, {
      key, season, episode, title: video.title || video.name || `Episode ${episode}`,
      description: video.overview ?? video.description ?? '',
      thumbnail: /^https:\/\/episodes\.metahub\.space\//.test(video.thumbnail ?? '') ? video.thumbnail : '',
      aired: Number.isFinite(aired) ? aired : null,
    });
  }
  return [...episodes.values()].sort((a, b) =>
    Number(a.season === 0) - Number(b.season === 0) || a.season - b.season || a.episode - b.episode);
}

export const released = (episode, now = Date.now()) => !episode.aired || episode.aired <= now;

export function watched(position) {
  return Boolean(position?.duration > 0 && position.seconds >= position.duration - Math.min(30, position.duration * 0.05));
}

export function nextEpisode(episodes, current, now = Date.now()) {
  const index = episodes.findIndex(item => item.key === current.key);
  if (index < 0) return null;
  return episodes.slice(index + 1).find(item => Boolean(item.season) === Boolean(current.season) && released(item, now)) ?? null;
}
