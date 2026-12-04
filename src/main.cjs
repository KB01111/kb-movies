const { app, BrowserWindow, WebContentsView, nativeTheme, protocol, ipcMain, session, shell, screen } = require('electron');
const { FiltersEngine, Request } = require('@ghostery/adblocker');
const { readFile, mkdir, mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { release, tmpdir } = require('node:os');
const { isIP } = require('node:net');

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

protocol.registerSchemesAsPrivileged([{
  scheme: 'kb-app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);

const staticFiles = new Map([
  ['/', ['src/ui/index.html', 'text/html']],
  ['/ui.css', ['src/ui/ui.css', 'text/css']],
  ['/ui.js', ['src/ui/ui.js', 'text/javascript']],
  ['/hls.js', ['app-build/hls.js', 'text/javascript']],
  ['/icon.svg', ['assets/icon.svg', 'image/svg+xml']],
]);

const mediaProbe = `(() => {
  const videos = [...document.querySelectorAll('video')].filter(v => v.readyState >= 2 && v.videoHeight > 0 && v.duration > 0);
  const v = videos.sort((a, b) => Number(a.paused) - Number(b.paused) || b.videoWidth - a.videoWidth)[0];
  return v ? { height: v.videoHeight, seconds: v.currentTime, duration: v.duration, paused: v.paused, ended: v.ended } : null;
})()`;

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

async function launch() {
  const { Catalog } = await import('./catalog.mjs');
  const { titleId, playbackKey, watched } = await import('./episodes.mjs');
  const { FMHY_PAGE } = await import('./fmhy-directory.mjs');
  const { canCheckAdapter, embedSources, rankSources } = await import('./selection.mjs');
  const { findProviderByDomain } = await import('./providers/registry.mjs');
  const { fetchSafeBytes } = await import('./providers/http.mjs');
  const { createResolver } = require('../app-build/resolver.cjs');
  const temporary = isSmoke ? await mkdtemp(join(tmpdir(), 'kb-movies-smoke-')) : null;
  const dataDir = temporary ?? app.getPath('userData');
  await mkdir(dataDir, { recursive: true });
  const catalog = new Catalog(join(dataDir, 'movies.sqlite'));
  if (!isSmoke) {
    try { catalog.pruneCache(); } catch { /* ignore maintenance errors */ }
  }
  const resolver = await createResolver();
  const filterPackage = await readFile(join(__dirname, '../app-build/filters.bin'));
  const filters = FiltersEngine.deserialize(new Uint8Array(filterPackage));
  const playerSession = session.fromPartition('kb-embedded-player');
  let win;
  let embed;
  let siteView;
  let active;
  let updater = null;
  let requestSequence = 0;
  let findController = null;
  const maintenance = new AbortController();
  let maintenanceTask;
  let fullscreen = { active: false, target: null, mode: null, restoreWindow: false };

  function maintainSources() {
    if (maintenanceTask || maintenance.signal.aborted) return;
    maintenanceTask = (async () => {
      const snapshot = await catalog.sources.sync();
      if (snapshot.checked) {
        await resolver.inspect(snapshot.items, catalog.probes(), maintenance.signal,
          (domain, checked, family) => catalog.saveProbe.run(domain, checked, family));
      }
    })().catch(() => {
      // The sync cache records the retry deadline and retains the prior directory.
    }).finally(() => { maintenanceTask = null; });
  }

  function sendStatus(data) {
    if (win && !win.isDestroyed() && active) win.webContents.send('player:status', { id: active.id, ...data });
  }

  function sendFullscreen() {
    if (win && !win.isDestroyed()) {
      win.webContents.send('player:fullscreen', {
        active: fullscreen.active && (fullscreen.target === 'embed' || fullscreen.target === 'app'),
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
    if (embed && !embed.view.webContents.isDestroyed()) {
      const full = Boolean(embed.htmlFullScreen || (fullscreen.active && fullscreen.target === 'embed'));
      if (full) {
        embed.view.setBounds({ x: 0, y: 0, width, height });
      } else if (active?.bounds) {
        const clamped = clampBounds(active.bounds);
        if (clamped) embed.view.setBounds(clamped);
      }
    }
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
    if (target === 'embed' && embed?.htmlFullScreen) exitGuestHtmlFullscreen(embed);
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

  function attachFullscreenListeners(state, target) {
    const contents = state.view.webContents;
    contents.on('enter-html-full-screen', () => {
      if ((target === 'embed' && embed !== state) || (target === 'site' && siteView !== state)) return;
      state.htmlFullScreen = true;
      setFullscreenState(target, true, 'html');
    });
    contents.on('leave-html-full-screen', () => {
      if ((target === 'embed' && embed !== state) || (target === 'site' && siteView !== state)) return;
      state.htmlFullScreen = false;
      if (fullscreen.active && fullscreen.target === target) {
        setFullscreenState(target, false, 'html');
      } else {
        syncViewBounds();
        sendFullscreen();
        if (target === 'site') sendSiteState();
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

  function dropEmbed() {
    if (!embed) return;
    const old = embed;
    embed = null;
    clearInterval(old.interval);
    if (old.lastPosition) catalog.progress(old.id, old.lastPosition.seconds, old.lastPosition.duration);
    if (fullscreen.active && fullscreen.target === 'embed') {
      setFullscreenState('embed', false, fullscreen.mode || 'app');
    }
    if (win && !win.isDestroyed()) win.contentView.removeChildView(old.view);
    if (!old.view.webContents.isDestroyed()) old.view.webContents.close({ waitForBeforeUnload: false });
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
      return;
    }
    if (!active) return;
    active.blocked += 1;
    if (active.blocked === 1 || active.blocked % 5 === 0) sendStatus({ blocked: active.blocked });
  }

  function publicHttps(value) {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
        url.hostname.includes('.') && !isIP(url.hostname) &&
        !/\.(localhost|local|internal|lan|test)$/i.test(url.hostname);
    } catch {
      return false;
    }
  }

  function matchesFilter(details) {
    const isSite = siteView && !siteView.view.webContents.isDestroyed() && details.webContentsId === siteView.view.webContents.id;
    const sourceUrl = details.frame?.parent?.url || (isSite ? siteView.url : embed?.source.url) || details.referrer;
    return filters.match(Request.fromRawDetails({ url: details.url, type: details.resourceType, sourceUrl })).match;
  }

  playerSession.webRequest.onBeforeRequest((details, callback) => {
    const main = details.resourceType === 'mainFrame';
    if (!main && /^(blob:|data:|about:blank$)/.test(details.url)) return callback({});
    const isSite = siteView && !siteView.view.webContents.isDestroyed() && details.webContentsId === siteView.view.webContents.id;
    let allowed = publicHttps(details.url);
    if (allowed && main) {
      allowed = isSite ? !matchesFilter(details) : new URL(details.url).hostname === embed?.source.host;
    }
    if (allowed && !main) allowed = !matchesFilter(details);
    if (!allowed) blockCount(details.webContentsId);
    callback({ cancel: !allowed });
  });
  playerSession.webRequest.onHeadersReceived((details, callback) => {
    callback({ responseHeaders: stripFullscreenPolicy(details.responseHeaders) });
  });
  // Allow HTML5 fullscreen requests inside embedded players and in-app site browser while keeping all other permissions denied.
  playerSession.setPermissionRequestHandler((_contents, permission, callback) => callback(permission === 'fullscreen'));
  playerSession.setPermissionCheckHandler((_contents, permission) => permission === 'fullscreen');
  playerSession.setDevicePermissionHandler(() => false);
  playerSession.on('will-download', (event, _item, webContents) => {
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

  const csp = `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://images.metahub.space https://live.metahub.space https://episodes.metahub.space https://image.tmdb.org; connect-src ${resolver.base}; media-src blob: ${resolver.base}; worker-src blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
  protocol.handle('kb-app', async request => {
    const url = new URL(request.url);
    if (url.hostname === 'library' && url.pathname === '/img') {
      const target = url.searchParams.get('u') || '';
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
    let body = await readFile(join(__dirname, '..', item[0]));
    if (url.pathname === '/') {
      body = body.toString('utf8').replace('<html lang="en">', `<html lang="en" class="${mica ? 'mica' : 'opaque'}">`);
    }
    return new Response(body, {
      headers: { 'Content-Type': item[1], 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' },
    });
  });

  function showEmbed(source) {
    closeSiteView();
    const viewing = active;
    const view = new WebContentsView({ webPreferences: {
      session: playerSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, autoplayPolicy: 'no-user-gesture-required',
    } });
    const state = { source, view, id: viewing.id, interval: null, probing: false, ready: false, htmlFullScreen: false };
    embed = state;
    win.contentView.addChildView(view);
    syncViewBounds();
    const contents = view.webContents;
    attachFullscreenListeners(state, 'embed');
    contents.setWindowOpenHandler(() => { blockCount(contents.id); return { action: 'deny' }; });
    contents.on('will-navigate', event => { event.preventDefault(); blockCount(contents.id); });
    contents.on('will-redirect', event => {
      if (event.isMainFrame && (!publicHttps(event.url) || new URL(event.url).hostname !== source.host)) event.preventDefault();
    });
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('render-process-gone', () => {
      if (embed === state) {
        if (fullscreen.active && fullscreen.target === 'embed') setFullscreenState('embed', false, fullscreen.mode || 'app');
        sendStatus({ failed: true });
      }
    });
    contents.loadURL(source.url).catch(() => { if (embed === state) sendStatus({ failed: true }); });
    state.interval = setInterval(async () => {
      if (embed !== state || state.probing || contents.isDestroyed()) return;
      state.probing = true;
      try {
        const frames = contents.mainFrame.framesInSubtree.slice(0, 20);
        const result = await Promise.all(frames.map(frame => Promise.race([
          frame.executeJavaScript(mediaProbe).catch(() => null),
          new Promise(resolve => setTimeout(() => resolve(null), 1200)),
        ])));
        if (embed !== state) return;
        const media = result.find(item => item && !item.paused) ?? result.find(Boolean);
        if (media && Number.isFinite(media.height) && media.height > 0) {
          if (!state.ready || media.height !== state.height) {
            sendStatus({ ready: true, height: media.height });
            state.height = media.height;
          }
          if (!state.ready && viewing.resume && media.seconds < 15) {
            const frame = frames[result.indexOf(media)];
            const seconds = Math.floor(viewing.resume.seconds);
            if (Number.isFinite(seconds) && seconds > 0 && seconds < media.duration - 15) {
              void frame.executeJavaScript(`{ const video = [...document.querySelectorAll('video')].find(v => v.videoHeight > 0 && v.duration > ${seconds}); if (video) video.currentTime = ${seconds}; }`).catch(() => {});
            }
          }
          state.ready = true;
          if (Number.isFinite(media.seconds) && Number.isFinite(media.duration) && media.duration > 0) {
            if (!media.paused && media.seconds > 0) {
              state.lastPosition = media;
              if ((state.savedAt ?? 0) < Date.now() - 5000) {
                catalog.progress(viewing.id, media.seconds, media.duration);
                state.savedAt = Date.now();
              }
            } else if (viewing.episode && media.ended && state.lastPosition && !state.ended &&
                media.duration === state.lastPosition.duration && watched(media)) {
              state.ended = true;
              state.lastPosition = { ...media, seconds: media.duration };
              catalog.progress(viewing.id, media.duration, media.duration);
              sendStatus({ ended: true });
            }
          }
        }
      } catch {
        // Frame trees can change while a provider loads its nested player.
      } finally {
        state.probing = false;
      }
    }, 1500);
  }

  function openSiteView(targetUrl, title = '') {
    if (!publicHttps(targetUrl)) throw new Error('Only public HTTPS streaming sites can open in-app.');
    dropEmbed();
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
      session: playerSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, autoplayPolicy: 'no-user-gesture-required',
    } });
    const state = { view, url: targetUrl, title, bounds: null, blocked: 0, htmlFullScreen: false };
    siteView = state;
    win.contentView.addChildView(view);
    const contents = view.webContents;
    attachFullscreenListeners(state, 'site');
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
      if (event.sender !== win?.webContents || event.senderFrame?.url !== APP_URL) throw new Error('Untrusted request');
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
  handle('movie:details', id => {
    if (!titleId(id)) throw new Error('Invalid movie');
    return catalog.movieDetails(id);
  });
  handle('series:details', id => {
    if (!titleId(id)) throw new Error('Invalid series');
    return catalog.seriesDetails(id);
  });
  handle('library', () => catalog.library());
  handle('library:save', (id, enabled) => {
    if (!titleId(id) || typeof enabled !== 'boolean') throw new Error('Invalid movie');
    return catalog.save(id, enabled);
  });
  handle('library:clear-progress', id => {
    if (!titleId(id) && !playbackKey(id)) throw new Error('Invalid title or episode');
    return catalog.clearPosition(id);
  });
  handle('library:mark-watched', (key, isWatched) => {
    if (!playbackKey(key) || typeof isWatched !== 'boolean') throw new Error('Invalid title or episode');
    return catalog.markWatched(key, isWatched);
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
    return { ...list, items: list.items.map(item => {
      const custom = findProviderByDomain(item.domain);
      return {
        ...item,
        customAdapter: custom ? { id: custom.id, name: custom.name, maxQuality: custom.maxQuality, capabilities: custom.capabilities } : null,
        canBrowseInApp: publicHttps(item.url),
        mode: custom?.capabilities.directStream || direct.has(item.domain) ? 'direct'
          : embeds.has(item.domain) ? 'embed'
          : canCheckAdapter(item) && !probes.has(item.domain) ? 'pending' : 'listed',
      };
    }) };
  });
  handle('sources:website', () => shell.openExternal(FMHY_PAGE));
  handle('sources:open', url => {
    if (!publicHttps(url)) throw new Error('Invalid external URL.');
    return shell.openExternal(url);
  });

  function serializeSource({ host, ...item }) {
    return item.type === 'embed'
      ? { source: item.source, domain: item.domain, type: item.type, height: 0, qualityLabel: item.qualityLabel || 'Embed' }
      : item;
  }

  handle('play:find', async id => {
    if (!playbackKey(id)) throw new Error('Invalid title or episode');
    requestSequence += 1;
    const sequence = requestSequence;
    findController?.abort();
    const controller = new AbortController();
    findController = controller;
    dropEmbed();
    closeSiteView();
    active = null;
    const [media, directory] = await Promise.all([catalog.playback(id), catalog.sources.read()]);
    if (sequence !== requestSequence || controller.signal.aborted) return null;
    const found = await resolver.find(media, directory.items, catalog.probes(), {
      signal: controller.signal,
      onMore: extra => {
        if (sequence !== requestSequence || controller.signal.aborted || !active || active.id !== id) return;
        const existingUrls = new Set(active.sources.map(item => item.url));
        const additions = rankSources(extra.filter(item => item?.url && !existingUrls.has(item.url)));
        if (!additions.length) return;
        active.sources.push(...additions);
        if (win && !win.isDestroyed()) {
          win.webContents.send('player:sources', { id, appended: additions.map(serializeSource) });
        }
      },
    }).catch(() => []);
    const direct = found.filter(item => item.type !== 'embed');
    const customEmbeds = found.filter(item => item.type === 'embed');
    const embeds = embedSources(directory.items, media.title.tmdbId, media.episode, customEmbeds);
    const siteFallbacks = (media.providerRefs || [])
      .filter(ref => ref?.pageUrl && publicHttps(ref.pageUrl))
      .map(ref => ({
        type: 'site',
        source: `${ref.name || ref.id} (In-App)`,
        providerId: ref.id,
        domain: ref.domain || new URL(ref.pageUrl).hostname,
        height: 0,
        qualityLabel: ref.maxQuality || 'In-App',
        url: ref.pageUrl,
        pageUrl: ref.pageUrl,
      }));
    const sources = rankSources([...direct, ...embeds, ...siteFallbacks]);
    if (sequence !== requestSequence || controller.signal.aborted) return null;
    const position = catalog.position(id);
    active = { id, episode: media.episode, blocked: 0, sources,
      resume: media.episode && watched(position) ? null : position, bounds: null };
    return {
      sources: sources.map(serializeSource),
      resume: active.resume, next: media.next,
    };
  });
  handle('play:select', (id, index) => {
    if (active?.id !== id || !Number.isInteger(index) || !active.sources[index]) return false;
    dropEmbed();
    const chosen = active.sources[index];
    if (chosen.type === 'embed') showEmbed(chosen);
    return true;
  });
  handle('play:bounds', (id, bounds) => {
    if (active?.id !== id || !bounds || !['x', 'y', 'width', 'height'].every(key => Number.isFinite(bounds[key]))) return;
    active.bounds = bounds;
    syncViewBounds();
  });
  handle('play:fullscreen', enabled => {
    const target = embed ? 'embed' : 'app';
    const next = typeof enabled === 'boolean' ? enabled : !(fullscreen.active && (fullscreen.target === 'embed' || fullscreen.target === 'app'));
    if (next && !active) return false;
    return setFullscreenState(target, next, 'app');
  });
  handle('play:progress', (id, seconds, duration) => {
    if (active?.id === id && !embed) catalog.progress(id, seconds, duration);
  });
  handle('play:close', () => {
    requestSequence += 1;
    findController?.abort();
    findController = null;
    dropEmbed();
    if (fullscreen.active && (fullscreen.target === 'embed' || fullscreen.target === 'app')) {
      setFullscreenState(fullscreen.target, false, fullscreen.mode || 'app');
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
    autoHideMenuBar: true,
    ...(mica ? { backgroundMaterial: 'mica' } : {}),
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: '#00000000', symbolColor: '#e9ebef', height: TITLEBAR_HEIGHT },
    webPreferences: {
      sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: join(__dirname, 'preload.cjs'), autoplayPolicy: 'no-user-gesture-required',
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
        if (!embed && win.isFullScreen() && !fullscreen.active) {
          // Direct <video> is in native HTML5 fullscreen; exit it cleanly via the renderer.
          void win.webContents.executeJavaScript('if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); }').catch(() => {});
          return;
        }
        const target = embed ? 'embed' : 'app';
        const isFull = Boolean(embed?.htmlFullScreen || (fullscreen.active && fullscreen.target === target));
        setFullscreenState(target, !isFull, 'app');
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
    if (embed?.htmlFullScreen) exitGuestHtmlFullscreen(embed);
    if (siteView?.htmlFullScreen) exitGuestHtmlFullscreen(siteView);
    if (fullscreen.active) {
      fullscreen = { active: false, target: null, mode: null, restoreWindow: false };
      sendFullscreen();
      if (siteView) sendSiteState();
    }
    syncViewBounds();
  });
  win.on('closed', () => { clearTimeout(saveBoundsTimer); dropEmbed(); closeSiteView(); win = null; });
  const sourceTimer = isSmoke ? null : setInterval(maintainSources, 10 * 60_000);
  sourceTimer?.unref();
  app.on('before-quit', () => {
    maintenance.abort();
    findController?.abort();
    clearTimeout(saveBoundsTimer);
    clearInterval(sourceTimer);
    dropEmbed();
    closeSiteView();
    resolver.close();
  });
  await win.loadURL(APP_URL);
  if (!isSmoke) {
    maintainSources();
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

app.whenReady().then(launch).catch(error => {
  console.error(error);
  app.exit(1);
});
app.on('window-all-closed', () => { if (!isSmoke) app.quit(); });
