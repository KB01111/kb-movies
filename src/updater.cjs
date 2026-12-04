const { app } = require('electron');

// Checks GitHub Releases (configured via electron-builder `publish`) for a newer
// version, downloads it in the background, notifies the UI, and installs on quit or user trigger.
function startAutoUpdate(onStatus) {
  let state = { status: 'idle', version: app.getVersion(), availableVersion: null, message: '' };
  const emit = next => {
    state = { ...state, ...next };
    if (typeof onStatus === 'function') onStatus(state);
  };

  if (!app.isPackaged) {
    return {
      getState: () => state,
      checkNow: async () => {
        emit({ status: 'dev', message: 'Auto-update runs in installed builds.' });
        return state;
      },
      installNow: () => false,
    };
  }

  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (error) {
    console.error('auto-update unavailable', error);
    return {
      getState: () => state,
      checkNow: async () => {
        emit({ status: 'error', message: 'Updater unavailable.' });
        return state;
      },
      installNow: () => false,
    };
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('checking-for-update', () => emit({ status: 'checking', message: 'Checking for updates…' }));
  autoUpdater.on('update-available', info => {
    console.log('update available', info.version);
    emit({ status: 'available', availableVersion: info.version, message: `Downloading v${info.version}…` });
  });
  autoUpdater.on('update-not-available', () => {
    emit({ status: 'up-to-date', availableVersion: null, message: 'You are on the latest version.' });
  });
  autoUpdater.on('update-downloaded', info => {
    console.log('update downloaded', info.version, '- installs on quit');
    emit({ status: 'downloaded', availableVersion: info.version, message: `v${info.version} ready to install` });
  });
  autoUpdater.on('error', error => {
    console.error('auto-update error', error?.message || error);
    emit({ status: 'error', message: 'Update check failed.' });
  });

  const checkNow = async () => {
    try {
      await autoUpdater.checkForUpdates();
    } catch (error) {
      console.error('update check failed', error?.message || error);
      emit({ status: 'error', message: 'Update check failed.' });
    }
    return state;
  };

  setTimeout(() => { void checkNow(); }, 10_000).unref();
  setInterval(() => { void checkNow(); }, 4 * 60 * 60_000).unref();

  return {
    getState: () => state,
    checkNow,
    installNow: () => {
      if (state.status !== 'downloaded') return false;
      autoUpdater.quitAndInstall(false, true);
      return true;
    },
  };
}

module.exports = { startAutoUpdate };
