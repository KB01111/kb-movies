# KB Movies

Windows desktop app for finding and streaming movies and series from a single library. The Windows x64 NSIS installer is built into `release/`, and published from `master` by CI.

## Run from source

Use Node.js 24 and npm on Windows.

```powershell
npm ci
npm start
```

`npm run dist` builds the Windows x64 NSIS installer (`release/KB-Movies-<version>-x64.exe`). Pushes to `master` build and publish it from CI; see [Releases](#releases). `npm test` checks directory parsing, source ranking, local persistence, and per-user profile isolation. `npm run smoke` starts a sandboxed native window. `npm run smoke:live` checks live movies, source fallback, and resume. `npm run smoke:series` checks series discovery, season selection, episode playback, seeking, resume, and playback of the next episode.

If Electron reports that the workspace ACL prevents its sandbox from reading the development binary, grant read and execute access on that directory.

```powershell
icacls node_modules\electron\dist /grant '*S-1-15-2-1:(OI)(CI)(RX)'
```

On Windows 11 the window uses a translucent Mica title bar and sidebar with native caption buttons. Windows 10 falls back to an opaque dark frame.

## Accounts and sign-in

KB Movies requires a Clerk session before the catalog and player open. Each signed-in Clerk user gets their own local watchlist, Continue Watching rows, and per-title or per-episode playback progress in the device's SQLite database. Nothing is sent to a remote KB Movies service, and profiles do not sync between devices.

Configure the Clerk instance before starting or packaging the app:

- In the Clerk Dashboard, enable the **Native API**.
- Add `kb-app://library` to the instance's allowed origins and `kb-app://library/` to the native SSO redirect allowlist.
- Enable **Google** and **GitHub** as social connections for sign-in and sign-up. Disable any other methods (such as email/password) you do not want shown; the sign-in screen lists the methods enabled on the instance.
- Set `CLERK_PUBLISHABLE_KEY` in `.env` (copy `.env.example`) or in the environment. `CLERK_FRONTEND_API_HOST` is derived from the publishable key when omitted. Never put a Clerk secret key in the app or repository.
- For releases, add `CLERK_PUBLISHABLE_KEY` as a repository secret or variable; `.github/workflows/release.yml` passes it to `npm run prepare:release`.

```powershell
Copy-Item .env.example .env
# set CLERK_PUBLISHABLE_KEY in .env
npm ci
npm start
```

The publishable key and Frontend API host are written to `app-build/config.json` during prepare. Google and GitHub sign-in return through the `kb-app://library/` deep link, so verify OAuth in a packaged build (`npm run dist`) rather than relying on an unpackaged launch. The first Clerk account to sign in on a database created by an older KB Movies version inherits that device's existing watchlist and playback progress once; later accounts start with empty profiles. Signing out returns to the sign-in gate.

## Catalog and playback

- Cinemeta supplies title metadata, artwork, and episode listings. SQLite keeps one title record per IMDb ID, caches discovery and search, and stores the watchlist and per-title or per-episode playback positions on this device.
- Every discovered title is also mirrored into a local search index (normalised title, year, category, rating) that backs search suggestions, category browsing, and the rest of a result row. Normalisation keeps non-Latin letters and numbers, so those titles are indexed and stay distinct. Search asks Cinemeta and every adapter that declares search support at the same time, then fills any remaining slots from the index, so a provider outage leaves results intact and repeat finds never wait on the network. Popular and New releases likewise fan out to every adapter with catalog support, including Bikiniflix, BingeBang, and Flicx, rather than a fixed pair.
- Discover, Series, and New releases carry category chips (Action, Comedy, Horror, and the rest). They map onto Cinemeta genre catalogues and filter adapter and local results the same way, and the same chips narrow search results.
- Suggestions exclude titles from the Indian film industries. Cinemeta's country metadata and the adapters' original-language metadata are checked when a title is stored and again when search, category browsing, or the grid reads it back.
- Series has popular and new releases views. Search checks both catalogues. Use the season selector to play episodes, and use Next episode or turn on Autoplay next in the player. The player itself also carries season and episode selectors, so you can jump to any released episode without leaving playback. Continue watching suggests the latest in-progress episode or the next released episode after a completed one.
- The app syncs FMHY’s official Streaming Sites document in the background on launch and rechecks it every six hours while running. Conditional requests skip unchanged downloads, and an outage leaves the last successful snapshot available. The Sources page has a manual refresh and groups the complete listings by category, including mirrors and distinct paths on the same domain.
- Background compatibility checks reuse the pinned MIT-licensed FMHY WebStream engine. The app checks up to 48 on-demand hosts per batch, four at a time, and stops a batch after 20 seconds so it never holds the rest of the app's network; unchecked hosts lead the next batch. Newly recognized hosts and mirrors are eligible for lookup while their entries remain in FMHY. The remaining listings can be opened in the default browser from Sources.
- Movies and episodes play in the KB Movies player. Custom adapters and FMHY supply direct streams, and the app can also discover media from supported Rive embeds, mirrors, and provider watch pages. Direct streams are ranked by measured resolution, then measured bitrate; unmeasured playlists are probed (bounded) or labelled Adaptive rather than guessed. Playback starts on the first source that answers — often an embed — and switches to a better-ranked one that arrives before the picture does. Slower checks can add sources while playback is underway, and when a late source beats the quality of the one already playing, playback switches to it automatically at the current position (a source you picked yourself is never overridden). Failover likewise tries the best remaining source, not merely the next one, and a pinned quality that stalls drops to Auto once before the player changes source.
- Direct player controls include season and episode (for series), source, quality, subtitle (with remembered language), audio track, and playback speed selectors, plus keyboard shortcuts (`Space`/`K` play/pause, `←`/`→` or `J`/`L` seek ±10s, `↑`/`↓` volume, `M` mute, `C` subtitles, `N` next episode, `F` fullscreen). Fullscreen is an edge-to-edge theatre view: the video fills the window, the header and controls float over it, and they fade away while the pointer is idle. Subtitles list tracks from every resolved source as well as the stream and OpenSubtitles tracks, `C` cycles through all of them, and the timing controls include an audio Auto-sync fallback for tracks without a timing reference.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:9a201323f8d37594f4c61007488747371cef2f7ab0df5fe21c836798fb0b8b7d -->

- The player searches OpenSubtitles for a matching subtitle as soon as playback starts, adds it to the subtitle menu, and selects English by default (or the language you last picked). A stream's own subtitle track is used as a timing reference to correct a constant offset and a 23.976/24/25 fps mismatch automatically. Set `OPENSUBTITLES_API_KEY` to search the current OpenSubtitles REST API. Modern downloads also require `OPENSUBTITLES_USERNAME` and `OPENSUBTITLES_PASSWORD` to obtain a user token. If a modern subtitle cannot be downloaded or used, the player tries the public legacy endpoint. Without a key, it uses only the legacy endpoint.

<!-- /coderabbit-ai-generated:v1 -->
- Installed builds check GitHub Releases automatically, display an in-app update banner when a newer version is ready, and support manual update checks from the sidebar.
- `src/providers/embed-registry.mjs` is a data-only registry of TMDB-keyed embed players (VidFast, VixSrc, VidLink, VidBolt, PrimeSRC, 2embed and others), each with ordered fallback domains and separate movie and episode routes. Their pages load in the same sandboxed media-discovery view as other embeds, so the player keeps its own controls, subtitles and resume. A host that fails three discoveries in a row is benched for three hours and the next domain takes over; sources that have loaded before sort by measured load time. Only the first batch of registry embeds is listed up front to keep automatic failover bounded; when a title exhausts them, the player pulls in the next batch, so a provider beyond the first batch can still be the one carrying the title. Sites that need a browser session or key on AniList/MAL IDs appear on the Sources page as browse-only.
- Titles known only through a provider (for example BingeBang or Flicx catalogue rows) borrow their TMDB id from Cinemeta via any IMDb id the provider exposes, unlocking the embed registry and FMHY engine for them instead of leaving playback to title search alone. Custom adapters resolve titles by IMDb/TMDB id first, then exact normalised title and year, and never fall back to the first search result. Rows whose title omits or adds a subtitle (for example Cinemeta's “The Continental” and the full “The Continental: From the World of John Wick”) merge into one canonical record by base title, year and type, and search matches either spelling across every connector.
- Media discovery runs in a hidden sandbox with Ghostery ad and tracker filters. The player skips HLS interstitials signaled as separate assets. Ads baked into the video can still play. Sources that require interactive verification, DRM, or unsupported players can fail over to another source.

Provider coverage and the resolution available for a title depend on current upstream availability. The catalog loads on demand and does not use a remote KB Movies service.

## Updates

The installed app updates itself from this repository's GitHub Releases. `electron-updater` checks about eight seconds after launch and every four hours after that, downloads a newer release in the background, and installs it on quit. The sidebar shows the running version with a **Check for updates** action, a banner reports download progress, and **Restart and update** installs a downloaded build immediately. A failed background check stays silent so an offline launch is not interrupted; a check you start yourself always reports its result.

## Releases

`.github/workflows/release.yml` builds and publishes the installer for every push to `master`: it installs dependencies, runs `npm test`, moves to the next patch above the highest reserved version when `package.json` is at or below an existing tag or release (including drafts), tags that version at the pushed commit, and publishes the NSIS package with the `latest.yml` the updater verifies against. Releases are published rather than left as drafts, so installed copies pick them up on their next check. The workflow needs a `CLERK_PUBLISHABLE_KEY` repository secret or variable so account sign-in is configured in the installed build.

A pull request can still bump `version` and `package-lock.json` to publish a deliberate minor or major release; the workflow uses that version as-is when it is higher than all reserved versions. Re-running the workflow for a tagged commit reuses its version and skips publishing if its release is already published. `npm run release` publishes the version currently in `package.json` from a local Windows checkout with `GH_TOKEN` set, and **Release** can also be started by hand from the Actions tab.

The updater reads the release feed anonymously, so the repository holding the releases has to be public: `electron-updater` cannot sign in to a private repository.

## Sources

- [FMHY Streaming Sites](https://fmhy.net/video#streaming-sites)
- [Cinemeta](https://stremio.github.io/stremio-addon-guide/step4)
- [FMHY WebStream engine](https://github.com/RisPNG/fmhywebstremio/tree/aa25fffedeb8e0bad545aab44819777b79a11cf6)
- [OpenSubtitles](https://www.opensubtitles.com/)
- [Rive embed documentation](https://watch.rivestream.app/embed/docs)
- [Ghostery ad blocker](https://github.com/ghostery/adblocker)
