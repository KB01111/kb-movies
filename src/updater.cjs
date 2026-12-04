const { app } = require('electron');

// Updates are published to this repository's GitHub Releases. electron-builder writes
// app-update.yml into the package from the `publish` block in package.json and uploads
// latest.yml next to the installer, so electron-updater can verify what it downloads.
const CHECK_INTERVAL = 4 * 60 * 60_000;
const FIRST_CHECK_DELAY = 8_000;

function readableError(error) {
  const text = String(error?.message || error || '');
  if (/404|latest\.yml|update info|Cannot find/i.test(text)) return 'No published release was found for this build.';
  if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|net::|ECONN|network|proxy/i.test(text)) return 'GitHub Releases could not be reached.';
  if (/sha512|checksum|signature/i.test(text)) return 'The download did not match its published checksum.';
  if (/\b(401|403)\b|token/i.test(text)) return 'GitHub refused the release feed. A private repository needs a token the app cannot ship with.';
  return text.split('\n')[0].slice(0, 200) || 'The update check failed.';
}

// Reports what the updater is doing so the window can offer Check now, show download
// progress, and restart into the new build, while downloads still install on quit.
function startAutoUpdate({ onChange, autoUpdater: provided } = {}) {
  const state = {
    status: 'idle',
    currentVersion: app.getVersion(),
    version: '',
    progress: 0,
    message: '',
    checkedAt: 0,
    automatic: false,
  };
  const publish = () => {
    try {
      onChange?.({ ...state });
    } catch {
      // The window can be gone while an update finishes in the background.
    }
  };
  const set = patch => {
    Object.assign(state, patch);
    publish();
  };
  const silent = { state: () => ({ ...state }), check: () => ({ ...state }), install: () => false, stop: () => {} };

  if (!app.isPackaged) {
    set({ status: 'unsupported', message: 'Updates apply to the installed build.' });
    return silent;
  }

  let autoUpdater = provided;
  if (!autoUpdater) {
    try {
      ({ autoUpdater } = require('electron-updater'));
    } catch {
      set({ status: 'error', message: 'This build has no updater component.' });
      return silent;
    }
  }

  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowPrerelease = false;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on('checking-for-update', () => set({ status: 'checking', message: '' }));
  autoUpdater.on('update-available', info => set({
    status: 'downloading', version: String(info?.version || ''), progress: 0, message: '', checkedAt: Date.now(),
  }));
  autoUpdater.on('download-progress', progress => set({
    status: 'downloading', progress: Math.max(0, Math.min(100, Math.round(Number(progress?.percent) || 0))),
  }));
  autoUpdater.on('update-not-available', () => set({
    status: 'current', version: '', progress: 0, message: '', checkedAt: Date.now(),
  }));
  autoUpdater.on('update-downloaded', info => set({
    status: 'ready', version: String(info?.version || state.version), progress: 100, message: '', checkedAt: Date.now(),
  }));
  autoUpdater.on('error', error => set({
    status: 'error', progress: 0, message: readableError(error), checkedAt: Date.now(),
  }));

  function check({ automatic = false } = {}) {
    if (state.status === 'downloading' || state.status === 'ready') return { ...state };
    set({ status: 'checking', automatic, message: '' });
    autoUpdater.checkForUpdates().catch(error => set({
      status: 'error', message: readableError(error), checkedAt: Date.now(),
    }));
    return { ...state };
  }

  function install() {
    if (state.status !== 'ready') return false;
    try {
      // Installs the downloaded build and starts the new version in its place.
      autoUpdater.quitAndInstall(false, true);
      return true;
    } catch (error) {
      set({ status: 'error', message: readableError(error), checkedAt: Date.now() });
      return false;
    }
  }

  const first = setTimeout(() => check({ automatic: true }), FIRST_CHECK_DELAY);
  const timer = setInterval(() => check({ automatic: true }), CHECK_INTERVAL);
  first.unref?.();
  timer.unref?.();

  return {
    state: () => ({ ...state }),
    check,
    install,
    stop: () => {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}

module.exports = { startAutoUpdate };
