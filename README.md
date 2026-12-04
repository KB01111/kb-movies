# KB Movies

Windows desktop app for finding and streaming movies and series from a single library. The Windows x64 NSIS installer is built into `release/`.

## Run from source

Use Node.js 24 and npm on Windows.

```powershell
npm ci
npm start
```

`npm run dist` builds the Windows x64 NSIS installer (`release/KB-Movies-<version>-x64.exe`). `npm test` checks directory parsing, source ranking, and local persistence. `npm run smoke` starts a sandboxed native window. `npm run smoke:live` checks live movies, source fallback, and resume. `npm run smoke:series` checks series discovery, season selection, episode playback, seeking, resume, and playback of the next episode.

If Electron reports that the workspace ACL prevents its sandbox from reading the development binary, grant read and execute access on that directory.

```powershell
icacls node_modules\electron\dist /grant '*S-1-15-2-1:(OI)(CI)(RX)'
```

On Windows 11 the window uses a translucent Mica title bar and sidebar with native caption buttons. Windows 10 falls back to an opaque dark frame.

## Catalog and playback

- Cinemeta supplies title metadata, artwork, and episode listings. SQLite keeps one title record per IMDb ID, caches discovery and search, and stores the watchlist and per-title or per-episode playback positions on this device.
- Series has popular and new releases views. Search checks both catalogues. Use the season selector to play episodes, and use Next episode or turn on Autoplay next in the player. Continue watching suggests the latest in-progress episode or the next released episode after a completed one.
- The app syncs FMHY’s official Streaming Sites document in the background on launch and rechecks it every six hours while running. Conditional requests skip unchanged downloads, and an outage leaves the last successful snapshot available. The Sources page has a manual refresh and groups the complete listings by category, including mirrors and distinct paths on the same domain.
- Background compatibility checks reuse the pinned MIT-licensed FMHY WebStream engine. The app checks at most 16 on-demand hosts per batch, with four concurrent requests and cached results. Newly recognized hosts and mirrors are eligible for lookup while their entries remain in FMHY. The remaining listings can be opened in the default browser from Sources.
- The app validates each discovered stream for the selected movie or episode and ranks playable direct links by measured resolution. Fast custom direct streams start playback immediately while broader FMHY sources finish in the background. Rive and its FMHY-listed mirrors provide an embedded fallback, and adaptive HLS adjusts to bandwidth during playback.
- Direct player controls include source, quality, subtitle (with remembered language), audio track, and playback speed selectors, plus keyboard shortcuts (`Space`/`K` play/pause, `←`/`→` or `J`/`L` seek ±10s, `↑`/`↓` volume, `M` mute, `C` subtitles, `N` next episode, `F` fullscreen).
- Installed builds check GitHub Releases automatically, display an in-app update banner when a newer version is ready, and support manual update checks from the sidebar.
- Embedded players run in a sandboxed Electron session with bundled Ghostery ad and tracker filters. Popups, downloads, and unrelated top-level navigation are blocked. Ads delivered within the same video stream can still play.

Provider coverage and the resolution available for a title depend on current upstream availability. The catalog loads on demand and does not use a remote KB Movies service.

## Sources

- [FMHY Streaming Sites](https://fmhy.net/video#streaming-sites)
- [Cinemeta](https://stremio.github.io/stremio-addon-guide/step4)
- [FMHY WebStream engine](https://github.com/RisPNG/fmhywebstremio/tree/7d430e58bcd71211ce5a1dd06c9e607f48a454e4)
- [Rive embed documentation](https://watch.rivestream.app/embed/docs)
- [Ghostery ad blocker](https://github.com/ghostery/adblocker)
