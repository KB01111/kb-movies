const { app, BrowserWindow, WebContentsView, nativeTheme, protocol, ipcMain, session, shell } = require('electron');
const { FiltersEngine, Request } = require('@ghostery/adblocker');
const { readFile, mkdir, mkdtemp, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { release, tmpdir } = require('node:os');
const { isIP } = require('node:net');

const APP_URL = 'kb-app://library/';
const isSmoke = process.argv.includes('--smoke-test');
const liveSmoke = process.argv.includes('--live');
const seriesSmoke = process.argv.includes('--series');
// Mica needs Windows 11 (build 22000 or later). Older systems keep an opaque frame colour.
const mica = process.platform === 'win32' && Number(release().split('.')[2]) >= 22000;
const TITLEBAR_HEIGHT = 44;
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

async function launch() {
  const { Catalog } = await import('./catalog.mjs');
  const { imdbId, playbackKey, watched } = await import('./episodes.mjs');
  const { FMHY_PAGE } = await import('./fmhy-directory.mjs');
  const { canCheckAdapter, embedSources, rankSources } = await import('./selection.mjs');
  const { createResolver } = require('../app-build/resolver.cjs');
  const temporary = isSmoke ? await mkdtemp(join(tmpdir(), 'kb-movies-smoke-')) : null;
  const dataDir = temporary ?? app.getPath('userData');
  await mkdir(dataDir, { recursive: true });
  const catalog = new Catalog(join(dataDir, 'movies.sqlite'));
  const resolver = await createResolver();
  const filterPackage = await readFile(join(__dirname, '../app-build/filters.bin'));
  const filters = FiltersEngine.deserialize(new Uint8Array(filterPackage));
  const playerSession = session.fromPartition('kb-embedded-player');
  let win;
  let embed;
  let active;
  let requestSequence = 0;
  const maintenance = new AbortController();
  let maintenanceTask;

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

  function dropEmbed() {
    if (!embed) return;
    const old = embed;
    embed = null;
    clearInterval(old.interval);
    if (old.lastPosition) catalog.progress(old.id, old.lastPosition.seconds, old.lastPosition.duration);
    if (win && !win.isDestroyed()) win.contentView.removeChildView(old.view);
    if (!old.view.webContents.isDestroyed()) old.view.webContents.close({ waitForBeforeUnload: false });
  }

  function blockCount() {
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
    const sourceUrl = details.frame?.parent?.url || embed?.source.url || details.referrer;
    return filters.match(Request.fromRawDetails({ url: details.url, type: details.resourceType, sourceUrl })).match;
  }

  playerSession.webRequest.onBeforeRequest((details, callback) => {
    const main = details.resourceType === 'mainFrame';
    if (!main && /^(blob:|data:|about:blank$)/.test(details.url)) return callback({});
    let allowed = publicHttps(details.url);
    if (allowed && main) allowed = new URL(details.url).hostname === embed?.source.host;
    if (allowed && !main) allowed = !matchesFilter(details);
    if (!allowed) blockCount();
    callback({ cancel: !allowed });
  });
  playerSession.setPermissionRequestHandler((_contents, _name, callback) => callback(false));
  playerSession.setPermissionCheckHandler(() => false);
  playerSession.setDevicePermissionHandler(() => false);
  playerSession.on('will-download', event => { event.preventDefault(); blockCount(); });

  const csp = `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' https://images.metahub.space https://live.metahub.space https://episodes.metahub.space https://image.tmdb.org; connect-src ${resolver.base}; media-src blob: ${resolver.base}; worker-src blob:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
  protocol.handle('kb-app', async request => {
    const url = new URL(request.url);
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
    const viewing = active;
    const view = new WebContentsView({ webPreferences: {
      session: playerSession, sandbox: true, contextIsolation: true, nodeIntegration: false,
      devTools: false, autoplayPolicy: 'no-user-gesture-required',
    } });
    const state = { source, view, id: viewing.id, interval: null, probing: false, ready: false };
    embed = state;
    win.contentView.addChildView(view);
    resizeEmbed(viewing.bounds);
    const contents = view.webContents;
    contents.setWindowOpenHandler(() => { blockCount(); return { action: 'deny' }; });
    contents.on('will-navigate', event => { event.preventDefault(); blockCount(); });
    contents.on('will-redirect', event => {
      if (event.isMainFrame && (!publicHttps(event.url) || new URL(event.url).hostname !== source.host)) event.preventDefault();
    });
    contents.on('will-attach-webview', event => event.preventDefault());
    contents.on('render-process-gone', () => { if (embed === state) sendStatus({ failed: true }); });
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
            if (seconds < media.duration - 15) {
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

  function resizeEmbed(bounds) {
    if (!embed || !bounds) return;
    const [width, height] = win.getContentSize();
    const x = Math.max(0, Math.min(width, bounds.x));
    const y = Math.max(0, Math.min(height, bounds.y));
    embed.view.setBounds({ x, y, width: Math.max(0, Math.min(width - x, bounds.width)), height: Math.max(0, Math.min(height - y, bounds.height)) });
  }

  function handle(channel, operation) {
    ipcMain.handle(channel, (event, ...args) => {
      if (event.sender !== win?.webContents || event.senderFrame?.url !== APP_URL) throw new Error('Untrusted request');
      return operation(...args);
    });
  }

  handle('browse', (section, query, offset, type = 'movie') => {
    if (!['popular', 'new'].includes(section) || typeof query !== 'string' || query.length > 120 ||
        !['movie', 'series'].includes(type) || !Number.isInteger(offset) || offset < 0 || offset > 2000) throw new Error('Invalid catalog query');
    return catalog.browse(section, query.trim(), offset, type);
  });
  handle('series:details', id => {
    if (!imdbId(id)) throw new Error('Invalid series');
    return catalog.seriesDetails(id);
  });
  handle('library', () => catalog.library());
  handle('library:save', (id, enabled) => {
    if (!imdbId(id) || typeof enabled !== 'boolean') throw new Error('Invalid movie');
    return catalog.save(id, enabled);
  });
  handle('sources', async force => {
    const list = await catalog.sources.read(force === true);
    const probes = catalog.probes();
    const direct = resolver.compatible(list.items, probes);
    const embeds = new Set(embedSources(list.items, 1).map(item => item.domain));
    return { ...list, items: list.items.map(item => ({
      ...item, mode: direct.has(item.domain) ? 'direct' : embeds.has(item.domain) ? 'embed'
        : canCheckAdapter(item) && !probes.has(item.domain) ? 'pending' : 'listed',
    })) };
  });
  handle('sources:website', () => shell.openExternal(FMHY_PAGE));
  handle('sources:open', url => {
    if (!catalog.sources.contains(url)) {
      throw new Error('The source is no longer listed by FMHY.');
    }
    return shell.openExternal(url);
  });
  handle('play:find', async id => {
    if (!playbackKey(id)) throw new Error('Invalid title or episode');
    requestSequence += 1;
    const sequence = requestSequence;
    dropEmbed();
    active = null;
    const [media, directory] = await Promise.all([catalog.playback(id), catalog.sources.read()]);
    if (sequence !== requestSequence) return null;
    const direct = await resolver.find(media, directory.items, catalog.probes()).catch(() => []);
    const sources = rankSources([...direct, ...embedSources(directory.items, media.title.tmdbId, media.episode)]);
    if (sequence !== requestSequence) return null;
    const position = catalog.position(id);
    active = { id, episode: media.episode, blocked: 0, sources,
      resume: media.episode && watched(position) ? null : position, bounds: null };
    return {
      sources: sources.map(({ host, ...item }) => item.type === 'embed' ? { source: item.source, domain: item.domain, type: item.type, height: 0 } : item),
      resume: active.resume, next: media.next,
    };
  });
  handle('play:select', (id, index) => {
    if (active?.id !== id || !Number.isInteger(index) || !active.sources[index]) return false;
    dropEmbed();
    if (active.sources[index].type === 'embed') showEmbed(active.sources[index]);
    return true;
  });
  handle('play:bounds', (id, bounds) => {
    if (active?.id !== id || !bounds || !['x', 'y', 'width', 'height'].every(key => Number.isInteger(bounds[key]))) return;
    active.bounds = bounds;
    resizeEmbed(bounds);
  });
  handle('play:progress', (id, seconds, duration) => {
    if (active?.id === id && !embed) catalog.progress(id, seconds, duration);
  });
  handle('play:close', () => {
    requestSequence += 1;
    dropEmbed();
    active = null;
  });

  nativeTheme.themeSource = 'dark';
  win = new BrowserWindow({
    width: 1360, height: 900, minWidth: 820, minHeight: 580,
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
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.webContents.on('will-attach-webview', event => event.preventDefault());
  win.on('closed', () => { dropEmbed(); win = null; });
  const sourceTimer = isSmoke ? null : setInterval(maintainSources, 10 * 60_000);
  sourceTimer?.unref();
  app.on('before-quit', () => {
    maintenance.abort();
    clearInterval(sourceTimer);
    dropEmbed();
    resolver.close();
  });
  await win.loadURL(APP_URL);
  if (!isSmoke) maintainSources();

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
