const { WebContentsView } = require('electron');
const { publicHttpsUrl, isPrivateIp } = require('./providers/http.mjs');

const DISCOVERY_TIMEOUT = 12_000;
// A failover attempt has already cost the viewer the previous source's wait, so it
// gets a shorter window than a first attempt before the player moves on.
const DISCOVERY_FAILOVER_TIMEOUT = 7_000;
const FEATURE_MIN_SECONDS = 90;
const MAX_CANDIDATES = 8;
const MAX_HOSTS = 64;
const MAX_SUBTITLES = 16;
const REPLAY_HEADERS = new Set(['origin', 'referer', 'user-agent']);
const MEDIA_REQUESTS = new Set(['mainFrame', 'subFrame', 'media', 'xhr', 'other']);
const FILE_EXTENSION = /\.(?:mp4|webm|ogv|mov)$/i;
const HLS_EXTENSION = /\.m3u8$/i;
const SUBTITLE_EXTENSION = /\.(vtt|srt)$/i;
const THUMBNAIL_VTT = /(?:thumb(?:nail)?s?|sprite|storyboard|preview)\b/i;

const readVideos = `(() => [...document.querySelectorAll('video')].flatMap(video => {
  if (!video.currentSrc) return [];
  if (video.paused && video.readyState < 2) {
    video.muted = true;
    void video.play().catch(() => {});
  }
  if (!video.videoHeight || !Number.isFinite(video.duration) || video.duration < ${FEATURE_MIN_SECONDS}) return [];
  return [{
    url: video.currentSrc,
    height: video.videoHeight,
    subtitles: [...video.querySelectorAll('track[kind="subtitles"], track[kind="captions"]')].map(track => ({
      url: track.src, label: track.label, language: track.srclang,
    })),
  }];
}))()`;

function header(headers, name) {
  const found = Object.entries(headers || {}).find(([key]) => key.toLowerCase() === name)?.[1];
  return Array.isArray(found) ? found[0] || '' : found || '';
}

function classifyMedia(details) {
  if (details.method !== 'GET' || ![200, 206].includes(details.statusCode) ||
      !MEDIA_REQUESTS.has(details.resourceType) || !publicHttpsUrl(details.url)) return null;
  const mime = header(details.responseHeaders, 'content-type');
  if (/^(?:text\/html|application\/(?:json|xml)|image\/)/i.test(mime)) return null;
  const { pathname } = new URL(details.url);
  if (/mpegurl/i.test(mime) || HLS_EXTENSION.test(pathname)) return 'hls';
  if (details.resourceType !== 'media' && details.resourceType !== 'mainFrame' && details.resourceType !== 'subFrame') return null;
  if (/^video\/(?:mp4|webm|ogg|quicktime)(?:;|$)/i.test(mime) || FILE_EXTENSION.test(pathname)) return 'file';
  return null;
}

function mediaHeaders(headers) {
  return Object.fromEntries(Object.entries(headers || {})
    .map(([key, value]) => [key.toLowerCase(), value])
    .filter(([key, value]) => REPLAY_HEADERS.has(key) && typeof value === 'string'));
}

function embedRequestHeaders(requestHeaders, referer) {
  const next = { ...(requestHeaders || {}) };
  for (const key of Object.keys(next)) {
    const lower = key.toLowerCase();
    if (lower === 'sec-fetch-dest' || lower === 'sec-fetch-site') delete next[key];
  }
  next['Sec-Fetch-Dest'] = 'iframe';
  next['Sec-Fetch-Site'] = 'cross-site';
  const hasReferer = Object.keys(next).some(key => key.toLowerCase() === 'referer');
  const safeReferer = publicHttpsUrl(referer);
  if (!hasReferer && safeReferer) next.Referer = safeReferer;
  return next;
}

function classifySubtitle(details) {
  if (details.method !== 'GET' || details.statusCode !== 200 ||
      !['xhr', 'other', 'subFrame'].includes(details.resourceType) || !publicHttpsUrl(details.url)) return null;
  const mime = header(details.responseHeaders, 'content-type');
  if (/^(?:text\/html|application\/(?:json|xml)|image\/|video\/|audio\/)/i.test(mime)) return null;
  const { pathname } = new URL(details.url);
  if (THUMBNAIL_VTT.test(pathname)) return null;
  const ext = SUBTITLE_EXTENSION.exec(pathname)?.[1]?.toLowerCase() || '';
  if (/text\/vtt/i.test(mime) || ext === 'vtt') return 'vtt';
  if (/subrip|x-srt/i.test(mime) || ext === 'srt') return 'srt';
  return null;
}

function subtitleLabelFromUrl(rawUrl, index) {
  try {
    const { pathname } = new URL(rawUrl);
    const file = decodeURIComponent(pathname.split('/').pop() || '').replace(/\.(?:vtt|srt)$/i, '');
    const cleaned = file.replace(/[_.-]+/g, ' ').trim();
    if (/^[a-z]{2,3}$/i.test(cleaned)) return { label: cleaned.toUpperCase(), language: cleaned.toLowerCase() };
    const langMatch = /\b(english|spanish|french|german|italian|portuguese|japanese|korean|chinese|arabic|russian|dutch|polish|turkish|swedish|norwegian|danish|finnish)\b/i.exec(cleaned);
    if (langMatch) return { label: langMatch[1][0].toUpperCase() + langMatch[1].slice(1).toLowerCase(), language: langMatch[1].toLowerCase() };
  } catch { /* fall back to generic label */ }
  return { label: `Embed Subtitles ${index + 1}`, language: '' };
}

function embedRefererFor(source, url) {
  const explicit = publicHttpsUrl(source?.referer);
  if (explicit) return explicit;
  const domain = typeof source?.domain === 'string' ? source.domain.trim().toLowerCase() : '';
  if (domain) {
    const fromDomain = publicHttpsUrl(`https://${domain}/`);
    if (fromDomain) return fromDomain;
  }
  return `${url.origin}/`;
}

function createMediaDiscovery(session, matchesFilter, probePlaylist) {
  let probe;
  const requests = session.webRequest;
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setDevicePermissionHandler(() => false);
  session.on('will-download', event => event.preventDefault());

  requests.onBeforeSendHeaders((details, callback) => {
    const state = probe;
    if (!state || details.webContentsId !== state.contents.id ||
        details.resourceType !== 'mainFrame' || state.directLink) {
      return callback({});
    }
    callback({ requestHeaders: embedRequestHeaders(details.requestHeaders, state.referer) });
  });

  requests.onBeforeRequest((details, callback) => {
    const state = probe;
    if (!state || details.webContentsId !== state.contents.id) return callback({ cancel: true });
    const { url, resourceType } = details;
    if (resourceType !== 'mainFrame' && /^(?:blob:|data:|about:blank$)/.test(url)) return callback({});
    if (!publicHttpsUrl(url) || ['webSocket', 'ping', 'object'].includes(resourceType) ||
        matchesFilter(details, state.source.url)) return callback({ cancel: true });
    const { hostname } = new URL(url);
    if (resourceType === 'mainFrame' && !state.directLink && hostname.replace(/^www\./, '') !== state.host) {
      return callback({ cancel: true });
    }
    let allowed = state.hosts.get(hostname);
    if (!allowed) {
      if (state.hosts.size >= MAX_HOSTS) return callback({ cancel: true });
      allowed = session.resolveHost(hostname).then(({ endpoints }) =>
        endpoints.length > 0 && endpoints.every(({ address }) => !isPrivateIp(address)),
      ).catch(() => false);
      state.hosts.set(hostname, allowed);
    }
    void allowed.then(allowed => callback({ cancel: !allowed || probe !== state }));
  });

  requests.onSendHeaders(details => {
    const state = probe;
    if (!state || details.webContentsId !== state.contents.id ||
        details.method !== 'GET' || !MEDIA_REQUESTS.has(details.resourceType)) return;
    if (state.headers.size >= 128) state.headers.delete(state.headers.keys().next().value);
    state.headers.set(details.id, mediaHeaders(details.requestHeaders));
  });

  requests.onHeadersReceived((details, callback) => {
    callback({});
    const state = probe;
    if (!state || details.webContentsId !== state.contents.id) return;
    if (details.resourceType === 'mainFrame') {
      const challenge = header(details.responseHeaders, 'cf-mitigated') === 'challenge';
      if (details.statusCode >= 400 || challenge) {
        // A challenge or a title-specific 404 means the host answered, so it is
        // not proof the host is dead and must not count toward benching.
        state.mainFrame = challenge ? 'challenge'
          : details.statusCode === 404 || details.statusCode === 410 ? 'miss' : 'error';
        queueMicrotask(() => state.finish(null));
        return;
      }
      state.mainFrame = 'ok';
    }
    const headers = state.headers.get(details.id) || {};
    state.headers.delete(details.id);
    const subFormat = classifySubtitle(details);
    if (subFormat && state.subtitles.size < MAX_SUBTITLES && !state.subtitles.has(details.url)) {
      const meta = subtitleLabelFromUrl(details.url, state.subtitles.size);
      state.subtitles.set(details.url, { url: details.url, format: subFormat, ...meta });
    }
    const type = classifyMedia(details);
    if (!type || state.candidates.size >= MAX_CANDIDATES || state.candidates.has(details.url)) return;
    if (!headers.referer && publicHttpsUrl(details.referrer)) headers.referer = details.referrer;
    const candidate = { type, url: details.url, headers };
    state.candidates.set(details.url, candidate);
    if (type === 'hls') {
      void probePlaylist(candidate.url, headers, state.signal).then(result => {
        if (result?.valid) {
          const subtitles = state.subtitles.size ? [...state.subtitles.values()] : [];
          state.finish({ ...candidate, ...result, ...(subtitles.length ? { subtitles } : {}) });
        }
      }).catch(() => {});
    }
  });

  return function discover(source, signal, { timeoutMs = DISCOVERY_TIMEOUT } = {}) {
    if (signal.aborted || !publicHttpsUrl(source.url)) return Promise.resolve(null);
    const url = new URL(source.url);
    probe?.finish(null);
    const view = new WebContentsView({ webPreferences: {
      session, sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, autoplayPolicy: 'no-user-gesture-required', backgroundThrottling: false,
    } });
    const contents = view.webContents;
    contents.setAudioMuted(true);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-navigate', event => event.preventDefault());
    contents.on('will-attach-webview', event => event.preventDefault());
    return new Promise(resolve => {
      const budget = Math.max(2_000, Math.min(Number(timeoutMs) || DISCOVERY_TIMEOUT, DISCOVERY_TIMEOUT));
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(budget)]);
      const checks = new AbortController();
      const referer = embedRefererFor(source, url);
      const state = {
        // Hold a strong reference to `view` until finish() so V8 GC cannot
        // finalize WebContentsView and destroy its webContents mid-discovery.
        view, source, contents, signal: checks.signal, hosts: new Map(), headers: new Map(),
        candidates: new Map(), subtitles: new Map(), referer,
        host: url.hostname.replace(/^www\./, ''), mainFrame: 'pending',
        directLink: FILE_EXTENSION.test(url.pathname) || HLS_EXTENSION.test(url.pathname),
        finish(result) {
          if (probe !== state) return;
          probe = null;
          checks.abort();
          clearInterval(poll);
          deadline.removeEventListener('abort', abort);
          if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
          state.view = null;
          // A page that loaded fine but had no playable media is a title miss,
          // not a dead host, so it must not count toward a global bench.
          resolve({
            media: result || null,
            hostFailure: !result && !['ok', 'challenge', 'miss'].includes(state.mainFrame),
          });
        },
      };
      probe = state;
      const abort = () => state.finish(null);
      let reading = false;
      const poll = setInterval(async () => {
        if (reading || contents.isDestroyed()) return;
        reading = true;
        try {
          const frames = contents.mainFrame.framesInSubtree.slice(0, 12);
          await Promise.all(frames.map(async frame => {
            const videos = await frame.executeJavaScript(readVideos).catch(() => []);
            for (const { url, height, subtitles } of Array.isArray(videos) ? videos : []) {
              const candidate = state.candidates.get(url);
              if (candidate?.type === 'file') {
                const mergedSubs = [...subtitles, ...state.subtitles.values()].slice(0, 24);
                state.finish({ ...candidate, height, subtitles: mergedSubs });
                break;
              }
            }
          }));
        } catch { /* The provider can replace its frame tree while loading. */ }
        finally { reading = false; }
      }, 500);
      deadline.addEventListener('abort', abort, { once: true });
      contents.once('render-process-gone', abort);
      contents.once('destroyed', abort);
      // Some direct media navigations terminate the initial load while the network probe is pending.
      const loadOptions = !state.directLink && referer ? { httpReferrer: referer } : undefined;
      void contents.loadURL(source.url, loadOptions).catch(error => {
        if (error.code !== 'ERR_ABORTED' && !state.candidates.size) state.finish(null);
      });
    });
  };
}

module.exports = {
  createMediaDiscovery, classifyMedia, classifySubtitle, embedRequestHeaders, mediaHeaders, DISCOVERY_FAILOVER_TIMEOUT,
};
