const { app } = require('electron');

// Checks GitHub Releases (configured via electron-builder `publish`) for a newer
// version, downloads it in the background and installs it on next quit.
function startAutoUpdate() {
  if (!app.isPackaged) return;
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    console.error('auto-update unavailable', error);
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('error', error => console.error('auto-update error', error?.message || error));
  autoUpdater.on('update-available', info => console.log('update available', info.version));
  autoUpdater.on('update-downloaded', info => console.log('update downloaded', info.version, '- installs on quit'));
  const check = () => autoUpdater.checkForUpdates().catch(error => console.error('update check failed', error?.message || error));
  setTimeout(check, 10_000).unref();
  setInterval(check, 4 * 60 * 60_000).unref();
}

module.exports = { startAutoUpdate };
