const $ = id => document.getElementById(id);
const api = window.movies;
const content = $('content');
const search = $('search');
const details = $('details');
const player = $('player');
const video = $('video');
const screen = $('screen');
const sources = $('source-select');
const qualities = $('quality-select');
let page = 'popular';
let viewRevision = 0;
let query = '';
let searchDelay;
let sourceQuery = '';
let selected;
let library = { saved: [], recent: [] };
let playback;
let hls;
let deadline;
let lastProgress = 0;

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}

function button(text, action, className = 'control') {
  const node = element('button', text, className);
  node.addEventListener('click', action);
  return node;
}

function image(node, url) {
  node.hidden = !url;
  if (!url) {
    node.removeAttribute('src');
    return;
  }
  node.onerror = () => { node.hidden = true; };
  node.src = url;
}

function movieMeta(movie) {
  return [movie.year, movie.runtime, ...movie.genres.slice(0, 2), movie.rating ? `★ ${movie.rating.toFixed(1)}` : ''].filter(Boolean).join(' · ');
}

function heading(title, action, tag = 'h2') {
  const row = element('div', '', 'section-heading');
  row.append(element(tag, title));
  if (action) row.append(action);
  return row;
}

function hero(movie) {
  const row = element('section', '', 'hero');
  const art = element('img');
  art.alt = '';
  image(art, movie.backdrop);
  const copy = element('div', '', 'hero-copy');
  const actions = element('div', '', 'actions');
  actions.append(button('▶  Play movie', () => play(movie), 'primary'), button('Movie details', () => showDetails(movie)));
  copy.append(element('p', movieMeta(movie), 'meta'), element('h1', movie.title), element('p', movie.description, 'description'), actions);
  row.append(art, copy);
  return row;
}

function appendCards(container, movies) {
  for (const movie of movies) {
    const card = $('movie-card').content.firstElementChild.cloneNode(true);
    image(card.querySelector('img'), movie.poster);
    card.querySelector('.movie-title').textContent = movie.title;
    card.querySelector('.movie-meta').textContent = [movie.year, movie.genres[0]].filter(Boolean).join(' · ');
    card.title = movie.title;
    if (movie.duration) {
      card.querySelector('.progress').hidden = false;
      card.querySelector('.progress span').style.width = `${movie.seconds / movie.duration * 100}%`;
    }
    card.addEventListener('click', () => showDetails(movie));
    container.append(card);
  }
}

function showDirectory(directory) {
  const rows = directory.items;
  const modes = { direct: 'Direct adapter', embed: 'Embedded player', pending: 'Check pending', listed: 'Directory listing' };
  const count = new Set(rows.map(site => site.listing ?? site.domain)).size;
  const supported = new Set(rows.filter(site => ['direct', 'embed'].includes(site.mode)).map(site => site.domain)).size;
  const controls = element('div', '', 'actions');
  controls.append(button('Refresh', () => showPage('sources', '', true)), button('FMHY directory ↗', () => api.sourceDirectory()));
  const filter = element('input', '', 'source-filter');
  filter.type = 'search';
  filter.value = sourceQuery;
  filter.placeholder = 'Filter by site, domain or category';
  filter.setAttribute('aria-label', 'Filter streaming sources');
  const list = element('div');
  const summary = `${count} listings · ${rows.length} links · ${supported} playback hosts`;
  const date = new Date(directory.checked || directory.refreshed).toLocaleString();
  content.replaceChildren(heading('Streaming sources', controls, 'h1'),
    element('p', `${summary} · ${directory.stale ? 'Cached directory' : 'Checked ' + date}`, 'notice'),
    filter, list);

  function filterRows() {
    sourceQuery = filter.value;
    const searchTerm = sourceQuery.trim().toLowerCase();
    const fragment = document.createDocumentFragment();
    let previousGroup;
    let groupList;
    for (const site of rows) {
      if (searchTerm && ![site.name, site.listingName, site.url, site.group, modes[site.mode]].some(value => value?.toLowerCase().includes(searchTerm))) continue;
      if (site.group !== previousGroup) {
        previousGroup = site.group;
        groupList = element('div', '', 'source-list');
        fragment.append(heading(site.group), groupList);
      }
      const row = element('div', '', 'source-row');
      const name = element('div', '', 'source-name');
      name.append(element('strong', site.name),
        element('span', site.mirrorReference ? `Mirror link for ${site.listingName}`
          : site.mirror ? `Mirror of ${site.listingName}` : site.serverCount ? `${site.serverCount} listed servers` : ''));
      const open = button(site.domain + ' ↗', () => {
        void api.openSource(site.url).catch(() => { open.textContent = 'Refresh sources'; });
      }, 'source-link');
      open.title = site.url;
      const status = element('span', modes[site.mode], ['direct', 'embed'].includes(site.mode) ? 'integrated' : '');
      row.append(name, open, status);
      groupList.append(row);
    }
    list.replaceChildren(fragment.childElementCount ? fragment : element('p', 'No sites match this filter.', 'notice'));
  }
  filter.addEventListener('input', filterRows);
  filterRows();
}

async function showPage(next = page, filter = '', force = false) {
  const revision = ++viewRevision;
  page = next;
  query = filter;
  document.querySelectorAll('[data-page]').forEach(node => {
    if (node.dataset.page === next && !filter) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  });
  content.replaceChildren(element('p', 'Loading…', 'notice'));
  content.setAttribute('aria-busy', 'true');
  window.scrollTo(0, 0);
  try {
    if (page === 'sources') {
      const directory = await api.sources(force);
      if (revision !== viewRevision) return;
      showDirectory(directory);
      return;
    }

    if (page === 'saved') {
      library = await api.library();
      if (revision !== viewRevision) return;
      const grid = element('div', '', 'movies-grid');
      appendCards(grid, library.saved);
      content.replaceChildren(heading('Watchlist', null, 'h1'),
        library.saved.length ? grid : element('p', 'Save a movie from its details to see it here.', 'notice'));
      return;
    }

    const [result, latestLibrary] = await Promise.all([api.browse(next, filter, 0), api.library()]);
    if (revision !== viewRevision) return;
    library = latestLibrary;
    const { items } = result;
    const grid = element('div', '', 'movies-grid');
    const rendered = new Set();
    const add = movies => {
      const fresh = movies.filter(movie => !rendered.has(movie.id));
      fresh.forEach(movie => rendered.add(movie.id));
      appendCards(grid, fresh);
      return fresh.length;
    };
    const featured = next === 'popular' && !filter ? items.find(movie => movie.backdrop && movie.description && movie.tmdbId) : null;
    const title = filter ? `Results for “${filter}”` : next === 'new' ? 'New releases' : 'Popular movies';
    content.replaceChildren();
    if (featured) content.append(hero(featured));
    if (featured && library.recent.length) {
      const recent = element('div', '', 'movies-grid');
      appendCards(recent, library.recent);
      content.append(heading('Continue watching'), recent);
    }
    content.append(heading(title, null, featured ? 'h2' : 'h1'));
    if (result.stale) content.append(element('p', 'Showing cached movies.', 'notice'));
    if (!items.length) {
      content.append(element('p', filter ? 'No movies matched your search.' : 'No movies are available in this section.', 'notice'));
      return;
    }
    add(items);
    content.append(grid);
    if (result.stale) return;
    let offset = items.length;
    const more = button('Load more', async () => {
      more.disabled = true;
      more.textContent = 'Loading…';
      try {
        const result = await api.browse(next, filter, offset);
        if (revision !== viewRevision) return;
        offset += result.items.length;
        more.hidden = !add(result.items) || offset > 2000;
        more.textContent = 'Load more';
      } catch {
        more.textContent = 'Retry loading more';
      } finally {
        more.disabled = false;
      }
    }, 'control load-more');
    content.append(more);
  } catch {
    if (revision !== viewRevision) return;
    content.replaceChildren(element('p', 'Could not load this page. Check your connection and try again.', 'notice'),
      button('Try again', () => showPage(next, filter, force)));
  } finally {
    if (revision === viewRevision) content.setAttribute('aria-busy', 'false');
  }
}

function savedButton() {
  const saved = library.saved.some(item => item.id === selected?.id);
  $('details-save').textContent = saved ? '✓ In watchlist' : '＋ Watchlist';
  $('details-save').setAttribute('aria-pressed', saved);
}

function showDetails(movie) {
  selected = movie;
  $('details-title').textContent = movie.title;
  $('details-meta').textContent = movieMeta(movie);
  $('details-desc').textContent = movie.description;
  $('details-play').querySelector('span').textContent = movie.seconds ? 'Resume movie' : 'Play movie';
  image($('details-image'), movie.backdrop || movie.poster);
  savedButton();
  details.showModal();
}

function playerStatus(text, message = '') {
  $('player-status').textContent = text;
  $('player-message').textContent = message;
  $('player-message').hidden = !message;
}

function resetVideo() {
  clearTimeout(deadline);
  hls?.destroy();
  hls = null;
  video.pause();
  video.hidden = true;
  video.removeAttribute('src');
  video.querySelectorAll('track').forEach(track => track.remove());
  video.load();
  qualities.replaceChildren(new Option('Auto', '-1'));
  qualities.disabled = true;
}

function bounds() {
  if (!playback || !player.open) return Promise.resolve();
  const rect = screen.getBoundingClientRect();
  return api.bounds(playback.movie.id, { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
}

function advance(state, index) {
  if (playback !== state || state.index !== index || state.failed.has(index)) return;
  state.failed.add(index);
  const next = state.candidates.findIndex((_, position) => !state.failed.has(position));
  if (next >= 0) {
    void selectSource(state, next);
  } else {
    resetVideo();
    void api.close();
    state.exhausted = true;
    sources.disabled = true;
    playerStatus('No source started playback', 'The available sources did not respond. Close the player and try again.');
  }
}

async function selectSource(state, index) {
  state.index = index;
  state.failed.delete(index);
  state.started = false;
  resetVideo();
  const candidate = state.candidates[index];
  sources.value = String(index);
  playerStatus(`Connecting to ${candidate.source}`, 'Starting playback…');
  try {
    await bounds();
    if (playback !== state || state.index !== index) return;
    if (!await api.select(state.movie.id, index)) throw new Error('Playback session ended.');
    if (playback !== state || state.index !== index) return;
    deadline = setTimeout(() => advance(state, index), candidate.type === 'embed' ? 23_000 : 16_000);
    if (candidate.type === 'embed') return;
    video.hidden = false;
    for (const subtitle of candidate.subtitles ?? []) {
      const track = document.createElement('track');
      track.kind = 'subtitles';
      track.src = subtitle.url;
      track.label = subtitle.label;
      track.srclang = subtitle.language || 'und';
      video.append(track);
    }
    if (candidate.type === 'hls') {
      if (!window.Hls.isSupported()) throw new Error('HLS is unsupported.');
      hls = new window.Hls({ startLevel: -1, capLevelToPlayerSize: false, maxBufferLength: 35 });
      hls.on(window.Hls.Events.MANIFEST_PARSED, (_event, data) => {
        data.levels.forEach((level, index) => qualities.add(new Option(level.height ? `${level.height}p` : `Level ${index + 1}`, index)));
        qualities.disabled = data.levels.length < 2;
        void video.play().catch(() => {});
      });
      hls.on(window.Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) advance(state, index);
      });
      hls.attachMedia(video);
      hls.loadSource(candidate.url);
    } else {
      video.src = candidate.url;
      void video.play().catch(() => {});
    }
  } catch {
    advance(state, index);
  }
}

async function play(movie) {
  if (details.open) details.close();
  const state = { movie, index: -1, candidates: [], failed: new Set(), started: false, resume: null };
  playback = state;
  lastProgress = 0;
  $('player-title').textContent = movie.title;
  $('blocked').textContent = 'Ad blocking enabled';
  sources.replaceChildren(new Option('Finding sources…', ''));
  sources.disabled = true;
  resetVideo();
  playerStatus('Checking FMHY sources', 'Looking up streams and available resolutions…');
  if (!player.open) player.showModal();
  try {
    const result = await api.find(movie.id);
    if (playback !== state || !result) return;
    if (!result.sources.length) {
      playerStatus('No sources found', 'No integrated source returned a playable candidate for this title.');
      return;
    }
    state.candidates = result.sources;
    state.resume = result.resume;
    sources.replaceChildren(...result.sources.map((source, index) => new Option(
      `${source.source} · ${source.height ? `${source.height}p` : source.type === 'embed' ? source.domain : 'Adaptive'}`, index)));
    sources.disabled = false;
    await selectSource(state, 0);
  } catch {
    if (playback === state) playerStatus('Unable to look up sources', 'Close the player and try again.');
  }
}

function finishPlayback() {
  const state = playback;
  playback = null;
  if (state && !video.hidden && video.currentTime > 0) void api.progress(state.movie.id, video.currentTime, video.duration);
  resetVideo();
  void api.close();
  if (page === 'popular' && !query && state?.started) void showPage('popular');
}

document.querySelector('.brand').addEventListener('click', event => {
  event.preventDefault();
  search.value = '';
  clearTimeout(searchDelay);
  void showPage('popular');
});
document.querySelectorAll('[data-page]').forEach(node => node.addEventListener('click', () => {
  clearTimeout(searchDelay);
  search.value = '';
  void showPage(node.dataset.page);
}));
function searchMovies() {
  const value = search.value.trim();
  if (value !== query || page !== 'popular') void showPage('popular', value);
}
$('search-form').addEventListener('submit', event => {
  event.preventDefault();
  clearTimeout(searchDelay);
  searchMovies();
});
search.addEventListener('input', () => {
  clearTimeout(searchDelay);
  searchDelay = setTimeout(searchMovies, 320);
});
window.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !player.open && !details.open) {
    event.preventDefault();
    search.focus();
    search.select();
  }
});
$('details-close').addEventListener('click', () => details.close());
$('details-play').addEventListener('click', () => play(selected));
$('details-save').addEventListener('click', async () => {
  $('details-save').disabled = true;
  try {
    library = await api.save(selected.id, !library.saved.some(movie => movie.id === selected.id));
    savedButton();
    if (page === 'saved') void showPage('saved');
  } catch {
    $('details-save').textContent = 'Try saving again';
  } finally {
    $('details-save').disabled = false;
  }
});
$('player-close').addEventListener('click', () => player.close());
player.addEventListener('close', finishPlayback);
sources.addEventListener('change', () => {
  if (playback && !playback.exhausted) void selectSource(playback, Number(sources.value));
});
qualities.addEventListener('change', () => {
  if (hls) hls.currentLevel = Number(qualities.value);
});
new ResizeObserver(() => { void bounds(); }).observe(screen);
window.addEventListener('resize', () => { void bounds(); });
video.addEventListener('loadedmetadata', () => {
  const seconds = playback?.resume?.seconds;
  if (seconds > 10 && seconds < video.duration - 30) video.currentTime = seconds;
});
video.addEventListener('playing', () => {
  if (!playback || video.hidden) return;
  playback.started = true;
  clearTimeout(deadline);
  const candidate = playback.candidates[playback.index];
  playerStatus(`${candidate.source}${video.videoHeight ? ` · ${video.videoHeight}p` : ''}`);
});
video.addEventListener('resize', () => {
  if (playback?.started && !video.hidden && video.videoHeight) {
    playerStatus(`${playback.candidates[playback.index].source} · ${video.videoHeight}p`);
  }
});
video.addEventListener('waiting', () => {
  if (!playback?.started || video.hidden || video.paused || video.seeking) return;
  clearTimeout(deadline);
  const state = playback;
  const index = state.index;
  deadline = setTimeout(() => {
    if (!video.paused && video.readyState < 3) advance(state, index);
  }, 18_000);
});
video.addEventListener('error', () => {
  if (playback && !video.hidden && video.src) advance(playback, playback.index);
});
video.addEventListener('timeupdate', () => {
  if (!playback?.started || video.hidden || Date.now() - lastProgress < 5000) return;
  lastProgress = Date.now();
  playback.resume = { seconds: video.currentTime, duration: video.duration };
  void api.progress(playback.movie.id, video.currentTime, video.duration);
});
api.onStatus(status => {
  if (!playback || status.id !== playback.movie.id) return;
  const candidate = playback.candidates[playback.index];
  if (status.blocked) $('blocked').textContent = `${status.blocked} blocked`;
  if (candidate?.type !== 'embed') return;
  if (status.failed) advance(playback, playback.index);
  else if (status.ready) {
    playback.started = true;
    clearTimeout(deadline);
    playerStatus(`${candidate.source} · ${status.height}p`);
  }
});
void showPage();
