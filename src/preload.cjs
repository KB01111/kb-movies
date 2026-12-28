const { contextBridge, ipcRenderer } = require('electron');
const { exposeClerkBridge } = require('@clerk/electron/preload');

exposeClerkBridge();

function subscribe(channel, callback) {
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('movies', {
  authConfig: () => ipcRenderer.invoke('auth:config'),
  setUser: (id, token) => ipcRenderer.invoke('auth:set-user', id, token),
  reloadApp: () => ipcRenderer.invoke('auth:reload'),
  browse: (section, query, offset, type) => ipcRenderer.invoke('browse', section, query, offset, type),
  browseCatalog: opts => ipcRenderer.invoke('browse:catalog', opts),
  searchLocal: opts => ipcRenderer.invoke('search:local', opts),
  providers: () => ipcRenderer.invoke('providers:list'),
  movieDetails: id => ipcRenderer.invoke('movie:details', id),
  seriesDetails: id => ipcRenderer.invoke('series:details', id),
  library: () => ipcRenderer.invoke('library'),
  save: (id, enabled) => ipcRenderer.invoke('library:save', id, enabled),
  clearProgress: id => ipcRenderer.invoke('library:clear-progress', id),
  markWatched: (key, watched) => ipcRenderer.invoke('library:mark-watched', key, watched),
  sources: force => ipcRenderer.invoke('sources', force),
  sourceDirectory: () => ipcRenderer.invoke('sources:website'),
  openSource: url => ipcRenderer.invoke('sources:open', url),
  audioPreference: () => ipcRenderer.invoke('settings:audio'),
  setAudioPreference: lang => ipcRenderer.invoke('settings:set-audio', lang),
  find: id => ipcRenderer.invoke('play:find', id),
  moreSources: id => ipcRenderer.invoke('play:more', id),
  select: (id, index) => ipcRenderer.invoke('play:select', id, index),
  subtitles: (id, options) => ipcRenderer.invoke('subtitles:search', id, options),
  setFullscreen: enabled => ipcRenderer.invoke('play:fullscreen', enabled),
  progress: (id, seconds, duration) => ipcRenderer.invoke('play:progress', id, seconds, duration),
  close: () => ipcRenderer.invoke('play:close'),
  onSources: callback => subscribe('player:sources', callback),
  onFullscreen: callback => subscribe('player:fullscreen', callback),
  openSite: (url, title) => ipcRenderer.invoke('site:open', url, title),
  siteNavigate: url => ipcRenderer.invoke('site:navigate', url),
  siteBack: () => ipcRenderer.invoke('site:back'),
  siteForward: () => ipcRenderer.invoke('site:forward'),
  siteReload: () => ipcRenderer.invoke('site:reload'),
  siteBounds: bounds => ipcRenderer.invoke('site:bounds', bounds),
  siteFullscreen: enabled => ipcRenderer.invoke('site:fullscreen', enabled),
  siteClose: () => ipcRenderer.invoke('site:close'),
  onSiteState: callback => subscribe('site:state', callback),
  appInfo: () => ipcRenderer.invoke('app:info'),
  checkUpdates: () => ipcRenderer.invoke('update:check'),
  installUpdate: () => ipcRenderer.invoke('update:install'),
  onUpdateState: callback => subscribe('update:status', callback),
});
