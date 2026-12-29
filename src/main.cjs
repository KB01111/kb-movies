const { app, BrowserWindow, WebContentsView, nativeTheme, protocol, ipcMain, session, shell, screen } = require('electron');
const { FiltersEngine, Request } = require('@ghostery/adblocker');
const { createClerkBridge } = require('@clerk/electron');
const { storage: clerkStorage } = require('@clerk/electron/storage');
const { readFile, mkdir, mkdtemp, rm } = require('node:fs/promises');
const { createPublicKey, verify: verifySignature } = require('node:crypto');
const { join } = require('node:path');
const { release, tmpdir } = require('node:os');
const { createMediaDiscovery, DISCOVERY_FAILOVER_TIMEOUT } = require('./media-discovery.cjs');
const { MAX_VTT_BYTES, readVttBody } = require('./subtitle-limits.cjs');
const { createSubtitleService } = require('./subtitles.cjs');

const APP_URL = 'kb-app://library/';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const isSmoke = process.argv.includes('--smoke-test');
const liveSmoke = process.argv.includes('--live');
const seriesSmoke = process.argv.includes('--series');
// Mica needs Windows 11 (build 22000 or later). Older systems keep an opaque frame colour.
const mica = process.platform === 'win32' && Number(release().split('.')[2]) >= 22000;
const TITLEBAR_HEIGHT = 44;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMG_CACHE_BYTES = 24 * 1024 * 1024;
const MAX_IMG_CACHE_ITEMS = 200;
const MAX_IMG_CONCURRENCY = 8;
// Background maintenance (cache pruning and the source sweep) waits this long after
// launch so it never competes with the first catalog request for sockets or disk.
const STARTUP_MAINTENANCE_DELAY = 6000;

// Clerk registers the kb-app scheme and the OAuth deep-link transport itself.
// It must run before app.whenReady(), and on Windows its single-instance lock is
// also what routes an OAuth callback from the system browser back to this window.
const APP_SCHEME = 'kb-app';
const APP_HOST = 'library';
const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
const clerkBridge = createClerkBridge({
  storage: clerkStorage({ name: 'kb-movies-clerk-tokens' }),
  renderer: { scheme: APP_SCHEME, host: APP_HOST },
  userAgent: `KB Movies/${app.getVersion()}`,
});
const isPrimaryInstance = clerkBridge.isPrimaryInstance;

const staticFiles = new Map([
  ['/', ['src/ui/index.html', 'text/html']],
  ['/ui.css', ['src/ui/ui.css', 'text/css']],
  ['/renderer.js', ['app-build/renderer.js', 'text/javascript']],
  ['/ui.js', ['src/ui/ui.js', 'text/javascript']],
  ['/subtitles.js', ['src/ui/subtitles.js', 'text/javascript']],
  ['/audio.js', ['src/ui/audio.js', 'text/javascript']],
  ['/hls.js', ['app-build/hls.js', 'text/javascript']],
  ['/icon.svg', ['assets/icon.svg', 'image/svg+xml']],
  ['/icon.png', ['assets/icon.png', 'image/png']],
]);

function decodeBase64Url(value) {
  const pad = value.length % 4 ? '='.repeat(4 - (value.length % 4)) : '';
  return Buffer.from(`${value}${pad}`.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

function frontendHostFromKey(key) {
  if (typeof key !== 'string') return '';
  const match = /^pk_(?:test|live)_([A-Za-z0-9_-]+)/.exec(key.trim());
  if (!match) return '';
  try {
    const decoded = decodeBase64Url(match[1]);
    const host = decoded.split('$')[0].trim().toLowerCase();
    return /^[a-z0-9.-]+$/.test(host) && host.includes('.') ? host : '';
  } catch {
    return '';
  }
}

async function readClerkConfig() {
  let file = {};
  try {
    file = JSON.parse(await readFile(join(__dirname, '../app-build/config.json'), 'utf8'));
  } catch {
    // The build config is optional; development can pass keys through the environment.
  }
  const publishableKey = (process.env.CLERK_PUBLISHABLE_KEY || file.clerkPublishableKey || '').trim();
  const fapiHost = (process.env.CLERK_FRONTEND_API_HOST || file.clerkFrontendApiHost || frontendHostFromKey(publishableKey)).trim().toLowerCase();
  return { publishableKey, fapiHost };
}

let jwksCache = { url: '', expires: 0, keys: new Map() };

async function clerkPublicKey(issuer, kid) {
  const url = `${issuer}/.well-known/jwks.json`;
  if (jwksCache.url !== url || Date.now() >= jwksCache.expires || !jwksCache.keys.has(kid)) {
    const response = await fetch(url, { signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error('Unable to verify sign-in session');
    const body = await response.json();
    const keys = new Map();
    for (const jwk of Array.isArray(body?.keys) ? body.keys : []) {
      if (!jwk || typeof jwk.kid !== 'string' || jwk.kty !== 'RSA') continue;
      try {
        keys.set(jwk.kid, createPublicKey({ key: jwk, format: 'jwk' }));
      } catch {
        // Skip malformed keys so a bad entry does not hide the valid one.
      }
    }
    jwksCache = { url, expires: Date.now() + 5 * 60_000, keys };
  }
  return jwksCache.keys.get(kid) || null;
}

async function verifyClerkSession(token, userId, fapiHost) {
  if (!fapiHost || typeof token !== 'string' || token.length > 8_192) return false;
  const parts = token.split('.');
  if (parts.length !== 3) return false;
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return false;
  }
  if (header?.alg !== 'RS256' || typeof header.kid !== 'string') return false;
  const issuer = `https://${fapiHost}`;
  const now = Math.floor(Date.now() / 1000);
  if (payload?.sub !== userId) return false;
  if (String(payload?.iss || '').replace(/\/$/, '') !== issuer) return false;
  if (!Number.isFinite(payload?.exp) || payload.exp <= now - 60) return false;
  if (Number.isFinite(payload?.nbf) && payload.nbf > now + 60) return false;
  let key;
  try {
    key = await clerkPublicKey(issuer, header.kid);
  } catch {
    return false;
  }
  if (!key) return false;
  try {
    return verifySignature('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
  } catch {
    return false;
  }
}

function stripFullscreenPolicy(headers) {
  if (!headers) return headers;
  const next = { ...headers };
  for (const key of Object.keys(next)) {
    const lower = key.toLowerCase();
    if (lower === 'permissions-policy' || lower === 'feature-policy') {
      const values = Array.isArray(next[key]) ? next[key] : [next[key]];
      const cleaned = values
        .map(v => String(v)
          .replace(/\bfullscreen\s*=\s*\([^)]*\)/gi, 'fullscreen=*')
          .replace(/\bfullscreen\s+'none'/gi, 'fullscreen *'))
        .filter(Boolean);
      next[key] = cleaned;
    }
  }
  return next;
}

// Clerk's native Electron client authenticates with an Authorization header, while
// Chromium automatically adds the renderer's Origin header. Clerk rejects requests
// that carry both unless the custom-scheme origin is allowlisted in the instance
// settings. Treat the renderer as a native client instead: remove Origin on Clerk
// FAPI requests and supply the CORS response headers the sandboxed renderer needs.
function allowClerkOrigin(targetSession, fapiHost, origin) {
  if (!fapiHost) return;
  const filter = { urls: [`https://${fapiHost}/*`] };
  const requestedHeaders = new Map();
  targetSession.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const headers = { ...details.requestHeaders };
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === 'origin') delete headers[key];
      else if (lower === 'access-control-request-headers') requestedHeaders.set(details.id, String(headers[key]));
    }
    callback({ requestHeaders: headers });
  });
  targetSession.webRequest.onErrorOccurred(filter, ({ id }) => {
    requestedHeaders.delete(id);
  });
  targetSession.webRequest.onHeadersReceived(filter, (details, callback) => {
    const headers = {};
    for (const [key, value] of Object.entries(details.responseHeaders || {})) {
      headers[key] = Array.isArray(value) ? [...value] : [String(value)];
    }
    const put = (name, value) => {
      for (const key of Object.keys(headers)) {
        if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
      }
      headers[name] = [String(value)];
    };
    const merge = (name, value) => {
      const existingKey = Object.keys(headers).find(key => key.toLowerCase() === name.toLowerCase());
      const values = existingKey
        ? headers[existingKey].flatMap(item => String(item).split(',')).map(item => item.trim()).filter(Boolean)
        : [];
      if (!values.some(item => item.toLowerCase() === value.toLowerCase())) values.push(value);
      put(name, values.join(', '));
    };
    put('Access-Control-Allow-Origin', origin);
    put('Access-Control-Allow-Credentials', 'true');
    put('Access-Control-Allow-Methods', 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS');
    const requested = requestedHeaders.get(details.id);
    requestedHeaders.delete(details.id);
    if (requested) {
      put('Access-Control-Allow-Headers', requested);
    } else {
      merge('Access-Control-Allow-Headers', 'authorization');
      merge('Access-Control-Allow-Headers', 'content-type');
      merge('Access-Control-Allow-Headers', 'clerk-db-jwt');
    }
    merge('Access-Control-Expose-Headers', 'Authorization');
    merge('Access-Control-Expose-Headers', 'Clerk-Db-Jwt');
    callback({ responseHeaders: headers });
  });
}

async function launch() {
  const { Catalog } = await import('./catalog.mjs');
  const { titleId, playbackKey, watched } = await import('./episodes.mjs');
  const { FMHY_PAGE } = await import('./fmhy-directory.mjs');
  const { canCheckAdapter, embedSources, rankSources, serializeSource } = await import('./selection.mjs');
  const { normalizeAudioPreference } = await import('./ui/audio.js');
  const { findProviderByDomain } = await import('./providers/registry.mjs');
  const { EmbedHealth, EMBED_PROVIDERS, BROWSE_SITES, buildEmbedSources } = await import('./providers/embed-registry.mjs');
  const { fetchSafeBytes, publicHttpsUrl } = await import('./providers/http.mjs');
  const publicHttps = publicHttpsUrl;
  const { createResolver } = require('../app-build/resolver.cjs');
  const clerkConfig = await readClerkConfig();
  const temporary = isSmoke ? await mkdtemp(join(tmpdir(), 'kb-movies-smoke-')) : null;
  const dataDir = temporary ?? app.getPath('userData');
  await mkdir(dataDir, { recursive: true });
  const catalog = new Catalog(join(dataDir, 'movies.sqlite'));
  // Cache maintenance is not on the launch path: it runs once the window is up so a
  // large database never delays the first paint. Retention is unchanged.
  const pruneCache = () => {
    if (isSmoke) return;
    try { catalog.pruneCache(); } catch { /* ignore maintenance errors */ }
  };
  const filterPackage = await readFile(join(__dirname, '../app-build/filters.bin'));
  const filters = FiltersEngine.deserialize(new Uint8Array(filterPackage));
  const resolver = await createResolver({
    blocked: (url, headers) => matchesFilter({ url: url.href, resourceType: 'media', referrer: headers.referer }),
  });
  const subtitleService = createSubtitleService({
    apiKey: process.env.OPENSUBTITLES_API_KEY || '',
    username: process.env.OPENSUBTITLES_USERNAME || '',
    password: process.env.OPENSUBTITLES_PASSWORD || '',
    userAgent: `KB Movies v${app.getVersion()}`,
  });

  // Read a subtitle the relay already serves for the chosen stream. These URLs
  // are local and signed by the resolver, so only that prefix is accepted.
  async function readRelaySubtitle(url, signal) {
    if (typeof url !== 'string' || !url.startsWith(`${resolver.base}/`)) return '';
    if (signal?.aborted) return '';
    try {
      const parsed = new URL(url);
      if (!parsed.pathname.startsWith('/sub-vtt/') && !parsed.pathname.startsWith('/hls-relay/')) return '';
      const timeout = AbortSignal.timeout(5000);
      const combined = signal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([signal, timeout])
        : (signal || timeout);
      const response = await fetch(url, { signal: combined });
      return await readVttBody(response);
    } catch {
      return '';
    }
  }

  function useSubtitleReferences(viewing, stream) {
    viewing.referenceSubtitles = (Array.isArray(stream?.subtitles) ? stream.subtitles : [])
      .map(track => track?.url)
      .filter(url => typeof url === 'string' && url.startsWith(`${resolver.base}/`))
      .slice(0, 4);
  }
  const discoverMedia = createMediaDiscovery(
    session.fromPartition('kb-media-discovery', { cache: false }), matchesFilter, resolver.probePlaylist,
  );
  const siteSession = session.fromPartition('kb-site-browser');
  const embedHealth = new EmbedHealth({ entries: catalog.getSetting('embedHealth', null) });
  const persistEmbedHealth = () => {
    try { catalog.setSetting('embedHealth', embedHealth.toJSON()); } catch { /* Settings writes must not break playback. */ }
  };
  const registryHosts = new Map(EMBED_PROVIDERS.flatMap(provider =>
    provider.hosts.map(host => [host.replace(/^www\./, ''), provider])));
  const registryProviderIds = new Set(EMBED_PROVIDERS.map(provider => provider.id));
  // Bound automatic failover through registry embeds: each discovery attempt can
  // take 12s, so a longer list would stall playback for minutes.
  const MAX_PLAYBACK_REGISTRY_EMBEDS = 8;
  let win;
  let siteView;
  let active;
  let currentUserId = isSmoke ? 'user_smoke0001' : null;
  let authSequence = 0;
  let updater = null;
  let requestSequence = 0;
  let findController = null;
  let selectionController = null;
  let subtitleController = null;
  const maintenance = new AbortController();
  let maintenanceTask;
  let lastMaintenance = 0;
  let fullscreen = { active: false, target: null, mode: null, restoreWindow: false };

  function maintainSources() {
    if (maintenanceTask || maintenance.signal.aborted) return;
    lastMaintenance = Date.now();
    maintenanceTask = (async () => {
      const snapshot = await catalog.sources.sync();
      if (snapshot.checked) {
        await resolver.inspect(snapshot.items, catalog.probes(), maintenance.signal,
          (domain, checked, family, retry) => catalog.saveProbe.run(domain, checked, family, retry ?? null));
      }
    })().catch(() => {
      // The sync cache records the retry deadline and retains the prior directory.
    }).finally(() => { maintenanceTask = null; });
  }

  function sendFullscreen() {
    if (win && !win.isDestroyed()) {
      win.webContents.send('player:fullscreen', {
        active: fullscreen.active && fullscreen.target === 'app',
        target: fullscreen.target,
        mode: fullscreen.mode,
      });
    }
  }

  function sendSiteState() {
    if (!win || win.isDestroyed()) return;
    if (!siteView || siteView.view.webContents.isDestroyed()) {
      win.webContents.send('site:state', {
        open: false, url: '', title: '', loading: false,
        canGoBack: false, canGoForward: false, blocked: 0, fullscreen: false,
      });
      return;
    }
    const wc = siteView.view.webContents;
    win.webContents.send('site:state', {
      open: true,
      url: wc.getURL() || siteView.url,
      title: wc.getTitle() || siteView.title || '',
      loading: wc.isLoading(),
      canGoBack: wc.navigationHistory?.canGoBack?.() ?? wc.canGoBack(),
      canGoForward: wc.navigationHistory?.canGoForward?.() ?? wc.canGoForward(),
      blocked: siteView.blocked,
      fullscreen: Boolean(siteView.htmlFullScreen || (fullscreen.active && fullscreen.target === 'site')),
    });
  }

  function clampBounds(bounds) {
    if (!win || win.isDestroyed() || !bounds) return null;
    const [width, height] = win.getContentSize();
    const x = Math.max(0, Math.min(width, Math.round(bounds.x)));
    const y = Math.max(0, Math.min(height, Math.round(bounds.y)));
    return {
      x, y,
      width: Math.max(0, Math.min(width - x, Math.round(bounds.width))),
      height: Math.max(0, Math.min(height - y, Math.round(bounds.height))),
    };
  }

  function syncViewBounds() {
    if (!win || win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    if (siteView && !siteView.view.webContents.isDestroyed()) {
      const full = Boolean(siteView.htmlFullScreen || (fullscreen.active && fullscreen.target === 'site'));
      if (full) {
        siteView.view.setBounds({ x: 0, y: 0, width, height });
      } else if (siteView.bounds) {
        const clamped = clampBounds(siteView.bounds);
        if (clamped) siteView.view.setBounds(clamped);
      }
    }
  }

  function exitGuestHtmlFullscreen(viewState) {
    if (!viewState || viewState.view.webContents.isDestroyed()) return;
    viewState.htmlFullScreen = false;
    try {
      const frames = viewState.view.webContents.mainFrame?.framesInSubtree?.slice(0, 20) || [];
      for (const frame of frames) {
        void frame.executeJavaScript('if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); }').catch(() => {});
      }
    } catch {
      // Frame may already be navigating or destroyed.
    }
  }

  function setFullscreenState(target, enabled, mode = 'app') {
    if (!win || win.isDestroyed()) return false;
    if (enabled) {
      const wasActive = fullscreen.active;
      const restoreWindow = wasActive ? fullscreen.restoreWindow : !win.isFullScreen();
      fullscreen = { active: true, target, mode, restoreWindow };
      if (!win.isFullScreen()) win.setFullScreen(true);
      syncViewBounds();
      sendFullscreen();
      if (siteView) sendSiteState();
      return true;
    }

    const prev = fullscreen;
    if (target === 'site' && siteView?.htmlFullScreen) exitGuestHtmlFullscreen(siteView);
    fullscreen = { active: false, target: null, mode: null, restoreWindow: false };
    if (prev.restoreWindow && win.isFullScreen()) {
      win.setFullScreen(false);
    }
    syncViewBounds();
    sendFullscreen();
    if (siteView) sendSiteState();
    return false;
  }

  function attachSiteFullscreenListeners(state) {
    const target = 'site';
    const contents = state.view.webContents;
    contents.on('enter-html-full-screen', () => {
      if (siteView !== state) return;
      state.htmlFullScreen = true;
      setFullscreenState(target, true, 'html');
    });
    contents.on('leave-html-full-screen', () => {
      if (siteView !== state) return;
      state.htmlFullScreen = false;
      if (fullscreen.active && fullscreen.target === target) {
        setFullscreenState(target, false, 'html');
      } else {
        syncViewBounds();
        sendFullscreen();
        sendSiteState();
      }
    });
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'Escape' && fullscreen.active && fullscreen.target === target && !state.htmlFullScreen) {
        event.preventDefault();
        setFullscreenState(target, false, 'app');
      } else if (input.key === 'F11') {
        event.preventDefault();
        const isCurrentFull = Boolean(state.htmlFullScreen || (fullscreen.active && fullscreen.target === target));
        setFullscreenState(target, !isCurrentFull, 'app');
      }
    });
  }

  function closeSiteView() {
    if (!siteView) return;
    const old = siteView;
    siteView = null;
    if (fullscreen.active && fullscreen.target === 'site') {
      setFullscreenState('site', false, fullscreen.mode || 'app');
    }
    if (win && !win.isDestroyed()) win.contentView.removeChildView(old.view);
    if (!old.view.webContents.isDestroyed()) old.view.webContents.close({ waitForBeforeUnload: false });
    sendSiteState();
  }

  function blockCount(webContentsId) {
    if (siteView && !siteView.view.webContents.isDestroyed() && webContentsId === siteView.view.webContents.id) {
      siteView.blocked += 1;
      if (siteView.blocked === 1 || siteView.blocked % 5 === 0) sendSiteState();
    }
  }

  function matchesFilter(details, pageUrl) {
    const sourceUrl = details.frame?.parent?.url || details.referrer || pageUrl;
    return filters.match(Request.fromRawDetails({ url: details.url, type: details.resourceType, sourceUrl })).match;
  }

  siteSession.webRequest.onBeforeRequest((details, callback) => {
    const main = details.resourceType === 'mainFrame';
    if (!main && /^(blob:|data:|about:blank$)/.test(details.url)) return callback({});
    const allowed = publicHttps(details.url) && !matchesFilter(details, siteView?.url);
    if (!allowed) blockCount(details.webContentsId);
    callback({ cancel: !allowed });
  });
  siteSession.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: stripFullscreenPolicy(details.responseHeaders) });
  });
  siteSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'fullscreen'));
  siteSession.setPermissionCheckHandler((_contents, permission) => permission === 'fullscreen');
  siteSession.setDevicePermissionHandler(() => false);
  siteSession.on('will-download', (event, _item, webContents) => {
    event.preventDefault();
    blockCount(webContents?.id);
  });

  const imgCache = new Map();
  const imgInflight = new Map();
  let imgCacheBytes = 0;
  let imgActive = 0;
  const imgWaiters = [];

  function withImgSlot(task) {
    return new Promise((resolve, reject) => {
      const run = () => {
        imgActive += 1;
        Promise.resolve().then(task).then(resolve, reject).finally(() => {
          imgActive -= 1;
          const next = imgWaiters.shift();
          if (next) next();
        });
      };
      if (imgActive < MAX_IMG_CONCURRENCY) run();
      else imgWaiters.push(run);
    });
  }

  function cacheImage(target, entry) {
    if (entry.bytes.byteLength > MAX_IMG_CACHE_BYTES / 4) return;
    if (imgCache.has(target)) {
      imgCacheBytes -= imgCache.get(target).bytes.byteLength;
      imgCache.delete(target);
    }
    imgCache.set(target, entry);
    imgCacheBytes += entry.bytes.byteLength;
    while (imgCache.size > MAX_IMG_CACHE_ITEMS || imgCacheBytes > MAX_IMG_CACHE_BYTES) {
      const oldestKey = imgCache.keys().next().value;
      const oldest = imgCache.get(oldestKey);
      imgCache.delete(oldestKey);
      imgCacheBytes -= oldest.bytes.byteLength;
    }
  }

  const fapi = clerkConfig.fapiHost;
  allowClerkOrigin(session.defaultSession, fapi, APP_ORIGIN);
  const clerkScript = fapi ? ` https://${fapi} https://challenges.cloudflare.com https://*.protect.clerk.com` : '';
  const clerkConnect = fapi ? ` https://${fapi} https://*.protect.clerk.com:* https://clerk-telemetry.com https://*.clerk-telemetry.com` : '';
  const clerkFrames = fapi ? ` https://challenges.cloudflare.com https://*.protect.clerk.com` : '';
  const csp = [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline'${clerkScript}`,
    `style-src 'self' 'unsafe-inline'`,
    `img-src 'self' data: blob: https://images.metahub.space https://live.metahub.space https://episodes.metahub.space https://image.tmdb.org https://img.clerk.com`,
    `connect-src ${resolver.base}${clerkConnect}`,
    `media-src blob: ${resolver.base}`,
    "worker-src blob:",
    `frame-src 'self'${clerkFrames}`,
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join('; ');
  // The renderer's own files never change while the app runs, so they are read once
  // instead of from disk on every protocol request.
  const staticBodies = new Map();
  async function readStatic(path) {
    const cached = staticBodies.get(path);
    if (cached) return cached;
    const body = await readFile(join(__dirname, '..', path));
    staticBodies.set(path, body);
    return body;
  }
  protocol.handle('kb-app', async request => {
    const url = new URL(request.url);
    if (url.hostname === 'library' && url.pathname === '/img') {      const target = url.searchParams.get('u') || '';
      if (!publicHttps(target)) return new Response(null, { status: 400 });
      const cached = imgCache.get(target);
      if (cached) {
        imgCache.delete(target);
        imgCache.set(target, cached);
        return new Response(cached.bytes, {
          headers: {
            'Content-Type': cached.contentType,
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      }
      try {
        let task = imgInflight.get(target);
        if (!task) {
          task = withImgSlot(async () => {
            const upstream = await fetchSafeBytes(target, {
              headers: { 'User-Agent': BROWSER_UA, Accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.5' },
              timeoutMs: 6500,
              maxBytes: MAX_IMAGE_BYTES,
              extraInit: { referrerPolicy: 'no-referrer' },
              checkDns: true,
            });
            if (!upstream.ok || !upstream.bytes || !upstream.bytes.byteLength) return { status: 502 };
            const contentType = upstream.contentType.split(';')[0].trim().toLowerCase();
            if (!/^image\/(jpeg|jpg|png|webp|avif|gif)$/.test(contentType)) return { status: 415 };
            const entry = { bytes: upstream.bytes, contentType };
            cacheImage(target, entry);
            return { status: 200, entry };
          }).finally(() => imgInflight.delete(target));
          imgInflight.set(target, task);
        }
        const result = await task;
        if (result.status !== 200) return new Response(null, { status: result.status });
        return new Response(result.entry.bytes, {
          headers: {
            'Content-Type': result.entry.contentType,
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
          },
        });
      } catch {
        return new Response(null, { status: 502 });
      }
    }
    const item = url.hostname === 'library' && staticFiles.get(url.pathname);
    if (!item) return new Response(null, { status: 404 });
    let body = await readStatic(item[0]);
    if (url.pathname === '/') {
      body = body.toString('utf8').replace('<html lang="en">', `<html lang="en" class="${mica ? 'mica' : 'opaque'}">`);
    }
    return new Response(body, {
      headers: { 'Content-Type': item[1], 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' },
    });
  });

  function openSiteView(targetUrl, title = '') {
    if (!publicHttps(targetUrl)) throw new Error('Only public HTTPS streaming sites can open in-app.');
    if (siteView && !siteView.view.webContents.isDestroyed()) {
      siteView.url = targetUrl;
      siteView.blocked = 0;
      if (title) siteView.title = title;
      syncViewBounds();
      siteView.view.webContents.loadURL(targetUrl).catch(() => {});
      sendSiteState();
      return true;
    }
    const view = new WebContentsView({ webPreferences: {
      session: siteSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, autoplayPolicy: 'no-user-gesture-required',
    } });
    const state = { view, url: targetUrl, title, bounds: null, blocked: 0, htmlFullScreen: false };
    siteView = state;
    win.contentView.addChildView(view);
    const contents = view.webContents;
    attachSiteFullscreenListeners(state);
    contents.setWindowOpenHandler(() => { blockCount(contents.id); return { action: 'deny' }; });
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('will-navigate', (event, navUrl) => {
      if (!publicHttps(navUrl)) {
        event.preventDefault();
        blockCount(contents.id);
      }
    });
    const emit = () => { if (siteView === state) sendSiteState(); };
    contents.on('did-start-loading', emit);
    contents.on('did-stop-loading', emit);
    contents.on('did-navigate', (_event, navUrl) => {
      if (siteView === state) { state.url = navUrl; sendSiteState(); }
    });
    contents.on('did-navigate-in-page', (_event, navUrl) => {
      if (siteView === state) { state.url = navUrl; sendSiteState(); }
    });
    contents.on('page-title-updated', (_event, nextTitle) => {
      if (siteView === state) { state.title = nextTitle; sendSiteState(); }
    });
    contents.on('render-process-gone', () => {
      if (siteView === state) closeSiteView();
    });
    contents.loadURL(targetUrl).catch(() => {});
    sendSiteState();
    return true;
  }

  function handle(channel, operation) {
    ipcMain.handle(channel, (event, ...args) => {
      const frameUrl = String(event.senderFrame?.url || '').split('#')[0];
      if (event.sender !== win?.webContents || frameUrl !== APP_URL) throw new Error('Untrusted request');
      return operation(...args);
    });
  }

  handle('browse', (section, query, offset, type = 'movie') => {
    if (!['popular', 'new'].includes(section) || typeof query !== 'string' || query.length > 120 ||
        !['movie', 'series'].includes(type) || !Number.isInteger(offset) || offset < 0) throw new Error('Invalid catalog query');
    return catalog.browse(section, query.trim(), offset, type);
  });
  handle('browse:catalog', (opts = {}) => {
    const section = opts.section || 'popular';
    const query = typeof opts.filter === 'string' ? opts.filter : (typeof opts.query === 'string' ? opts.query : '');
    const type = opts.type || 'movie';
    const source = typeof opts.source === 'string' ? opts.source : 'all';
    const genre = typeof opts.genre === 'string' ? opts.genre.slice(0, 32) : '';
    const offset = Number.isInteger(opts.offset) && opts.offset >= 0 ? opts.offset : 0;
    const page = Number.isInteger(opts.page) && opts.page >= 1 ? opts.page : 1;
    if (!['popular', 'new'].includes(section) || query.length > 120 || !['movie', 'series'].includes(type)) {
      throw new Error('Invalid catalog query');
    }
    return catalog.browseCatalog({ section, query: query.trim(), offset, page, type, source, genre });
  });
  handle('search:local', (opts = {}) => {
    const query = typeof opts.query === 'string' ? opts.query.trim().slice(0, 120) : '';
    const type = ['movie', 'series'].includes(opts.type) ? opts.type : '';
    const genre = typeof opts.genre === 'string' ? opts.genre.slice(0, 32) : '';
    const limit = Number.isInteger(opts.limit) ? Math.min(Math.max(opts.limit, 1), 24) : 8;
    return query ? catalog.searchLocal(query, { type, genre, limit }) : [];
  });
  handle('providers:list', () => catalog.providers());
  handle('auth:config', () => ({
    publishableKey: clerkConfig.publishableKey,
    frontendApiHost: clerkConfig.fapiHost,
    smoke: isSmoke,
  }));
  handle('auth:set-user', async (id, token) => {
    if (id !== null && (typeof id !== 'string' || !/^user_[A-Za-z0-9]{6,}$/.test(id))) {
      throw new Error('Invalid user');
    }
    const request = ++authSequence;
    if (id !== null && !isSmoke && !(await verifyClerkSession(token, id, clerkConfig.fapiHost))) {
      throw new Error('Sign in could not be verified');
    }
    // A newer sign-in/sign-out request supersedes this one while verification ran.
    if (request !== authSequence) return true;
    if (id) {
      try {
        catalog.claimLegacyProfile(id);
      } catch (error) {
        console.error(error);
        throw new Error('Could not copy your existing library to this account.');
      }
    }
    if (currentUserId !== id) {
      requestSequence += 1;
      findController?.abort();
      selectionController?.abort();
      subtitleController?.abort();
      closeSiteView();
      active = null;
    }
    currentUserId = id;
    return true;
  });
  handle('movie:details', id => {
    if (!titleId(id)) throw new Error('Invalid movie');
    return catalog.movieDetails(id, currentUserId);
  });
  handle('series:details', id => {
    if (!titleId(id)) throw new Error('Invalid series');
    return catalog.seriesDetails(id, currentUserId);
  });
  handle('library', () => catalog.library(currentUserId));
  handle('library:save', (id, enabled) => {
    if (!titleId(id) || typeof enabled !== 'boolean') throw new Error('Invalid movie');
    return catalog.save(id, enabled, currentUserId);
  });
  handle('library:clear-progress', id => {
    if (!titleId(id) && !playbackKey(id)) throw new Error('Invalid title or episode');
    return catalog.clearPosition(id, currentUserId);
  });
  handle('library:mark-watched', (key, isWatched) => {
    if (!playbackKey(key) || typeof isWatched !== 'boolean') throw new Error('Invalid title or episode');
    return catalog.markWatched(key, isWatched, currentUserId);
  });
  handle('app:info', () => ({
    version: app.getVersion(),
    packaged: app.isPackaged,
    update: updater ? updater.getState() : { status: 'idle', version: app.getVersion(), availableVersion: null, message: '' },
  }));
  handle('update:check', () => updater ? updater.checkNow() : { status: 'dev', version: app.getVersion(), availableVersion: null, message: 'Auto-update runs in installed builds.' });
  handle('update:install', () => Boolean(updater?.installNow()));
  handle('sources', async force => {
    const list = await catalog.sources.read(force === true);
    const probes = catalog.probes();
    const direct = resolver.compatible(list.items, probes);
    const embeds = new Set(embedSources(list.items, 1).map(item => item.domain));
    const known = new Set(list.items.map(item => item.domain.replace(/^www\./, '')));
    const extraRow = (name, url, group, tags, mode) => {
      const { hostname } = new URL(url);
      return {
        name, listing: `${group}:${name.toLowerCase()}`, listingName: name, mirror: false, mirrorReference: false,
        url, domain: hostname, group, quality: '', serverCount: null, starred: false, superstar: false, tags, references: [],
        customAdapter: null, canBrowseInApp: publicHttps(url), mode,
      };
    };
    // Registry players and browse-only sites that FMHY does not list.
    const registryRows = EMBED_PROVIDERS.flatMap(provider => provider.hosts.slice(0, 1)
      .filter(host => !known.has(host.replace(/^www\./, '')))
      .map(host => extraRow(provider.name, `https://${host}/`, 'Embed Registry',
        [provider.tv ? 'Movies / TV' : 'Movies', provider.verified ? 'Verified route' : 'Unverified route'], 'embed')));
    const browseRows = BROWSE_SITES
      .filter(site => !known.has(new URL(site.url).hostname.replace(/^www\./, '')))
      .map(site => extraRow(site.name, site.url, 'Browse-only Sites', site.tags, 'listed'));
    // Existing FMHY rows for registry hosts also belong to the Embed Registry
    // group so the Media discovery filter finds them. Keep the group contiguous.
    const baseRows = [];
    const existingRegistryRows = [];
    for (const item of list.items) {
      const custom = findProviderByDomain(item.domain);
      const registry = registryHosts.get(item.domain.replace(/^www\./, ''));
      const directStream = Boolean(custom?.capabilities.directStream || direct.has(item.domain));
      const row = {
        ...item,
        group: registry && !directStream ? 'Embed Registry' : item.group,
        tags: registry && !directStream
          ? [...new Set([...(item.tags || []), registry.verified ? 'Verified route' : 'Unverified route'])]
          : item.tags,
        customAdapter: custom ? { id: custom.id, name: custom.name, maxQuality: custom.maxQuality, capabilities: custom.capabilities } : null,
        canBrowseInApp: publicHttps(item.url),
        mode: directStream ? 'direct'
          : registry || embeds.has(item.domain) ? 'embed'
          : canCheckAdapter(item) && !probes.has(item.domain) ? 'pending' : 'listed',
      };
      if (row.group === 'Embed Registry') existingRegistryRows.push(row);
      else baseRows.push(row);
    }
    return { ...list, items: [...baseRows, ...existingRegistryRows, ...registryRows, ...browseRows] };
  });
  handle('sources:website', () => shell.openExternal(FMHY_PAGE));
  handle('sources:open', url => {
    if (!publicHttps(url)) throw new Error('Invalid external URL.');
    return shell.openExternal(url);
  });
  const getPreferredAudio = () => normalizeAudioPreference(catalog.getSetting('preferredAudio', 'en'));
  handle('settings:audio', () => getPreferredAudio());
  handle('settings:set-audio', lang => {
    if (typeof lang !== 'string' || lang.length > 32) throw new Error('Invalid audio language');
    const normalized = normalizeAudioPreference(lang);
    catalog.setSetting('preferredAudio', normalized);
    return normalized;
  });

  // Rebuild registry candidates after a bench so the next domain for the same
  // provider becomes selectable without starting a new source search.
  function refreshRegistrySources(viewing) {
    if (!viewing?.media || !win || win.isDestroyed()) return;
    const registry = buildEmbedSources({
      tmdbId: viewing.media.title.tmdbId, episode: viewing.media.episode, health: embedHealth,
    });
    const candidates = embedSources([], viewing.media.title.tmdbId, viewing.media.episode, registry, embedHealth);
    const existing = new Set(viewing.sources.map(item => item.url));
    // Only expose the alternate domain of a provider already in play; the rest
    // stay outside the bounded automatic list.
    const attempted = new Set(viewing.sources.flatMap(item => {
      // A custom embed can share a registry host, so its health identity (not
      // its display providerId) decides which provider's alternate to append.
      const healthProvider = item.healthKey?.split('@')[0];
      const provider = registryProviderIds.has(healthProvider) ? healthProvider : item.providerId;
      return provider ? [provider] : [];
    }));
    const additions = candidates.filter(item => attempted.has(item.providerId) && !existing.has(item.url));
    if (!additions.length) return;
    viewing.sources.push(...additions);
    win.webContents.send('player:sources', { id: viewing.id, appended: additions.map(serializeSource) });
  }

  handle('play:find', async id => {
    if (!playbackKey(id)) throw new Error('Invalid title or episode');
    const userId = currentUserId;
    requestSequence += 1;
    const sequence = requestSequence;
    findController?.abort();
    selectionController?.abort();
    subtitleController?.abort();
    subtitleController = null;
    const controller = new AbortController();
    findController = controller;
    closeSiteView();
    active = null;
    // A title opened long after the last sweep gets a fresh source check in the
    // background so newly healthy adapters are pulling by the next play.
    if (Date.now() - lastMaintenance > 30 * 60_000) maintainSources();
    let [media, directory] = await Promise.all([catalog.playback(id), catalog.sources.read()]);
    if (sequence !== requestSequence || controller.signal.aborted) return null;
    if (!media.title.tmdbId && typeof catalog.enrichMissingTmdb === 'function') {
      const enriched = await catalog.enrichMissingTmdb(media.title, { signal: controller.signal }).catch(() => media.title);
      if (sequence !== requestSequence || controller.signal.aborted) return null;
      if (enriched && enriched !== media.title) {
        media = { ...media, title: enriched, providerRefs: enriched.providers || media.providerRefs };
      }
    }
    const earlySources = [];
    const preferredAudio = getPreferredAudio();
    const found = await resolver.find(media, directory.items, catalog.probes(), {
      signal: controller.signal,
      onMore: extra => {
        if (sequence !== requestSequence || controller.signal.aborted) return;
        if (!active) {
          earlySources.push(...extra);
          return;
        }
        const existingUrls = new Set(active.sources.map(item => item.url));
        const additions = rankSources(extra.filter(item => item?.url && !existingUrls.has(item.url)), { preferredAudio });
        if (!additions.length) return;
        active.sources.push(...additions);
        if (win && !win.isDestroyed()) {
          win.webContents.send('player:sources', { id, appended: additions.map(serializeSource) });
        }
      },
    }).catch(() => []);
    const direct = [...found.filter(item => item.type !== 'embed'), ...earlySources];
    const customEmbeds = found.filter(item => item.type === 'embed');
    const registryAll = buildEmbedSources({ tmdbId: media.title.tmdbId, episode: media.episode, health: embedHealth });
    const registryEmbeds = registryAll.slice(0, MAX_PLAYBACK_REGISTRY_EMBEDS);
    const embeds = embedSources(directory.items, media.title.tmdbId, media.episode, [...customEmbeds, ...registryEmbeds], embedHealth);
    // A series landing page cannot identify the selected episode.
    const siteFallbacks = (media.episode ? [] : media.providerRefs || [])
      .filter(ref => ref?.pageUrl && publicHttps(ref.pageUrl))
      .map(ref => ({
        type: 'site',
        source: ref.name || ref.id,
        providerId: ref.id,
        domain: ref.domain || new URL(ref.pageUrl).hostname,
        height: 0,
        qualityLabel: 'Provider link',
        url: ref.pageUrl,
      }));
    const sources = rankSources([...direct, ...embeds, ...siteFallbacks], { preferredAudio });
    if (sequence !== requestSequence || controller.signal.aborted) return null;
    const position = catalog.position(id, userId);
    active = { id, sources, media, registryAll, registryShown: registryEmbeds.length };
    return {
      sources: sources.map(serializeSource),
      resume: media.episode && watched(position) ? null : position, next: media.next,
    };
  });
  // Only the first registry batch is listed up front so the automatic
  // failover stays bounded. When the player exhausts it, append the next
  // batch; providers beyond the first batch may be the only ones carrying
  // this title, and a hard cap would silently hide them.
  handle('play:more', id => {
    const viewing = active;
    if (viewing?.id !== id || !Array.isArray(viewing.registryAll)) return 0;
    const existing = new Set(viewing.sources.map(item => item.url));
    let additions = [];
    while (viewing.registryShown < viewing.registryAll.length && !additions.length) {
      const batch = viewing.registryAll.slice(viewing.registryShown, viewing.registryShown + MAX_PLAYBACK_REGISTRY_EMBEDS);
      viewing.registryShown += batch.length;
      additions = embedSources([], viewing.media.title.tmdbId, viewing.media.episode, batch, embedHealth)
        .filter(item => !existing.has(item.url));
    }
    if (!additions.length) return 0;
    viewing.sources.push(...additions);
    if (win && !win.isDestroyed()) {
      win.webContents.send('player:sources', { id: viewing.id, appended: additions.map(serializeSource) });
    }
    return additions.length;
  });
  handle('play:select', async (id, index) => {
    const viewing = active;
    if (viewing?.id !== id || !Number.isInteger(index) || !viewing.sources[index]) return null;
    selectionController?.abort();
    viewing.selectionGeneration = (viewing.selectionGeneration || 0) + 1;
    subtitleController?.abort();
    const subtitleRequest = new AbortController();
    subtitleController = subtitleRequest;
    viewing.subtitleController = subtitleRequest;
    const chosen = viewing.sources[index];
    viewing.referenceSubtitles = [];
    if (chosen.type === 'hls' || chosen.type === 'file') {
      useSubtitleReferences(viewing, chosen);
      return chosen;
    }
    if (chosen.healthKey && embedHealth.isBenched(chosen.healthKey)) return null;
    const controller = new AbortController();
    selectionController = controller;
    const started = Date.now();
    // Discovery has already failed for this title, so the viewer has been waiting:
    // the next attempt gets a shorter window before the player moves on.
    const failover = (viewing.selectionFailures || 0) > 0;
    const outcome = await discoverMedia(chosen, controller.signal,
      failover ? { timeoutMs: DISCOVERY_FAILOVER_TIMEOUT } : undefined);
    const media = outcome?.media ?? null;
    if (active === viewing && !controller.signal.aborted) {
      viewing.selectionFailures = media ? 0 : (viewing.selectionFailures || 0) + 1;
    }
    // A superseded selection says nothing about the provider, so only a finished attempt counts.
    if (chosen.healthKey && active === viewing && !controller.signal.aborted) {
      if (media) {
        embedHealth.recordSuccess(chosen.healthKey, Date.now() - started);
        persistEmbedHealth();
      } else if (outcome?.hostFailure) {
        // Title-specific misses and challenge pages do not bench a healthy host.
        embedHealth.recordFailure(chosen.healthKey);
        persistEmbedHealth();
        if (embedHealth.isBenched(chosen.healthKey)) refreshRegistrySources(viewing);
      }
    }
    if (!media || active !== viewing || controller.signal.aborted) return null;
    const audioLanguages = Array.isArray(media.audioLanguages) && media.audioLanguages.length
      ? media.audioLanguages
      : (Array.isArray(chosen.audioLanguages) ? chosen.audioLanguages : []);
    const stream = { ...resolver.relayDirectStream({ ...chosen, ...media, audioLanguages }), discovered: true };
    viewing.sources[index] = stream;
    useSubtitleReferences(viewing, stream);
    return stream;
  });
  handle('subtitles:search', async (id, options = {}) => {
    const viewing = active;
    if (!viewing || viewing.id !== id || !viewing.media) return { tracks: [] };
    const generation = viewing.selectionGeneration;
    const current = () => active === viewing && viewing.selectionGeneration === generation;
    const duration = Number(options.duration);
    const fps = Number(options.fps);
    const language = typeof options.language === 'string' && /^[a-z]{2,3}$/i.test(options.language)
      ? options.language.toLowerCase() : 'en';
    const signal = viewing.subtitleController?.signal;
    if (signal?.aborted) return { tracks: [] };
    const references = (await Promise.all((viewing.referenceSubtitles || [])
      .slice(0, 3)
      .map(url => readRelaySubtitle(url, signal))))
      .filter(Boolean);
    if (!current()) return { tracks: [] };
    if (typeof options.reference === 'string' && Buffer.byteLength(options.reference) <= MAX_VTT_BYTES &&
        /^\s*WEBVTT/i.test(options.reference)) {
      references.push(options.reference);
    }
    let found = null;
    try {
      found = await subtitleService.find({
        title: viewing.media.title,
        episode: viewing.media.episode,
        language,
        fps: Number.isFinite(fps) && fps >= 10 && fps <= 120 ? fps : 0,
        duration: Number.isFinite(duration) && duration > 0 ? Math.min(duration, 6 * 3600) : 0,
        references,
        signal,
      });
    } catch (error) {
      console.warn('OpenSubtitles lookup failed:', error?.message || error);
      return { tracks: [], failed: true };
    }
    if (!found || !current()) return { tracks: [] };
    if (found.failed) return { tracks: [], failed: true };
    let url;
    try {
      url = resolver.storeSubtitle(found.text);
    } catch {
      return { tracks: [] };
    }
    return {
      tracks: [{
        url,
        label: found.label,
        language: found.language,
        source: 'opensubtitles',
        offset: found.offset,
        scale: found.scale,
        score: found.score,
        synced: found.synced,
        syncSource: found.syncSource,
        release: String(found.release || '').slice(0, 200),
      }],
    };
  });
  handle('play:fullscreen', enabled => {
    const next = typeof enabled === 'boolean' ? enabled : !(fullscreen.active && fullscreen.target === 'app');
    if (next && !active) return false;
    return setFullscreenState('app', next, 'app');
  });
  handle('play:progress', (id, seconds, duration) => {
    if (active?.id === id) catalog.progress(id, seconds, duration, currentUserId);
  });
  handle('play:close', () => {
    requestSequence += 1;
    findController?.abort();
    findController = null;
    selectionController?.abort();
    selectionController = null;
    subtitleController?.abort();
    subtitleController = null;
    if (fullscreen.active && fullscreen.target === 'app') {
      setFullscreenState('app', false, fullscreen.mode || 'app');
    }
    active = null;
  });

  // In-App Ad-Blocked Site Browser IPC (supports nepu.io and all FMHY streaming sites)
  handle('site:open', (url, title = '') => openSiteView(url, title));
  handle('site:navigate', url => {
    if (!siteView || siteView.view.webContents.isDestroyed() || !publicHttps(url)) return false;
    siteView.url = url;
    void siteView.view.webContents.loadURL(url).catch(() => {});
    return true;
  });
  handle('site:back', () => {
    if (!siteView || siteView.view.webContents.isDestroyed()) return false;
    const wc = siteView.view.webContents;
    if (wc.navigationHistory?.canGoBack?.()) { wc.navigationHistory.goBack(); return true; }
    if (wc.canGoBack()) { wc.goBack(); return true; }
    return false;
  });
  handle('site:forward', () => {
    if (!siteView || siteView.view.webContents.isDestroyed()) return false;
    const wc = siteView.view.webContents;
    if (wc.navigationHistory?.canGoForward?.()) { wc.navigationHistory.goForward(); return true; }
    if (wc.canGoForward()) { wc.goForward(); return true; }
    return false;
  });
  handle('site:reload', () => {
    if (!siteView || siteView.view.webContents.isDestroyed()) return false;
    siteView.view.webContents.reload();
    return true;
  });
  handle('site:bounds', bounds => {
    if (!siteView || !bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]))) return;
    siteView.bounds = bounds;
    syncViewBounds();
  });
  handle('site:fullscreen', enabled => {
    if (!siteView) return false;
    const next = typeof enabled === 'boolean' ? enabled : !(siteView.htmlFullScreen || (fullscreen.active && fullscreen.target === 'site'));
    return setFullscreenState('site', next, 'app');
  });
  handle('site:close', () => {
    closeSiteView();
    return true;
  });

  function restoredWindowOptions() {
    const defaults = { width: 1360, height: 900 };
    if (isSmoke) return { ...defaults, maximized: false };
    const saved = catalog.getSetting('windowBounds', null);
    if (!saved || !Number.isFinite(saved.width) || !Number.isFinite(saved.height)) return { ...defaults, maximized: false };
    const width = Math.max(820, Math.round(saved.width));
    const height = Math.max(580, Math.round(saved.height));
    const hasCoords = Number.isFinite(saved.x) && Number.isFinite(saved.y);
    if (!hasCoords) return { width, height, maximized: Boolean(saved.maximized) };
    const x = Math.round(saved.x);
    const y = Math.round(saved.y);
    const visible = screen.getAllDisplays().some(({ workArea }) =>
      x + width > workArea.x + 100 && x < workArea.x + workArea.width - 100 &&
      y + height > workArea.y + 80 && y < workArea.y + workArea.height - 80
    );
    return visible ? { x, y, width, height, maximized: Boolean(saved.maximized) } : { width, height, maximized: Boolean(saved.maximized) };
  }

  let saveBoundsTimer = null;
  function persistWindowBounds() {
    if (isSmoke || !win || win.isDestroyed() || win.isFullScreen()) return;
    const maximized = win.isMaximized();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    try {
      catalog.setSetting('windowBounds', { ...bounds, maximized });
    } catch {
      // Ignore DB write issues during shutdown.
    }
  }
  function schedulePersistBounds() {
    if (isSmoke) return;
    clearTimeout(saveBoundsTimer);
    saveBoundsTimer = setTimeout(persistWindowBounds, 300);
  }

  const initialBounds = restoredWindowOptions();
  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: initialBounds.width, height: initialBounds.height,
    ...(Number.isFinite(initialBounds.x) ? { x: initialBounds.x, y: initialBounds.y } : {}),
    minWidth: 820, minHeight: 580,
    backgroundColor: mica ? '#00000000' : '#0d1016', show: !isSmoke, title: 'KB Movies',
    icon: join(__dirname, '..', 'assets', 'icon.ico'),
    autoHideMenuBar: true,
    ...(mica ? { backgroundMaterial: 'mica' } : {}),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#e9ebef', height: TITLEBAR_HEIGHT },
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: join(__dirname, '../app-build/preload.cjs'), autoplayPolicy: 'no-user-gesture-required',
      backgroundThrottling: !isSmoke,
    },
  });
  if (initialBounds.maximized && !isSmoke) win.maximize();
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'F11') {
      if (siteView) {
        event.preventDefault();
        const isFull = Boolean(siteView.htmlFullScreen || (fullscreen.active && fullscreen.target === 'site'));
        setFullscreenState('site', !isFull, 'app');
      } else if (active) {
        event.preventDefault();
        if (win.isFullScreen() && !fullscreen.active) {
          // Direct <video> is in native HTML5 fullscreen; exit it cleanly via the renderer.
          void win.webContents.executeJavaScript('if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); }').catch(() => {});
          return;
        }
        setFullscreenState('app', !(fullscreen.active && fullscreen.target === 'app'), 'app');
      }
    }
  });
  win.on('enter-full-screen', () => syncViewBounds());
  win.on('resize', () => { syncViewBounds(); schedulePersistBounds(); });
  win.on('move', schedulePersistBounds);
  win.on('maximize', schedulePersistBounds);
  win.on('unmaximize', schedulePersistBounds);
  win.on('close', persistWindowBounds);
  win.on('leave-full-screen', () => {
    if (siteView?.htmlFullScreen) exitGuestHtmlFullscreen(siteView);
    if (fullscreen.active) {
      fullscreen = { active: false, target: null, mode: null, restoreWindow: false };
      sendFullscreen();
      if (siteView) sendSiteState();
    }
    syncViewBounds();
  });
  win.on('closed', () => {
    clearTimeout(saveBoundsTimer);
    findController?.abort();
    selectionController?.abort();
    subtitleController?.abort();
    closeSiteView();
    win = null;
  });
  const sourceTimer = isSmoke ? null : setInterval(maintainSources, 10 * 60_000);
  sourceTimer?.unref();
  let startupTimer = null;
  app.on('before-quit', () => {
    maintenance.abort();
    findController?.abort();
    clearTimeout(saveBoundsTimer);
    clearTimeout(startupTimer);
    clearInterval(sourceTimer);
    selectionController?.abort();
    subtitleController?.abort();
    closeSiteView();
    resolver.close();
  });
  await win.loadURL(APP_URL);
  if (!isSmoke) {
    // Both of these are background work. Starting them after the window has loaded
    // keeps the launch catalog off the same sockets and disk.
    startupTimer = setTimeout(() => {
      startupTimer = null;
      pruneCache();
      maintainSources();
    }, STARTUP_MAINTENANCE_DELAY);
    startupTimer.unref?.();
    updater = require('./updater.cjs').startAutoUpdate(state => {
      if (win && !win.isDestroyed()) win.webContents.send('update:status', state);
    });
  }

  if (isSmoke) {
    try {
      await require('./smoke.cjs').smokeTest({
        contents: win.webContents, catalog, resolver, live: liveSmoke, series: seriesSmoke, matchesFilter,
      });
    } finally {
      win.destroy();
      resolver.close();
      catalog.db.close();
      await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
    }
    app.exit(0);
  }
}

app.whenReady().then(() => { if (isPrimaryInstance) return launch(); }).catch(error => {
  console.error(error);
  app.exit(1);
});
app.on('before-quit', () => { try { clerkBridge.cleanup(); } catch { /* already torn down */ } });
app.on('window-all-closed', () => { if (!isSmoke) app.quit(); });
