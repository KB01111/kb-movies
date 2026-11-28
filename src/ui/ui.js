const $ = id => document.getElementById(id);
const api = window.movies;
const main = $('main');
const content = $('content');
const search = $('search');
const details = $('details');
const player = $('player');
const video = $('video');
const screen = $('screen');
const sources = $('source-select');
const qualities = $('quality-select');
const METAHUB = 'https://images.metahub.space';
const IMDB = /^tt\d{7,12}$/;
let page = 'popular';
let viewRevision = 0;
let query = '';
let searchDelay;
let sourceQuery = '';
let selected;
let selectedEpisode;
let episodeDetails;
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

function icon(name, className = 'icon') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', className);
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function button(text, action, className = 'control', iconName = '') {
  const node = element('button', '', className);
  if (iconName) node.append(icon(iconName));
  if (text) node.append(iconName ? element('span', text) : document.createTextNode(text));
  node.addEventListener('click', action);
  return node;
}

// Loads the first image that succeeds. Cinemeta artwork is served from images.metahub.space,
// which redirects many titles to live.metahub.space, so each list falls back by IMDb ID.
function artwork(node, urls) {
  const list = [...new Set(urls.filter(Boolean))];
  let index = 0;
  node.classList.remove('loaded');
  node.onload = () => node.classList.add('loaded');
  node.onerror = () => next();
  function next() {
    if (index >= list.length) {
      node.hidden = true;
      node.removeAttribute('src');
      return;
    }
    node.hidden = false;
    node.src = list[index++];
  }
  next();
}

const metahub = (kind, movie, size = 'medium') => IMDB.test(movie?.id ?? '') ? `${METAHUB}/${kind}/${size}/${movie.id}/img` : '';
const sized = url => url?.replace(/\/poster\/small\//, '/poster/medium/');
const posterUrls = movie => [sized(movie.poster), metahub('poster', movie), movie.poster];
const backdropUrls = movie => [movie.backdrop, metahub('background', movie), metahub('background', movie, 'large'), ...posterUrls(movie)];

function movieMeta(movie) {
  return [movie.year, movie.type === 'series' ? 'Series' : '', movie.runtime, ...movie.genres.slice(0, 2),
    movie.rating ? `★ ${movie.rating.toFixed(1)}` : ''].filter(Boolean).join(' · ');
}

function metaRow(node, movie, genres = true) {
  const parts = [movie.year, movie.type === 'series' ? 'Series' : '', movie.runtime, ...(genres ? movie.genres.slice(0, 2) : [])].filter(Boolean);
  node.replaceChildren();
  if (movie.rating) {
    const rating = element('span', '', 'rating');
    rating.append(icon('star'), document.createTextNode(movie.rating.toFixed(1)));
    node.append(rating);
  }
  for (const part of parts) {
    if (node.childNodes.length) node.append(element('i', '', 'dot'));
    node.append(element('span', part));
  }
  node.setAttribute('aria-label', movieMeta(movie));
}

function episodeNumber(episode) {
  return `S${String(episode.season).padStart(2, '0')}E${String(episode.episode).padStart(2, '0')}`;
}

function heading(title, action, tag = 'h2') {
  const row = element('div', '', 'section-heading');
  row.append(element(tag, title));
  if (action) row.append(action);
  return row;
}

function empty(iconName, title, text) {
  const node = element('div', '', 'empty');
  node.append(icon(iconName), element('strong', title), element('p', text));
  return node;
}

function skeleton(withHero) {
  const fragment = document.createDocumentFragment();
  if (withHero) fragment.append(element('div', '', 'skeleton-hero'));
  const grid = element('div', '', 'movies-grid');
  for (let index = 0; index < 18; index += 1) {
    const card = element('div', '', 'movie-card skeleton');
    card.append(element('span', '', 'poster'), element('span', '', 'skeleton-line'), element('span', '', 'skeleton-line short'));
    grid.append(card);
  }
  fragment.append(grid);
  return fragment;
}

function hero(items, type) {
  const root = element('section', '', 'hero');
  root.setAttribute('aria-roledescription', 'carousel');
  root.setAttribute('aria-label', type === 'series' ? 'Featured series' : 'Featured movies');
  const dots = element('div', '', 'hero-dots');
  const slides = items.map((movie, index) => {
    const slide = element('article', '', 'hero-slide');
    slide.setAttribute('aria-roledescription', 'slide');
    const art = element('img', '', 'hero-art');
    art.alt = '';
    artwork(art, backdropUrls(movie));
    const copy = element('div', '', 'hero-copy');
    const eyebrow = element('p', '', 'eyebrow');
    eyebrow.append(icon('new'), document.createTextNode(type === 'series' ? 'Trending series' : 'Trending now'));
    const title = element('h2', movie.title, 'hero-title');
    const logo = element('img', '', 'hero-logo');
    logo.alt = movie.title;
    logo.hidden = true;
    logo.onload = () => {
      if (logo.naturalWidth < 40) return;
      logo.hidden = false;
      title.hidden = true;
    };
    logo.onerror = () => { logo.remove(); };
    logo.src = movie.logo || metahub('logo', movie);
    const meta = element('p', '', 'meta');
    metaRow(meta, movie);
    const actions = element('div', '', 'actions');
    if (type === 'series') {
      actions.append(button('View episodes', () => showDetails(movie), 'primary', 'play'),
        button('Details', () => showDetails(movie), 'control', 'info'));
    } else {
      actions.append(button('Play movie', () => play(movie), 'primary', 'play'),
        button('Movie details', () => showDetails(movie), 'control', 'info'));
    }
    copy.append(eyebrow, element('div'), meta, element('p', movie.description, 'description'), actions);
    copy.children[1].append(logo, title);
    slide.append(art, copy);
    if (items.length > 1) {
      const dot = element('button');
      dot.setAttribute('aria-label', `Show ${movie.title}`);
      dot.addEventListener('click', () => { show(index); restart(); });
      dots.append(dot);
    }
    return slide;
  });
  let current = 0;
  let timer;
  function show(index) {
    current = (index + slides.length) % slides.length;
    slides.forEach((slide, position) => {
      slide.classList.toggle('active', position === current);
      slide.inert = position !== current;
    });
    [...dots.children].forEach((dot, position) => {
      if (position === current) dot.setAttribute('aria-current', 'true');
      else dot.removeAttribute('aria-current');
    });
  }
  function restart() {
    clearInterval(timer);
    if (slides.length < 2) return;
    timer = setInterval(() => {
      if (!root.isConnected) { clearInterval(timer); return; }
      if (!root.matches(':hover, :focus-within') && !document.hidden && !player.open && !details.open) show(current + 1);
    }, 8000);
  }
  root.append(...slides);
  if (items.length > 1) root.append(dots);
  show(0);
  restart();
  return root;
}

function appendCards(container, movies) {
  let index = container.childElementCount;
  for (const movie of movies) {
    const card = $('movie-card').content.firstElementChild.cloneNode(true);
    card.style.setProperty('--i', String(Math.min(index++ % 50, 24)));
    artwork(card.querySelector('img'), posterUrls(movie));
    card.querySelector('.poster-fallback strong').textContent = movie.title;
    card.querySelector('.poster-fallback small').textContent = movie.year ?? '';
    card.querySelector('.movie-title').textContent = movie.title;
    card.querySelector('.movie-meta').textContent = [
      movie.year, movie.resumeEpisode ? episodeNumber(movie.resumeEpisode) : movie.type === 'series' ? 'Series' : movie.genres[0],
    ].filter(Boolean).join(' · ');
    if (movie.rating) {
      const badge = card.querySelector('.badge');
      badge.hidden = false;
      badge.append(icon('star'), document.createTextNode(movie.rating.toFixed(1)));
    }
    card.title = movie.title;
    card.setAttribute('aria-label', `${movie.title}${movie.year ? `, ${movie.year}` : ''}`);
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
  controls.style.marginTop = '0';
  controls.append(button('Refresh', () => showPage('sources', '', true), 'control', 'refresh'),
    button('FMHY directory', () => api.sourceDirectory(), 'control', 'external'));
  const filter = element('input', '', 'source-filter');
  filter.type = 'search';
  filter.value = sourceQuery;
  filter.placeholder = 'Filter by site, domain or category';
  filter.setAttribute('aria-label', 'Filter streaming sources');
  const list = element('div');
  const stats = element('div', '', 'stats');
  for (const [value, label] of [[count, 'Listings'], [rows.length, 'Links'], [supported, 'Playback hosts']]) {
    const stat = element('div', '', 'stat');
    stat.append(element('strong', value.toLocaleString()), element('span', label));
    stats.append(stat);
  }
  const date = new Date(directory.checked || directory.refreshed).toLocaleString();
  const toolbar = element('div', '', 'source-toolbar');
  toolbar.append(filter, element('p', directory.stale ? 'Cached directory' : `Checked ${date}`, 'notice'));
  content.replaceChildren(heading('Streaming sources', controls, 'h1'), stats, toolbar, list);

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
        fragment.append(heading(site.group, null, 'h3'), groupList);
      }
      const row = element('div', '', 'source-row');
      const name = element('div', '', 'source-name');
      name.append(element('strong', site.name),
        element('span', site.mirrorReference ? `Mirror link for ${site.listingName}`
          : site.mirror ? `Mirror of ${site.listingName}` : site.serverCount ? `${site.serverCount} listed servers` : ''));
      const open = button(site.domain, () => {
        void api.openSource(site.url).catch(() => { open.textContent = 'Refresh sources'; });
      }, 'source-link');
      open.append(icon('external'));
      open.title = site.url;
      const status = element('span', modes[site.mode],
        ['direct', 'embed'].includes(site.mode) ? 'integrated' : site.mode === 'pending' ? 'pending' : '');
      row.append(name, open, status);
      groupList.append(row);
    }
    list.replaceChildren(fragment.childElementCount ? fragment : element('p', 'No sites match this filter.', 'notice'));
  }
  filter.addEventListener('input', filterRows);
  filterRows();
}

function titleGrid(section, filter, type, result, revision) {
  const block = element('section');
  if (result.stale) block.append(element('p', 'Showing cached titles.', 'notice'));
  if (!result.items.length) {
    block.append(filter ? element('p', 'No matches.', 'notice')
      : empty('film', 'Nothing here yet', 'No titles are available in this section.'));
    return block;
  }
  const grid = element('div', '', 'movies-grid');
  const rendered = new Set();
  const add = items => {
    const fresh = items.filter(item => !rendered.has(item.id));
    fresh.forEach(item => rendered.add(item.id));
    appendCards(grid, fresh);
    return fresh.length;
  };
  add(result.items);
  block.append(grid);
  if (result.stale) return block;
  let offset = result.items.length;
  const more = button('Load more', async () => {
    more.disabled = true;
    more.textContent = 'Loading…';
    try {
      const result = await api.browse(section, filter, offset, type);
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
  block.append(more);
  return block;
}

function segmented(options) {
  const group = element('div', '', 'segmented');
  group.setAttribute('role', 'group');
  for (const [label, active, action] of options) {
    const node = button(label, active ? () => {} : action, '');
    node.setAttribute('aria-pressed', String(active));
    group.append(node);
  }
  return group;
}

async function showPage(next = page, filter = '', force = false) {
  const revision = ++viewRevision;
  page = next;
  query = filter;
  document.querySelectorAll('[data-page]').forEach(node => {
    if ((node.dataset.page === next || node.dataset.page === 'series' && next === 'series-new') && !filter) node.setAttribute('aria-current', 'page');
    else node.removeAttribute('aria-current');
  });
  content.replaceChildren(next === 'sources' ? element('p', 'Loading sources…', 'notice')
    : skeleton(!filter && (next === 'popular' || next === 'series')));
  content.setAttribute('aria-busy', 'true');
  main.scrollTo({ top: 0, behavior: 'instant' });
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
      const count = library.saved.length ? element('p', `${library.saved.length} ${library.saved.length === 1 ? 'title' : 'titles'}`) : null;
      content.replaceChildren(heading('Watchlist', count, 'h1'),
        library.saved.length ? grid : empty('saved', 'Your watchlist is empty', 'Save a movie or series from its details to see it here.'));
      return;
    }

    if (filter) {
      const [results, latestLibrary] = await Promise.all([
        Promise.allSettled(['movie', 'series'].map(type => api.browse('popular', filter, 0, type))),
        api.library(),
      ]);
      if (revision !== viewRevision) return;
      library = latestLibrary;
      content.replaceChildren(heading(`Results for “${filter}”`, null, 'h1'));
      results.forEach((result, index) => {
        const type = index ? 'series' : 'movie';
        content.append(heading(index ? 'Series' : 'Movies'),
          result.status === 'fulfilled' ? titleGrid('popular', filter, type, result.value, revision)
            : button('Retry', () => showPage('popular', filter)));
      });
      return;
    }

    const type = next.startsWith('series') ? 'series' : 'movie';
    const section = next === 'new' || next === 'series-new' ? 'new' : 'popular';
    const [result, latestLibrary] = await Promise.all([api.browse(section, '', 0, type), api.library()]);
    if (revision !== viewRevision) return;
    library = latestLibrary;
    const featured = next === 'popular' || next === 'series'
      ? result.items.filter(movie => movie.backdrop && movie.description && (type === 'series' || movie.tmdbId)).slice(0, 6)
      : [];
    content.replaceChildren();
    if (featured.length) content.append(hero(featured, type));
    const recent = library.recent.filter(item => next === 'popular' || item.type === type);
    if ((next === 'popular' || next === 'series') && recent.length) {
      const rail = element('div', '', 'rail');
      appendCards(rail, recent);
      content.append(heading('Continue watching'), rail);
    }
    const switchSeries = type === 'series'
      ? segmented([
        ['Popular', section === 'popular', () => showPage('series')],
        ['New', section === 'new', () => showPage('series-new')],
      ])
      : null;
    const title = section === 'new' ? (type === 'series' ? 'New series' : 'New movies') : type === 'series' ? 'Popular series' : 'Popular movies';
    content.append(heading(title, switchSeries, 'h1'), titleGrid(section, '', type, result, revision));
  } catch {
    if (revision !== viewRevision) return;
    content.replaceChildren(empty('info', 'Could not load this page', 'Check your connection and try again.'),
      button('Try again', () => showPage(next, filter, force), 'control load-more', 'refresh'));
  } finally {
    if (revision === viewRevision) content.setAttribute('aria-busy', 'false');
  }
}

function savedButton() {
  const saved = library.saved.some(item => item.id === selected?.id);
  const node = $('details-save');
  node.replaceChildren(icon(saved ? 'check' : 'plus'), element('span', saved ? 'In watchlist' : 'Watchlist'));
  node.setAttribute('aria-pressed', String(saved));
}

function setEpisodeChoice(episode) {
  selectedEpisode = episode;
  const playButton = $('details-play');
  playButton.disabled = !episode?.playable;
  playButton.querySelector('span').textContent = episode
    ? `${episode.position?.seconds >= 10 && !episode.watched ? 'Resume' : 'Play'} ${episodeNumber(episode)}`
    : 'Select an episode';
}

function renderSeason(season, preferredKey) {
  const episodes = episodeDetails.episodes.filter(item => item.season === season);
  const preferred = episodes.find(item => item.key === preferredKey && item.playable)
    ?? episodes.find(item => item.playable && !item.watched) ?? episodes.find(item => item.playable);
  setEpisodeChoice(preferred);
  const list = $('episode-list');
  list.replaceChildren();
  for (const episode of episodes) {
    const row = button('', () => play(selected, episode), 'episode');
    row.disabled = !episode.playable;
    row.dataset.episode = episode.key;
    if (episode === preferred) row.setAttribute('aria-current', 'true');
    const preview = element('span', episodeNumber(episode), 'episode-thumb');
    const art = element('img');
    art.alt = '';
    art.loading = 'lazy';
    artwork(art, [episode.thumbnail]);
    preview.append(art, icon('play'));
    const text = element('span', '', 'episode-copy');
    const caption = episode.watched ? 'Watched' : !episode.playable ? `Airs ${new Date(episode.aired).toLocaleDateString()}`
      : episode.position?.seconds >= 10 ? 'In progress' : '';
    text.append(element('strong', `${episode.episode}. ${episode.title}`), element('span', episode.description));
    if (caption) text.append(element('span', caption, 'tag'));
    if (episode.position?.seconds >= 10 && !episode.watched) {
      const progress = element('progress');
      progress.max = episode.position.duration;
      progress.value = episode.position.seconds;
      progress.setAttribute('aria-label', 'Episode progress');
      text.append(progress);
    }
    row.append(preview, text);
    list.append(row);
  }
}

function genreChips(movie) {
  $('details-genres').replaceChildren(...movie.genres.slice(0, 5).map(genre => element('span', genre, 'chip')));
}

async function loadEpisodes(movie) {
  const list = $('episode-list');
  list.replaceChildren(element('p', 'Loading episodes…', 'notice'));
  try {
    const result = await api.seriesDetails(movie.id);
    if (selected !== movie || !details.open) return;
    episodeDetails = result;
    metaRow($('details-meta'), result.title, false);
    genreChips(result.title);
    $('details-desc').textContent = result.title.description;
    const seasons = [...new Set(result.episodes.map(episode => episode.season))];
    if (!seasons.length) {
      list.replaceChildren(element('p', 'Episode listings are unavailable.', 'notice'), button('Retry', () => loadEpisodes(movie)));
      return;
    }
    const select = $('season-select');
    select.replaceChildren(...seasons.map(season => new Option(season ? `Season ${season}` : 'Specials', season)));
    const key = movie.resumeEpisode?.key ?? result.suggestedKey;
    select.value = String(result.episodes.find(episode => episode.key === key)?.season ?? seasons[0]);
    select.hidden = false;
    renderSeason(Number(select.value), key);
  } catch {
    if (selected === movie && details.open) {
      list.replaceChildren(element('p', 'Could not load episodes.', 'notice'), button('Retry', () => loadEpisodes(movie)));
    }
  }
}

function showDetails(movie) {
  selected = movie;
  selectedEpisode = null;
  episodeDetails = null;
  $('episodes').hidden = movie.type !== 'series';
  $('season-select').hidden = true;
  $('details-title').textContent = movie.title;
  metaRow($('details-meta'), movie, false);
  genreChips(movie);
  $('details-desc').textContent = movie.description;
  $('details-play').disabled = movie.type === 'series';
  $('details-play').querySelector('span').textContent = movie.type === 'series' ? 'Select an episode' : movie.seconds ? 'Resume movie' : 'Play movie';
  artwork($('details-image'), backdropUrls(movie));
  artwork($('details-poster'), posterUrls(movie));
  savedButton();
  details.scrollTop = 0;
  details.showModal();
  if (movie.type === 'series') void loadEpisodes(movie);
}

function playerStatus(text, message = '', busy = true) {
  $('player-status').textContent = text;
  $('player-message').textContent = message;
  $('player-message').hidden = !message;
  $('player-message').classList.toggle('idle', !busy);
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
  return api.bounds(playback.key, { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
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
    playerStatus('No source started playback', 'The available sources did not respond. Close the player and try again.', false);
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
    if (!await api.select(state.key, index)) throw new Error('Playback session ended.');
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

async function play(movie, episode = null) {
  if (details.open) details.close();
  const state = {
    movie, episode, key: episode?.key ?? movie.id,
    index: -1, candidates: [], failed: new Set(), started: false, resume: null, next: null,
  };
  playback = state;
  lastProgress = 0;
  $('player-title').textContent = episode ? `${movie.title} · ${episodeNumber(episode)} · ${episode.title}` : movie.title;
  $('next-episode').hidden = true;
  $('next-episode').disabled = false;
  $('autoplay-next-label').hidden = true;
  $('blocked').replaceChildren(icon('shield'), document.createTextNode('Ad blocking enabled'));
  sources.replaceChildren(new Option('Finding sources…', ''));
  sources.disabled = true;
  resetVideo();
  playerStatus('Checking FMHY sources', 'Looking up streams and available resolutions…');
  if (!player.open) player.showModal();
  try {
    const result = await api.find(state.key);
    if (playback !== state || !result) return;
    state.next = result.next;
    if (state.next) {
      $('next-episode').hidden = false;
      $('next-episode').title = `${episodeNumber(state.next)} · ${state.next.title}`;
      $('autoplay-next-label').hidden = false;
    }
    if (!result.sources.length) {
      playerStatus('No sources found', 'No integrated source returned a playable candidate for this title.', false);
      return;
    }
    state.candidates = result.sources;
    state.resume = result.resume;
    sources.replaceChildren(...result.sources.map((source, index) => new Option(
      `${source.source} · ${source.height ? `${source.height}p` : source.type === 'embed' ? source.domain : 'Adaptive'}`, index)));
    sources.disabled = false;
    await selectSource(state, 0);
  } catch {
    if (playback === state) playerStatus('Unable to look up sources', 'Close the player and try again.', false);
  }
}

function saveVideoPosition(state) {
  if (!state || video.hidden || !(video.currentTime > 0)) return Promise.resolve();
  return api.progress(state.key, video.currentTime, video.duration).catch(() => {});
}

async function playNext(state) {
  if (!state?.next || playback !== state || state.advancing) return;
  state.advancing = true;
  $('next-episode').disabled = true;
  await saveVideoPosition(state);
  if (playback === state && player.open) await play(state.movie, state.next);
}

function finishPlayback() {
  const state = playback;
  playback = null;
  void saveVideoPosition(state);
  resetVideo();
  void api.close();
  if ((page === 'popular' || page === 'series') && !query && state?.started) void showPage(page);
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
search.addEventListener('keydown', event => {
  if (event.key === 'Escape' && search.value) {
    search.value = '';
    clearTimeout(searchDelay);
    searchMovies();
  }
});
window.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !player.open && !details.open) {
    event.preventDefault();
    search.focus();
    search.select();
  }
});
$('details-close').addEventListener('click', () => details.close());
details.addEventListener('click', event => { if (event.target === details) details.close(); });
$('details-play').addEventListener('click', () => play(selected, selectedEpisode));
$('season-select').addEventListener('change', event => renderSeason(Number(event.target.value)));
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
$('next-episode').addEventListener('click', () => playNext(playback));
const autoplayNext = $('autoplay-next');
try { autoplayNext.checked = localStorage.getItem('autoplay-next') === 'true'; } catch { /* storage unavailable */ }
autoplayNext.addEventListener('change', () => {
  try { localStorage.setItem('autoplay-next', String(autoplayNext.checked)); } catch { /* storage unavailable */ }
});
player.addEventListener('close', finishPlayback);
sources.addEventListener('change', () => {
  if (playback && !playback.exhausted) void selectSource(playback, Number(sources.value));
});
qualities.addEventListener('change', () => {
  if (hls) hls.currentLevel = Number(qualities.value);
});
new ResizeObserver(() => { void bounds(); }).observe(screen);
window.addEventListener('resize', () => { void bounds(); });
player.addEventListener('animationend', () => { void bounds(); });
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
  if (video.seeking) return;
  lastProgress = Date.now();
  playback.resume = { seconds: video.currentTime, duration: video.duration };
  void saveVideoPosition(playback);
});
video.addEventListener('ended', () => {
  const state = playback;
  if (!state?.episode || video.hidden) return;
  if (autoplayNext.checked && state.next) void playNext(state);
  else void saveVideoPosition(state);
});
api.onStatus(status => {
  if (!playback || status.id !== playback.key) return;
  const candidate = playback.candidates[playback.index];
  if (status.blocked) $('blocked').replaceChildren(icon('shield'), document.createTextNode(`${status.blocked} blocked`));
  if (candidate?.type !== 'embed') return;
  if (status.ended && autoplayNext.checked) void playNext(playback);
  if (status.failed) advance(playback, playback.index);
  else if (status.ready) {
    playback.started = true;
    clearTimeout(deadline);
    playerStatus(`${candidate.source} · ${status.height}p`);
  }
});
void showPage();
