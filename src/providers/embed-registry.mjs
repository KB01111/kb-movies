// Source registry for TMDB-keyed embed players. Each entry is data only: the
// resolver loads the built URL in the sandboxed media-discovery view, so no
// per-site scraper is needed. Domain churn is handled by `hosts` (first healthy
// host wins) and by EmbedHealth, which benches a host after repeated failures.
//
// Templates use {tmdb}, {season} and {episode}. `verified` means the path shape
// was confirmed against the live site (it answered where neighbouring shapes
// returned 404); unverified entries rank after verified ones.

const BARE = { movie: '/movie/{tmdb}', tv: '/tv/{tmdb}/{season}/{episode}' };
const EMBED = { movie: '/embed/movie/{tmdb}', tv: '/embed/tv/{tmdb}/{season}/{episode}' };

export const EMBED_PROVIDERS = [
  // Highest-uptime 4K / 1080p players first so the initial playback batch carries
  // the fastest, most reliable hosts before failover pulls in subsequent batches.
  { id: 'vidfast', name: 'VidFast', hosts: ['vidfast.vc', 'vidfast.pro', 'vidfast.xyz', 'vidfast.pm', 'vidfast.net', 'vidfast.me', 'vidfast.io', 'vidfast.in'], ...BARE, verified: true },
  { id: 'videasy', name: 'Videasy', hosts: ['player.videasy.ws'], ...EMBED, verified: true },
  { id: 'vidlink', name: 'VidLink', hosts: ['vidlink.pro'], ...BARE, verified: true },
  { id: 'vidnest', name: 'VidNest', hosts: ['vidnest.fun'], ...BARE, verified: true },
  { id: 'vidy', name: 'Vidy', hosts: ['www.vidy.st'], ...BARE, verified: true },
  { id: 'vixsrc', name: 'VixSrc', hosts: ['vixsrc.to'], ...BARE, verified: true },
  { id: 'vidrock', name: 'Vidrock', hosts: ['vidrock.net'], ...BARE, verified: true },
  { id: 'vidsrc', name: 'VidSrc', hosts: ['vidsrc.sh'], ...EMBED, verified: true },

  // Additional verified /embed/movie/{id} and /embed/tv/{id}/{s}/{e} players
  { id: 'atlantic', name: 'Atlantic', hosts: ['embed.atlantic.st'], ...EMBED, verified: true },
  { id: 'vidcore', name: 'VidCore', hosts: ['vidcore.org', 'vidcore.io'], ...EMBED, verified: true },
  { id: 'vidbolt', name: 'VidBolt', hosts: ['vidbolt.pro', 'vidbolt.xyz'], ...EMBED, verified: true },
  { id: 'cinesrc', name: 'CineSRC', hosts: ['cinesrc.st'],
    movie: '/embed/movie/{tmdb}', tv: '/embed/tv/{tmdb}?s={season}&e={episode}', verified: true },
  { id: 'vidzee', name: 'Vidzee', hosts: ['player.vidzee.wtf'], ...EMBED, verified: true },
  { id: 'vidup', name: 'VidUP', hosts: ['vidup.to'], ...BARE, verified: true },
  { id: 'primesrc', name: 'PrimeSRC', hosts: ['primesrc.me'],
    movie: '/embed/movie?tmdb={tmdb}', tv: '/embed/tv?tmdb={tmdb}&season={season}&episode={episode}', verified: true },
  { id: 'cinelite', name: 'CineLite', hosts: ['embed.cinelite.st', 'embed.cinelite.wtf', 'embed.cinelite.xyz'], ...EMBED, verified: true },
  { id: '1embed', name: '1embed', hosts: ['1embed.lol'], ...BARE, verified: true },
  { id: 'vidzen', name: 'Vidzen', hosts: ['vidzen.fun'], ...BARE, verified: true },
  { id: 'vidgold', name: 'VidGold', hosts: ['vidgold.net'], ...EMBED, verified: true },
  { id: 'nontongo', name: 'NontonGo', hosts: ['nontongo.win'], ...EMBED, verified: true },
  { id: 'zxcstream', name: 'ZXCSTREAM', hosts: ['zxcstream.cc'], ...EMBED, verified: true },
  { id: 'vidstuck', name: 'VidStuck', hosts: ['vidstuck.cc'], ...EMBED, verified: true },
  { id: '0vidads', name: '0VIDADS', hosts: ['0vidads.top'], ...EMBED, verified: true },
  { id: '2embed-stream', name: '2embed Stream', hosts: ['2embed.stream'], ...EMBED, verified: true },
  { id: 'mapple', name: 'Mapple Player', hosts: ['mapple.fun'],
    movie: '/watch/movie/{tmdb}', tv: '/watch/tv/{tmdb}-{season}-{episode}', verified: true },
  { id: 'velarium', name: 'Velarium', hosts: ['velarium.cc'],
    movie: '/en/embed/movie/{tmdb}', tv: '/en/embed/tv/{tmdb}/{season}/{episode}', verified: true },
  { id: 'vidly', name: 'Vidly', hosts: ['vidly.pro'], ...BARE, verified: true },
  { id: '2embed', name: '2embed', hosts: ['www.2embed.cc'],
    movie: '/embed/{tmdb}', tv: '/embedtv/{tmdb}&s={season}&e={episode}', verified: true },
];

// Listed on the Sources page but not resolvable through TMDB IDs: they need a
// browser session, redirect to another host, or key on AniList/MAL IDs.
export const BROWSE_SITES = [
  { name: 'FlaxMovies', url: 'https://flaxmovies.xyz/', tags: ['Movies', 'TV', 'Anime'] },
  { name: 'TryEmbed', url: 'https://tryembed.us.cc/', tags: ['Movies', 'TV', 'Anime'] },
  { name: 'VidCine', url: 'https://vidcine.net/', tags: ['Movies', 'TV', 'Anime'] },
  { name: 'VidRift', url: 'https://vidrift.net/', tags: ['Movies', 'TV', 'Anime'] },
  { name: 'Viduki', url: 'https://www.viduki.net/', tags: ['Movies', 'TV', '4K AI-upscaled'] },
  { name: 'VidFlix', url: 'https://vidflix.club/', tags: ['Movies', 'TV', 'Anime'] },
  { name: 'Fmov', url: 'https://fmov.my/', tags: ['Movies', 'TV', 'Anime'] },
  { name: 'SuperEmbed', url: 'https://superembed.stream/', tags: ['Movies', 'TV'] },
  { name: 'CinemaOS', url: 'https://cinemaos.tech/', tags: ['Movies', 'TV', 'Anime'] },
  { name: 'Cinextream', url: 'https://cinextream.cc/', tags: ['Movies', 'TV'] },
  { name: 'Cinezo', url: 'https://cinezo.live/', tags: ['Movies', 'TV'] },
  { name: 'Vumeto', url: 'https://vumeto.xyz/', tags: ['Movies', 'TV'] },
  { name: 'ZoryvaX', url: 'https://zoryva.me/', tags: ['Movies', 'TV'] },
  { name: 'frameXTV', url: 'https://framextv.fun/', tags: ['Movies', 'TV'] },
  { name: 'Stellar', url: 'https://stellar.rip/', tags: ['Movies', 'TV'] },
  { name: 'Kuroko', url: 'https://kuroko.cc/', tags: ['Movies', 'TV'] },
  { name: 'Vyla', url: 'https://vyla.cc/', tags: ['Movies', 'TV', 'SDK'] },
  { name: 'Nxsha', url: 'https://web.nxsha.app/', tags: ['Movies', 'TV'] },
  { name: 'VidHawk', url: 'https://vidhawk.buzz/', tags: ['Anime'] },
  { name: 'AniSrc', url: 'https://anisrc.ru/', tags: ['Anime'] },
  { name: 'Anikura', url: 'https://anikura.club/', tags: ['Anime'] },
  { name: 'yenime', url: 'https://api.yenime.net/', tags: ['Anime'] },
  { name: 'animeTVplus', url: 'https://embed.animetvplus.site/', tags: ['Anime'] },
];

const THREE_HOURS_MS = 3 * 60 * 60_000;

// Tracks consecutive failures per `providerId@host`. A key is benched once it
// reaches `threshold` failures in a row and becomes eligible again after
// `cooldownMs`; the first attempt after the cooldown either clears it (success)
// or benches it again straight away (one more failure).
export class EmbedHealth {
  constructor({ threshold = 3, cooldownMs = THREE_HOURS_MS, now = Date.now, entries = null } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.entries = new Map();
    for (const [key, value] of Object.entries(entries || {})) {
      if (!value || typeof value !== 'object') continue;
      this.entries.set(key, {
        failures: Number.isSafeInteger(value.failures) && value.failures > 0 ? value.failures : 0,
        latency: Number.isFinite(value.latency) && value.latency > 0 ? value.latency : null,
        benchedAt: Number.isFinite(value.benchedAt) && value.benchedAt > 0 ? value.benchedAt : 0,
      });
    }
  }

  // Round-trips through the settings store so a three-hour bench survives restarts.
  toJSON() {
    return Object.fromEntries(this.entries);
  }

  recordSuccess(key, elapsedMs) {
    const elapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : null;
    const previous = this.entries.get(key)?.latency ?? null;
    // Smooth over one-off spikes so a single slow load does not reorder sources.
    const latency = elapsed === null ? previous : previous === null ? elapsed : Math.round(previous * 0.6 + elapsed * 0.4);
    this.entries.set(key, { failures: 0, latency, benchedAt: 0 });
  }

  recordFailure(key) {
    const entry = this.entries.get(key) ?? { failures: 0, latency: null, benchedAt: 0 };
    const failures = entry.failures + 1;
    this.entries.set(key, {
      ...entry,
      failures,
      benchedAt: failures >= this.threshold ? this.now() : 0,
    });
  }

  isBenched(key) {
    const entry = this.entries.get(key);
    if (!entry || entry.failures < this.threshold) return false;
    return this.now() - entry.benchedAt < this.cooldownMs;
  }

  latency(key) {
    return this.entries.get(key)?.latency ?? null;
  }
}

function fill(template, values) {
  return template.replace(/\{(tmdb|season|episode)\}/g, (_, name) => String(values[name]));
}

export function healthKey(providerId, host) {
  return `${providerId}@${host}`;
}

// Builds embed candidates for one title, in the order they should be tried:
// verified before unverified, then measured load time, then registry order.
export function buildEmbedSources({ tmdbId, episode = null, health = null, providers = EMBED_PROVIDERS } = {}) {
  if (!Number.isSafeInteger(tmdbId) || tmdbId <= 0) return [];
  const rawSeason = episode?.season;
  const rawNumber = episode?.episode;
  // Reject missing values before Number() turns null into a valid zero.
  const season = Number(rawSeason);
  const number = Number(rawNumber);
  if (episode && (rawSeason === null || rawSeason === undefined || rawSeason === '' ||
      rawNumber === null || rawNumber === undefined || rawNumber === '' ||
      !Number.isSafeInteger(season) || season < 0 || !Number.isSafeInteger(number) || number < 1)) return [];
  const values = { tmdb: tmdbId, season, episode: number };

  const candidates = [];
  providers.forEach((provider, order) => {
    const template = episode ? provider.tv : provider.movie;
    if (!template) return;
    const host = provider.hosts.find(candidate => !health?.isBenched(healthKey(provider.id, candidate)));
    if (!host) return;
    const key = healthKey(provider.id, host);
    candidates.push({
      order,
      verified: provider.verified,
      latency: health?.latency(key) ?? null,
      item: {
        type: 'embed',
        host,
        domain: host,
        providerId: provider.id,
        healthKey: key,
        height: 0,
        source: provider.name,
        url: `https://${host}${fill(template, values)}`,
      },
    });
  });

  return candidates
    .sort((a, b) => Number(b.verified) - Number(a.verified)
      || Number(a.latency === null) - Number(b.latency === null)
      || (a.latency ?? 0) - (b.latency ?? 0)
      || a.order - b.order)
    .map(candidate => candidate.item);
}

export function embedRegistryDomains() {
  return new Set(EMBED_PROVIDERS.flatMap(provider => provider.hosts));
}
