const assert = require('node:assert/strict');

async function smokeTest({ contents, catalog, resolver, live, series, matchesFilter }) {
  const evaluate = script => contents.executeJavaScript(script);
  assert.equal(await evaluate('typeof window.movies?.browse'), 'function');
  assert.equal(await evaluate('typeof window.movies?.subtitles'), 'function');
  assert.equal(await evaluate('typeof window.movies?.audioPreference'), 'function');
  assert.equal(await evaluate('typeof window.movies?.setAudioPreference'), 'function');
  assert.equal(await evaluate('window.movies.audioPreference()'), 'en');
  assert.equal(await evaluate("window.movies.setAudioPreference('ja')"), 'ja');
  assert.equal(await evaluate('window.movies.audioPreference()'), 'ja');
  assert.equal(await evaluate("window.movies.setAudioPreference('')"), '');
  assert.equal(await evaluate("window.movies.setAudioPreference('en')"), 'en');
  assert.equal(await evaluate('typeof require'), 'undefined');
  assert.equal(await evaluate('typeof Hls'), 'function');
  const ready = Date.now() + 15_000;
  const loadedMarkup = "(() => { const node = document.querySelector('#content'); return Boolean(node) && node.getAttribute('aria-busy') === 'false' && node.childElementCount > 0 && !node.querySelector('.skeleton'); })()";
  while (Date.now() < ready && !(await evaluate(loadedMarkup))) {
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  assert.ok(await evaluate(loadedMarkup), 'Renderer did not finish loading catalog content');
  assert.equal(await evaluate('typeof window.movies?.authConfig'), 'function');
  assert.equal(matchesFilter({
    url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
    referrer: 'https://example.org',
    resourceType: 'script',
  }), true);
  if (live || series) await livePlayback(evaluate, contents.session.webRequest, catalog, resolver, series);
  console.log('Electron renderer, preload sandbox, media player, and bundled ad filter passed.');
}

async function livePlayback(evaluate, webRequest, catalog, resolver, series) {
  const directory = await catalog.sources.sync();
  assert.ok(directory.items.length > 100);
  assert.ok(directory.items.some(item => item.group === 'Stream Aggregators' && item.mirror));
  assert.ok(directory.items.some(item => item.group === 'Multi-Server' && item.serverCount > 1));
  assert.equal((await catalog.sources.sync(true)).stale, false);
  const sources = catalog.sources.current().items;
  const sample = new Set(['Atlantic', 'CinemaOS', 'Movy', 'MovieNerds', 'Flyflix', 'Primeshows']);
  await resolver.inspect(sources.filter(site => sample.has(site.listingName)), catalog.probes(),
    AbortSignal.timeout(25_000), (domain, checked, family, retry) => catalog.saveProbe.run(domain, checked, family, retry ?? null));

  async function until(script, timeout, label) {
    const expires = Date.now() + timeout;
    while (Date.now() < expires) {
      const result = await evaluate(script);
      if (result) return result;
      await new Promise(resolve => setTimeout(resolve, 350));
    }
    const status = await evaluate("document.querySelector('#player-status').textContent");
    throw new Error(`${label} timed out${status ? ` (${status})` : ''}`);
  }

  const userId = 'user_smoke0001';
  const rowCount = await evaluate('window.movies.sources().then(directory => directory.items.length)');
  await evaluate(`document.querySelector('[data-page="sources"]').click()`);
  await until(`document.querySelectorAll('.source-row').length === ${rowCount}`, 8_000, 'Sources directory');
  await evaluate(`{
    const filter = document.querySelector('.source-filter');
    filter.value = 'Multi-Server';
    filter.dispatchEvent(new Event('input', { bubbles: true }));
  }`);
  assert.equal(await evaluate("document.querySelectorAll('.source-row').length"),
    sources.filter(site => site.group === 'Multi-Server').length);
  console.log(`Live FMHY directory: ${sources.length} links across ${new Set(sources.map(site => site.group)).size} sections.`);

  let blockFirst = false;
  let blockedUrl;
  webRequest.onBeforeRequest({ urls: [`${resolver.base}/hls-relay/*`] }, (request, callback) => {
    if (blockFirst) blockedUrl ??= request.url;
    callback({ cancel: blockFirst && request.url === blockedUrl });
  });

  async function openDetails(title, id, type = 'movie') {
    const selector = `.movie-card[title=${JSON.stringify(title)}]`;
    await evaluate(`{
      const input = document.querySelector('#search');
      input.value = ${JSON.stringify(title)};
      document.querySelector('#search-form').requestSubmit();
    }`);
    await until(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, 12_000, `Search for ${title}`);
    assert.ok((await catalog.browse('popular', title, 0, type)).items.some(movie => movie.id === id));
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  }

  async function open(title, id, resume = false) {
    await openDetails(title, id);
    if (resume) {
      assert.ok(catalog.position(id, userId)?.seconds >= 120, 'Seek position was not saved');
    }
    await evaluate("document.querySelector('#details-play').click()");
  }

  function playing(seconds, label, timeout = 95_000) {
    return until(`(() => {
      const video = document.querySelector('#video');
      return !video.hidden && !video.paused && !video.seeking && video.currentTime >= ${seconds}
        && video.videoHeight > 0 && video.readyState >= 2
        ? { seconds: video.currentTime, height: video.videoHeight,
            source: document.querySelector('#player-status').textContent,
            candidate: document.querySelector('#source-select').selectedIndex + 1 }
        : null;
    })()`, timeout, label);
  }

  async function close() {
    await evaluate("document.querySelector('#player-close').click()");
    await until("document.querySelector('#video').hidden && !document.querySelector('#player').open", 3000, 'Close player');
  }

  if (series) {
    await evaluate("document.querySelector('[data-page=series]').click()");
    await until("document.querySelector('#content h1')?.textContent === 'Popular series' && document.querySelector('.movie-card')", 12_000, 'Series catalog');
    const title = 'Breaking Bad';
    const id = 'tt0903747';
    const first = `${id}:2:1`;
    const second = `${id}:2:2`;
    await openDetails(title, id, 'series');
    await until("!document.querySelector('#season-select').hidden", 12_000, 'List seasons');
    await evaluate(`{
      const season = document.querySelector('#season-select');
      season.value = '2';
      season.dispatchEvent(new Event('change'));
      document.querySelector('#details-save').click();
    }`);
    await until("document.querySelector('#details-save').getAttribute('aria-pressed') === 'true'", 12_000, 'Save series');
    assert.ok(catalog.library(userId).saved.some(item => item.id === id && item.type === 'series'));
    await evaluate(`document.querySelector('[data-episode="${first}"]').click()`);
    const playback = await playing(6, 'Play Breaking Bad S02E01');
    await evaluate("document.querySelector('#video').currentTime = 120");
    await playing(123, 'Seek in Breaking Bad S02E01', 40_000);
    await close();
    assert.ok(catalog.position(first, userId)?.seconds >= 120);
    assert.equal(catalog.position(second, userId), null);
    await openDetails(title, id, 'series');
    await until(`document.querySelector('[data-episode="${first}"][aria-current]') !== null`, 12_000, 'Show saved episode');
    await evaluate("document.querySelector('#details-play').click()");
    const resumed = await playing(124, 'Resume Breaking Bad S02E01');
    await until("!document.querySelector('#player-season-label').hidden", 12_000, 'Player season selector');
    const picker = await evaluate(`(() => {
      const season = document.querySelector('#player-season-select');
      const episode = document.querySelector('#player-episode-select');
      return { season: season.value, seasons: season.options.length, episode: episode.value, episodes: episode.options.length };
    })()`);
    assert.equal(picker.season, '2');
    assert.ok(picker.seasons >= 2, 'Player season selector did not list every season');
    assert.equal(picker.episode, first);
    assert.ok(picker.episodes >= 2, 'Player episode selector did not list the season');
    console.log(`Player pickers: season ${picker.season} of ${picker.seasons}, episode ${picker.episode} of ${picker.episodes} listed.`);
    await evaluate("document.querySelector('#next-episode').click()");
    await until("document.querySelector('#player-title').textContent.includes('S02E02')", 3000, 'Switch to next episode');
    const next = await playing(6, 'Play Breaking Bad S02E02');
    assert.ok(next.seconds < 25, 'The new episode used the previous episode position');
    await close();
    console.log(`Breaking Bad S02E01: ${playback.height}p, sought to 123s and reopened at ${resumed.seconds.toFixed(1)}s.`);
    console.log(`Breaking Bad S02E02: ${next.height}p, next-episode playback started from its own position.`);
    return;
  }

  const titles = [
    { title: 'The Matrix', id: 'tt0133093', testFallback: true },
    { title: 'Inception', id: 'tt1375666' },
    { title: 'Interstellar', id: 'tt0816692' },
  ];
  for (const { title, id, testFallback } of titles) {
    blockFirst = Boolean(testFallback);
    await open(title, id);
    const playback = await playing(6, `Play ${title}`);
    if (testFallback) assert.ok(blockedUrl && playback.candidate > 1, 'The player did not switch sources');
    await evaluate("document.querySelector('#video').currentTime = 120");
    const seek = await playing(123, `Seek in ${title}`, 35_000);
    await close();
    assert.ok(catalog.position(id, userId)?.seconds >= 120, `Saved position for ${title}`);
    console.log(`${title}: ${playback.height}p, ${playback.source}, candidate ${playback.candidate}. Played through seek to ${seek.seconds.toFixed(1)}s.`);
  }
  const { title, id } = titles[0];
  const saved = catalog.position(id, userId).seconds;
  await open(title, id, true);
  const resumed = await playing(Math.floor(saved + 2), `Resume ${title}`, 90_000);
  assert.ok(resumed.seconds < saved + 20, 'Resumed at an unexpected position');
  console.log(`${title}: reopened at saved position and advanced to ${resumed.seconds.toFixed(1)}s.`);
  await close();
}

module.exports = { smokeTest };
