const assert = require('node:assert/strict');

async function smokeTest({ contents, catalog, resolver, live, matchesFilter }) {
  const evaluate = script => contents.executeJavaScript(script);
  assert.equal(await evaluate('typeof window.movies?.browse'), 'function');
  assert.equal(await evaluate('typeof require'), 'undefined');
  assert.equal(await evaluate('typeof Hls'), 'function');
  assert.equal(matchesFilter({
    url: 'https://securepubads.g.doubleclick.net/tag/js/gpt.js',
    referrer: 'https://example.org',
    resourceType: 'script',
  }), true);
  if (live) await livePlayback(evaluate, contents.session.webRequest, catalog, resolver);
  console.log('Electron renderer, preload sandbox, media player, and bundled ad filter passed.');
}

async function livePlayback(evaluate, webRequest, catalog, resolver) {
  const directory = await catalog.sources.sync();
  assert.ok(directory.items.length > 100);
  assert.ok(directory.items.some(item => item.group === 'Stream Aggregators' && item.mirror));
  assert.ok(directory.items.some(item => item.group === 'Multi-Server' && item.serverCount > 1));
  assert.equal((await catalog.sources.sync(true)).stale, false);
  const sources = catalog.sources.current().items;
  const sample = new Set(['Atlantic', 'CinemaOS', 'Movy', 'MovieNerds', 'Flyflix', 'Primeshows']);
  await resolver.inspect(sources.filter(site => sample.has(site.listingName)), catalog.probes(),
    AbortSignal.timeout(25_000), (domain, checked, family) => catalog.saveProbe.run(domain, checked, family));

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

  await evaluate(`document.querySelector('[data-page="sources"]').click()`);
  await until(`document.querySelectorAll('.source-row').length === ${sources.length}`, 8_000, 'FMHY directory');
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

  async function open(title, id, resume = false) {
    const selector = `.movie-card[title=${JSON.stringify(title)}]`;
    await evaluate(`{
      const input = document.querySelector('#search');
      input.value = ${JSON.stringify(title)};
      document.querySelector('#search-form').requestSubmit();
    }`);
    await until(`Boolean(document.querySelector(${JSON.stringify(selector)}))`, 12_000, `Search for ${title}`);
    assert.ok((await catalog.browse('popular', title)).items.some(movie => movie.id === id));
    if (resume) {
      assert.ok(catalog.position(id)?.seconds >= 120, 'Seek position was not saved');
    }
    await evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); document.querySelector('#details-play').click();`);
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
    assert.ok(catalog.position(id)?.seconds >= 120, `Saved position for ${title}`);
    console.log(`${title}: ${playback.height}p, ${playback.source}, candidate ${playback.candidate}. Played through seek to ${seek.seconds.toFixed(1)}s.`);
  }
  const { title, id } = titles[0];
  const saved = catalog.position(id).seconds;
  await open(title, id, true);
  const resumed = await playing(Math.floor(saved + 2), `Resume ${title}`, 90_000);
  assert.ok(resumed.seconds < saved + 20, 'Resumed at an unexpected position');
  console.log(`${title}: reopened at saved position and advanced to ${resumed.seconds.toFixed(1)}s.`);
  await close();
}

module.exports = { smokeTest };
