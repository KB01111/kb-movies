const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('movies', {
  browse: (section, query, offset, type) => ipcRenderer.invoke('browse', section, query, offset, type),
  seriesDetails: id => ipcRenderer.invoke('series:details', id),
  library: () => ipcRenderer.invoke('library'),
  save: (id, enabled) => ipcRenderer.invoke('library:save', id, enabled),
  sources: force => ipcRenderer.invoke('sources', force),
  sourceDirectory: () => ipcRenderer.invoke('sources:website'),
  openSource: url => ipcRenderer.invoke('sources:open', url),
  find: id => ipcRenderer.invoke('play:find', id),
  select: (id, index) => ipcRenderer.invoke('play:select', id, index),
  bounds: (id, bounds) => ipcRenderer.invoke('play:bounds', id, bounds),
  progress: (id, seconds, duration) => ipcRenderer.invoke('play:progress', id, seconds, duration),
  close: () => ipcRenderer.invoke('play:close'),
  onStatus: callback => ipcRenderer.on('player:status', (_event, status) => callback(status)),
});
