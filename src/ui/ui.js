import { estimateSubtitleDelay } from './subtitles.js';
import {
  AUDIO_PREFERENCE_OPTIONS,
  audioSourceTier,
  formatAudioLanguage,
  formatAudioTrackLabel,
  normalizeAudioPreference,
  normalizeSourceAudioLanguages,
  preferredAudioTrackIndex,
  trackAudioLanguage,
} from './audio.js';

const $ = id => document.getElementById(id);
const api = window.movies;
const main = $('main');
const content = $('content');
const search = $('search');
const details = $('details');
const player = $('player');
const video = $('video');
const sources = $('source-select');
const qualities = $('quality-select');
const subtitleSelect = $('subtitle-select');
const subtitleLabel = $('subtitle-label');
const subtitleDelayLabel = $('subtitle-delay-label');
const subtitleDelayValue = $('subtitle-delay-value');
const subtitleAutoSync = $('subtitle-autosync');
const subtitleSyncStatus = $('subtitle-sync-status');
const subtitleSizeLabel = $('subtitle-size-label');
const subtitleSizeSelect = $('subtitle-size-select');
const sourceBlock = $('source-block');
const screen = $('screen');
const audioSelect = $('audio-select');
const audioLabel = $('audio-label');
const speedSelect = $('speed-select');
const speedLabel = $('speed-label');
const playerOsd = $('player-osd');
const siteDialog = $('site-browser');
const siteStage = $('site-stage');
const METAHUB = 'https://images.metahub.space';
const IMDB = /^tt\d{7,12}$/;
const DIRECT_IMG_HOSTS = new Set(['images.metahub.space', 'live.metahub.space', 'episodes.metahub.space', 'image.tmdb.org']);
// The categories the catalog filters on, kept in the order the chips are shown.
const GENRES = ['Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama',
  'Family', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller'];

let page = 'popular';
let viewRevision = 0;
let query = '';
let activeSource = 'all';
let activeGenre = '';
let availableProviders = [];
let searchDelay;
let suggestDelay;
let suggestRevision = 0;
let suggestionNodes = [];
let suggestionIndex = -1;
let sourceQuery = '';
let sourceFilterChip = 'all';
let watchlistFilter = 'all';
let watchlistSort = 'recent';
let selected;
let selectedEpisode;
let selectedMovieWatched = false;
let episodeDetails;
let library = { saved: [], recent: [] };
let playback;
let profileSwitching = false;
let hls;
let deadline;
let osdTimer;
let episodeRefreshTimer;
let lastProgress = 0;
let mainFullscreen = false;
let subtitleUserChoice = false;
let subtitleSelectionGeneration = 0;
let audioSyncTimer;
let audioSyncTask;
let subtitleAudioPersistent;
const audioSyncAttempted = new WeakSet();
let qualityPinned = false;
let audioUserChoice = false;
let audioPreferenceDirty = false;
let preferredAudioLang = loadPreferredAudioLang();
let blockedSourceDomains = loadBlockedSourceDomains();
let siteState = { open: false, url: '', title: '', loading: false, canGoBack: false, canGoForward: false, blocked: 0, fullscreen: false };
let playerSeries;
let theatreTimer;
let fullscreenPending = false;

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

function imgUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:') return '';
    if (DIRECT_IMG_HOSTS.has(parsed.hostname)) return parsed.href;
    return `kb-app://library/img?u=${encodeURIComponent(parsed.href)}`;
  } catch {
    return '';
  }
}

function formatQuality(height, fallback = 'Adaptive') {
  const h = Number(height) || 0;
  if (h >= 2160) return `4K (${h}p)`;
  if (h >= 1440) return `2K (${h}p)`;
  if (h > 0) return `${h}p`;
  return fallback;
}

// Loads the first image that succeeds. Cinemeta artwork is served from images.metahub.space,
// and provider-hosted posters are routed safely through the local image proxy.
function artwork(node, urls) {
  const list = [...new Set(urls.map(imgUrl).filter(Boolean))];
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
  return [movie.year, movie.type === 'series' ? 'Series' : '', movie.runtime, movie.maxQuality, ...(movie.genres || []).slice(0, 2),
    movie.rating ? `★ ${movie.rating.toFixed(1)}` : ''].filter(Boolean).join(' · ');
}

function metaRow(node, movie, genres = true) {
  const parts = [movie.year, movie.type === 'series' ? 'Series' : '', movie.runtime, ...(genres ? (movie.genres || []).slice(0, 2) : [])].filter(Boolean);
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

function providerBar(onSelect) {
  const bar = element('div', '', 'provider-bar');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Catalog source');
  const options = [
    { id: 'all', name: 'All catalogs', tag: '' },
    { id: 'cinemeta', name: 'Cinemeta', tag: '' },
    ...availableProviders.map(p => ({ id: p.id, name: p.name, tag: p.maxQuality || '' })),
  ];
  for (const opt of options) {
    const pill = element('button', '', 'provider-pill');
    pill.append(document.createTextNode(opt.name));
    if (opt.tag) pill.append(element('span', opt.tag, 'pill-tag'));
    pill.setAttribute('aria-pressed', String(activeSource === opt.id));
    pill.addEventListener('click', () => {
      if (activeSource === opt.id) return;
      activeSource = opt.id;
      onSelect(opt.id);
    });
    bar.append(pill);
  }
  return bar;
}

function categoryBar(onSelect) {
  const bar = element('div', '', 'category-bar');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Category');
  for (const id of ['', ...GENRES]) {
    const label = id || 'All categories';
    const pill = element('button', label, 'provider-pill');
    pill.setAttribute('aria-pressed', String(activeGenre === id));
    pill.addEventListener('click', () => {
      if (activeGenre === id) return;
      activeGenre = id;
      onSelect(id);
    });
    bar.append(pill);
  }
  return bar;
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
    const logoUrl = imgUrl(movie.logo || metahub('logo', movie));
    if (logoUrl) logo.src = logoUrl;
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
  // Motion-sensitive viewers get a still hero: the rotation never starts, and the
  // control below lets anyone else stop it.
  const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)');
  let paused = Boolean(reducedMotion?.matches);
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
    if (paused || slides.length < 2) return;
    timer = setInterval(() => {
      if (!root.isConnected) { clearInterval(timer); return; }
      if (!root.matches(':hover, :focus-within') && !document.hidden && !player.open && !details.open && !siteDialog.open) show(current + 1);
    }, 8000);
  }
  root.append(...slides);
  if (items.length > 1) {
    const toggle = button('', () => {
      paused = !paused;
      syncToggle();
      restart();
    }, 'hero-toggle', paused ? 'play' : 'pause');
    function syncToggle() {
      toggle.setAttribute('aria-label', paused ? 'Play featured rotation' : 'Pause featured rotation');
      toggle.title = paused ? 'Play featured rotation' : 'Pause featured rotation';
      toggle.querySelector('use')?.setAttribute('href', paused ? '#i-play' : '#i-pause');
      toggle.setAttribute('aria-pressed', String(paused));
    }
    syncToggle();
    dots.append(toggle);
    root.append(dots);
  }
  show(0);
  restart();
  return root;
}

function appendCards(container, movies, { onRemove } = {}) {
  let index = container.childElementCount;
  for (const movie of movies) {
    const card = $('movie-card').content.firstElementChild.cloneNode(true);
    card.style.setProperty('--i', String(Math.min(index++ % 50, 24)));
    artwork(card.querySelector('img'), posterUrls(movie));
    card.querySelector('.poster-fallback strong').textContent = movie.title;
    card.querySelector('.poster-fallback small').textContent = movie.year ?? '';
    card.querySelector('.movie-title').textContent = movie.title;
    const providerHint = movie.providers?.length ? movie.providers[0].name : '';
    card.querySelector('.movie-meta').textContent = [
      movie.year,
      movie.resumeEpisode ? episodeNumber(movie.resumeEpisode) : movie.type === 'series' ? 'Series' : (movie.genres?.[0] || providerHint),
    ].filter(Boolean).join(' · ');
    if (movie.rating) {
      const badge = card.querySelector('.badge');
      badge.hidden = false;
      badge.append(icon('star'), document.createTextNode(movie.rating.toFixed(1)));
    }
    if (movie.maxQuality === '4K' || movie.maxQuality === '2160p') {
      const qBadge = card.querySelector('.quality-badge');
      qBadge.hidden = false;
      qBadge.textContent = '4K';
    }
    card.title = movie.title;
    card.setAttribute('aria-label', `${movie.title}${movie.year ? `, ${movie.year}` : ''}`);
    if (movie.duration) {
      card.querySelector('.progress').hidden = false;
      card.querySelector('.progress span').style.width = `${movie.seconds / movie.duration * 100}%`;
    }
    card.addEventListener('click', () => showDetails(movie));
    // The remove control is a real button beside the card rather than inside it:
    // interactive content may not be nested in the card's own button.
    const wrap = element('div', '', 'card-wrap');
    wrap.append(card);
    if (typeof onRemove === 'function') {
      const removeBtn = button('', event => {
        event.stopPropagation();
        onRemove(movie, wrap);
      }, 'card-remove', 'close');
      removeBtn.setAttribute('aria-label', `Remove ${movie.title} from continue watching`);
      removeBtn.title = 'Remove from Continue watching';
      wrap.append(removeBtn);
    }
    container.append(wrap);
  }
}

function syncSiteBounds() {
  if (!siteDialog.open || siteState.fullscreen) return Promise.resolve();
  const rect = siteStage.getBoundingClientRect();
  return api.siteBounds({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
}

function updateSiteChrome() {
  $('site-title').textContent = siteState.title || 'Streaming site';
  $('site-url').textContent = siteState.url || '';
  $('site-back').disabled = !siteState.canGoBack;
  $('site-forward').disabled = !siteState.canGoForward;
  $('site-blocked').querySelector('span').textContent = siteState.blocked ? `${siteState.blocked} blocked` : 'Ad block on';
  const fsUse = $('site-fullscreen').querySelector('use');
  if (fsUse) fsUse.setAttribute('href', siteState.fullscreen ? '#i-compress' : '#i-expand');
  document.documentElement.classList.toggle('player-fullscreen', Boolean(mainFullscreen || siteState.fullscreen));
}

async function openInAppSite(url, title = '') {
  if (details.open) details.close();
  if (player.open) player.close();
  let fallbackTitle = title;
  try {
    if (!fallbackTitle) fallbackTitle = new URL(url).hostname;
    siteState = { ...siteState, open: true, url, title: fallbackTitle, blocked: 0, fullscreen: false };
    updateSiteChrome();
    if (!siteDialog.open) siteDialog.showModal();
    await api.openSite(url, fallbackTitle);
    await syncSiteBounds();
  } catch {
    void api.openSource(url).catch(() => {});
    if (siteDialog.open) siteDialog.close();
  }
}

function showDirectory(directory) {
  const rows = directory.items;
  const modes = { direct: 'Direct adapter', embed: 'Media discovery', pending: 'Check pending', listed: 'In-app browser' };
  const count = new Set(rows.map(site => site.listing ?? site.domain)).size;
  const supported = new Set(rows.filter(site => ['direct', 'embed'].includes(site.mode)).map(site => site.domain)).size;
  const controls = element('div', '', 'actions');
  controls.style.marginTop = '0';
  controls.append(button('Refresh', () => showPage('sources', '', true), 'control', 'refresh'),
    button('FMHY directory', () => api.sourceDirectory(), 'control', 'external'));

  // Featured Custom Direct Adapters + Nepu in-app shortcut
  const adapterSection = element('section');
  adapterSection.append(heading('Direct Custom Adapters & Dedicated Sites', null, 'h2'));
  const adapterGrid = element('div', '', 'adapter-grid');
  for (const prov of availableProviders) {
    const card = element('article', '', 'adapter-card');
    const head = element('div', '', 'adapter-card-head');
    head.append(element('strong', prov.name));
    if (prov.maxQuality) head.append(element('span', prov.maxQuality, 'chip accent'));
    const desc = element('p', prov.capabilities.directStream
      ? 'Full in-app catalog, search & direct adaptive HLS streaming.'
      : 'Full in-app catalog & search with direct/in-app playback.');
    const cardActions = element('div', '', 'adapter-card-actions');
    cardActions.append(
      button('Browse catalog', () => {
        activeSource = prov.id;
        void showPage('popular');
      }, 'primary', 'discover'),
      button('Open in app', () => openInAppSite(prov.primaryUrl, prov.name), 'control', 'globe'),
    );
    card.append(head, desc, cardActions);
    adapterGrid.append(card);
  }
  // Dedicated quick-launch card for Nepu (Cloudflare-protected -> opens cleanly in visible ad-blocked in-app view)
  const nepuCard = element('article', '', 'adapter-card');
  const nepuHead = element('div', '', 'adapter-card-head');
  nepuHead.append(element('strong', 'NEPU'), element('span', '4K · In-App', 'chip good'));
  const nepuDesc = element('p', 'Dedicated 4K site protected by Cloudflare — browse and watch directly in our ad-blocked in-app view with fullscreen.');
  const nepuActions = element('div', '', 'adapter-card-actions');
  nepuActions.append(button('Watch on NEPU', () => openInAppSite('https://nepu.io/', 'NEPU'), 'primary', 'globe'));
  nepuCard.append(nepuHead, nepuDesc, nepuActions);
  adapterGrid.append(nepuCard);
  adapterSection.append(adapterGrid);

  const filter = element('input', '', 'source-filter');
  filter.type = 'search';
  filter.value = sourceQuery;
  filter.placeholder = 'Filter by site, domain, 4K or category';
  filter.setAttribute('aria-label', 'Filter streaming sources');
  const chipBar = element('div', '', 'provider-bar');
  const chips = [
    ['all', 'All sites'],
    ['direct', 'Direct adapters'],
    ['4k', '4K'],
    ['dedicated', 'Dedicated-Server'],
    ['embed', 'Media discovery'],
  ];
  const chipNodes = chips.map(([id, label]) => {
    const c = element('button', label, 'provider-pill');
    c.setAttribute('aria-pressed', String(sourceFilterChip === id));
    c.addEventListener('click', () => {
      sourceFilterChip = id;
      chipNodes.forEach((node, idx) => node.setAttribute('aria-pressed', String(chips[idx][0] === id)));
      filterRows();
    });
    chipBar.append(c);
    return c;
  });

  const list = element('div');
  const stats = element('div', '', 'stats');
  for (const [value, label] of [[count, 'Listings'], [rows.length, 'Links'], [supported, 'Player sources'], [availableProviders.length, 'Custom Adapters']]) {
    const stat = element('div', '', 'stat');
    stat.append(element('strong', value.toLocaleString()), element('span', label));
    stats.append(stat);
  }
  const date = new Date(directory.checked || directory.refreshed).toLocaleString();
  const toolbar = element('div', '', 'source-toolbar');
  toolbar.append(filter, element('p', directory.stale ? 'Cached directory' : `Checked ${date}`, 'notice'));

  const audioCard = element('section', '', 'audio-pref-card');
  const audioCopy = element('div', '', 'audio-pref-copy');
  audioCopy.append(
    element('strong', 'Preferred audio track'),
    element('p', 'Automatically selects matching audio tracks and dubbed or original sources when available.'),
  );
  const audioControl = element('div', '', 'audio-pref-control');
  const audioPrefSelect = element('select');
  audioPrefSelect.id = 'preferred-audio-select';
  audioPrefSelect.setAttribute('aria-label', 'Preferred audio track');
  const audioOptions = [...AUDIO_PREFERENCE_OPTIONS];
  if (preferredAudioLang && !audioOptions.some(opt => opt.value === preferredAudioLang)) {
    audioOptions.push({ value: preferredAudioLang, label: formatAudioLanguage(preferredAudioLang) });
  }
  for (const opt of audioOptions) {
    audioPrefSelect.add(new Option(opt.label, opt.value, false, preferredAudioLang === opt.value));
  }
  const audioSaved = element('span', '', 'audio-pref-saved');
  audioSaved.setAttribute('role', 'status');
  audioSaved.setAttribute('aria-live', 'polite');
  let audioSavedTimer;
  audioPrefSelect.addEventListener('change', async () => {
    await setPreferredAudioLang(audioPrefSelect.value);
    audioSaved.textContent = 'Saved';
    clearTimeout(audioSavedTimer);
    audioSavedTimer = setTimeout(() => { audioSaved.textContent = ''; }, 1800);
  });
  audioControl.append(audioPrefSelect, audioSaved);
  audioCard.append(audioCopy, audioControl);

  content.replaceChildren(heading('Streaming sources', controls, 'h1'), stats, audioCard, adapterSection, toolbar, chipBar, list);

  function filterRows() {
    sourceQuery = filter.value;
    const searchTerm = sourceQuery.trim().toLowerCase();
    const fragment = document.createDocumentFragment();
    let previousGroup;
    let groupList;
    for (const site of rows) {
      if (sourceFilterChip === 'direct' && site.mode !== 'direct' && !site.customAdapter) continue;
      if (sourceFilterChip === '4k' && !/^(?:4K|2160p)$/i.test(site.quality || '')) continue;
      if (sourceFilterChip === 'dedicated' && site.group !== 'Dedicated-Server') continue;
      if (sourceFilterChip === 'embed' && site.mode !== 'embed') continue;
      if (searchTerm && ![site.name, site.listingName, site.url, site.group, site.quality, ...(site.tags || []), modes[site.mode]].some(value => value?.toLowerCase().includes(searchTerm))) continue;
      if (site.group !== previousGroup) {
        previousGroup = site.group;
        groupList = element('div', '', 'source-list');
        fragment.append(heading(site.group, null, 'h3'), groupList);
      }
      const row = element('div', '', 'source-row');
      const name = element('div', '', 'source-name');
      const nameHead = element('div', '', 'source-name-head');
      if (site.superstar || site.starred) nameHead.append(element('span', site.superstar ? '🌟' : '⭐', 'source-star'));
      nameHead.append(element('strong', site.name));
      if (site.quality) nameHead.append(element('span', site.quality, 'source-q'));
      const subtitle = site.mirrorReference ? `Mirror link for ${site.listingName}`
        : site.mirror ? `Mirror of ${site.listingName}`
        : [site.serverCount ? `${site.serverCount} listed servers` : '', ...(site.tags || []).slice(0, 3)].filter(Boolean).join(' · ');
      name.append(nameHead, element('span', subtitle, 'sub'));

      const open = button(site.domain, () => {
        if (site.canBrowseInApp) void openInAppSite(site.url, site.name);
        else void api.openSource(site.url).catch(() => { open.textContent = 'Refresh sources'; });
      }, 'source-link');
      open.append(icon(site.canBrowseInApp ? 'globe' : 'external'));
      open.title = site.canBrowseInApp ? `Browse ${site.name} in app (ad-blocked)` : site.url;

      const right = element('div', '', 'source-row-right');
      if (site.customAdapter) {
        const catBtn = button('Catalog', () => {
          activeSource = site.customAdapter.id;
          void showPage('popular');
        }, 'control');
        catBtn.style.height = '26px';
        catBtn.style.padding = '0 10px';
        catBtn.style.fontSize = '11.5px';
        right.append(catBtn);
      }
      const status = element('span', modes[site.mode],
        `source-status ${['direct', 'embed'].includes(site.mode) ? 'integrated' : site.mode === 'pending' ? 'pending' : ''}`);
      right.append(status);
      if (site.canBrowseInApp) {
        const ext = button('', () => void api.openSource(site.url).catch(() => {}), 'source-ext-btn', 'external');
        ext.title = 'Open in external browser';
        ext.setAttribute('aria-label', `Open ${site.name} in external browser`);
        right.append(ext);
      }
      row.append(name, open, right);
      groupList.append(row);
    }
    list.replaceChildren(fragment.childElementCount ? fragment : element('p', 'No sites match this filter.', 'notice'));
  }
  filter.addEventListener('input', filterRows);
  filterRows();
}

function providerStatusBanner(providerStatus, source) {
  if (!providerStatus || source === 'all' || source === 'cinemeta') return null;
  const status = providerStatus[source];
  if (!status || status === 'ok' || status === 'cached' || status === 'empty') return null;
  const prov = availableProviders.find(p => p.id === source);
  const name = prov?.name || source;
  const banner = element('div', '', 'provider-notice');
  const message = status === 'challenge'
    ? `${name} is currently protected by a browser verification check. Browse it directly in our ad-blocked in-app view.`
    : `${name} did not respond right now. Try again shortly or open it in our ad-blocked in-app view.`;
  banner.append(element('span', message));
  if (prov?.primaryUrl) {
    banner.append(button(`Open ${name} in app`, () => openInAppSite(prov.primaryUrl, name), 'control', 'globe'));
  }
  return banner;
}

function titleGrid(section, filter, type, result, revision, source = activeSource) {
  const genre = activeGenre;
  const block = element('section');
  const statusBanner = providerStatusBanner(result.providerStatus, source);
  if (statusBanner) block.append(statusBanner);
  if (result.stale) block.append(element('p', 'Showing cached titles.', 'notice'));
  if (!result.items.length) {
    if (filter) {
      block.append(element('p', `No ${genre ? `${genre} ` : ''}matches.`, 'notice'));
    } else if (genre) {
      block.append(empty('film', `Nothing in ${genre} yet`, 'Try another category, or search for a title by name.'),
        button('All categories', () => { activeGenre = ''; void showPage(page, query); }, 'control load-more'));
    } else {
      block.append(empty('film', 'Nothing here yet', 'No titles are available in this section.'));
    }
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
  if (result.stale || result.hasMore === false) return block;
  let offset = result.nextOffset ?? result.items.length;
  let nextPage = result.nextPage ?? 2;
  const more = button('Load more', async () => {
    more.disabled = true;
    more.textContent = 'Loading…';
    try {
      const nextRes = await api.browseCatalog({ section, filter, offset, page: nextPage, type, source: activeSource, genre });
      if (revision !== viewRevision) return;
      offset = nextRes.nextOffset ?? (offset + nextRes.items.length);
      nextPage = nextRes.nextPage ?? (nextPage + 1);
      const added = add(nextRes.items);
      more.hidden = !added || nextRes.hasMore === false;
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
    if (!availableProviders.length && typeof api.providers === 'function') {
      availableProviders = await api.providers().catch(() => []);
    }

    if (page === 'sources') {
      const directory = await api.sources(force);
      if (revision !== viewRevision) return;
      showDirectory(directory);
      return;
    }

    if (page === 'saved') {
      library = await api.library();
      if (revision !== viewRevision) return;
      const count = library.saved.length ? element('p', `${library.saved.length} ${library.saved.length === 1 ? 'title' : 'titles'}`) : null;
      if (!library.saved.length) {
        content.replaceChildren(heading('Watchlist', count, 'h1'),
          empty('saved', 'Your watchlist is empty', 'Save a movie or series from its details to see it here.'));
        return;
      }
      const grid = element('div', '', 'movies-grid');
      const renderSaved = () => {
        const filtered = library.saved.filter(item =>
          watchlistFilter === 'all' || (watchlistFilter === 'series' ? item.type === 'series' : item.type !== 'series')
        );
        const ordered = [...filtered];
        if (watchlistSort === 'title') ordered.sort((a, b) => a.title.localeCompare(b.title));
        else if (watchlistSort === 'rating') ordered.sort((a, b) => (b.rating || 0) - (a.rating || 0));
        else if (watchlistSort === 'year') ordered.sort((a, b) => Number(b.year || 0) - Number(a.year || 0));
        grid.replaceChildren();
        if (ordered.length) appendCards(grid, ordered);
        else grid.append(element('p', 'No saved titles match this filter.', 'notice'));
      };
      const toolbar = element('div', '', 'watchlist-toolbar');
      const filterGroup = segmented([
        ['All', watchlistFilter === 'all', () => { watchlistFilter = 'all'; void showPage('saved'); }],
        ['Movies', watchlistFilter === 'movie', () => { watchlistFilter = 'movie'; void showPage('saved'); }],
        ['Series', watchlistFilter === 'series', () => { watchlistFilter = 'series'; void showPage('saved'); }],
      ]);
      const sortSelect = element('select');
      sortSelect.setAttribute('aria-label', 'Sort watchlist');
      for (const [val, label] of [['recent', 'Recently added'], ['title', 'Title (A–Z)'], ['rating', 'Highest rated'], ['year', 'Newest year']]) {
        const opt = new Option(label, val, false, watchlistSort === val);
        sortSelect.add(opt);
      }
      sortSelect.addEventListener('change', () => {
        watchlistSort = sortSelect.value;
        renderSaved();
      });
      toolbar.append(filterGroup, sortSelect);
      renderSaved();
      content.replaceChildren(heading('Watchlist', count, 'h1'), toolbar, grid);
      return;
    }

    if (filter) {
      const [results, latestLibrary] = await Promise.all([
        Promise.allSettled(['movie', 'series'].map(type =>
          api.browseCatalog({ section: 'popular', filter, offset: 0, page: 1, type, source: activeSource, genre: activeGenre })
        )),
        api.library(),
      ]);
      if (revision !== viewRevision) return;
      library = latestLibrary;
      const categorySuffix = activeGenre ? ` in ${activeGenre}` : '';
      const total = results.reduce((sum, result) => sum + (result.status === 'fulfilled' ? result.value.items.length : 0), 0);
      content.replaceChildren(
        heading(`Results for “${filter}”${categorySuffix}`,
          element('p', total ? `${total} ${total === 1 ? 'title' : 'titles'}` : 'No matches'), 'h1'),
        providerBar(() => void showPage('popular', filter)),
        categoryBar(() => void showPage('popular', filter)),
      );
      results.forEach((result, index) => {
        const type = index ? 'series' : 'movie';
        const items = result.status === 'fulfilled' ? result.value.items : [];
        const count = items.length ? element('p', `${items.length} ${items.length === 1 ? 'title' : 'titles'}`) : null;
        content.append(heading(index ? 'Series' : 'Movies', count),
          result.status === 'fulfilled' ? titleGrid('popular', filter, type, result.value, revision)
            : button('Retry', () => showPage('popular', filter)));
      });
      return;
    }

    const type = next.startsWith('series') ? 'series' : 'movie';
    const section = next === 'new' || next === 'series-new' ? 'new' : 'popular';
    const [result, latestLibrary] = await Promise.all([
      api.browseCatalog({ section, filter: '', offset: 0, page: 1, type, source: activeSource, genre: activeGenre }),
      api.library(),
    ]);
    if (revision !== viewRevision) return;
    library = latestLibrary;
    const featured = next === 'popular' || next === 'series'
      ? result.items.filter(movie => movie.backdrop && (movie.description || movie.year)).slice(0, 6)
      : [];
    content.replaceChildren();
    if (featured.length) content.append(hero(featured, type));
    const recent = library.recent.filter(item => next === 'popular' || item.type === type);
    if ((next === 'popular' || next === 'series') && recent.length) {
      const continueSection = element('section');
      const rail = element('div', '', 'rail');
      appendCards(rail, recent, {
        onRemove: async (item, cardNode) => {
          cardNode.remove();
          if (!rail.childElementCount) continueSection.remove();
          try {
            library = await api.clearProgress(item.id);
          } catch {
            // Ignore remove errors
          }
        },
      });
      continueSection.append(heading('Continue watching'), rail);
      content.append(continueSection);
    }
    const switchSeries = type === 'series'
      ? segmented([
        ['Popular', section === 'popular', () => showPage('series')],
        ['New', section === 'new', () => showPage('series-new')],
      ])
      : null;
    const activeProviderObj = availableProviders.find(p => p.id === activeSource);
    const sourceSuffix = activeProviderObj ? ` · ${activeProviderObj.name}` : activeSource === 'cinemeta' ? ' · Cinemeta' : '';
    const title = (section === 'new' ? (type === 'series' ? 'New series' : 'New movies') : type === 'series' ? 'Popular series' : 'Popular movies')
      + sourceSuffix + (activeGenre ? ` · ${activeGenre}` : '');
    content.append(
      heading(title, switchSeries, 'h1'),
      providerBar(() => void showPage(next)),
      categoryBar(() => void showPage(next)),
      titleGrid(section, '', type, result, revision),
    );
  } catch {
    if (revision !== viewRevision) return;
    content.replaceChildren(empty('info', 'Could not load this page', 'Check your connection and try again.'),
      button('Try again', () => showPage(next, filter, force), 'control load-more', 'refresh'));
  } finally {
    if (revision === viewRevision) content.setAttribute('aria-busy', 'false');
  }
}

function isSaved(id) {
  return library.saved.some(item => item.id === id || item.aliasIds?.includes(id));
}

function savedButton() {
  const saved = isSaved(selected?.id);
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
  const nodes = [];
  if (movie.maxQuality) nodes.push(element('span', movie.maxQuality, 'chip accent'));
  for (const prov of (movie.providers || []).slice(0, 3)) {
    nodes.push(element('span', prov.name || prov.id, 'chip good'));
  }
  for (const genre of (movie.genres || []).slice(0, 5)) {
    nodes.push(element('span', genre, 'chip'));
  }
  $('details-genres').replaceChildren(...nodes);
}

async function loadEpisodes(movie, { silent = false } = {}) {
  const list = $('episode-list');
  clearEpisodeRefresh();
  if (!silent) list.replaceChildren(element('p', 'Loading episodes…', 'notice'));
  try {
    const result = await api.seriesDetails(movie.id);
    if (selected !== movie || !details.open) return;
    episodeDetails = result;
    metaRow($('details-meta'), result.title, false);
    genreChips(result.title);
    $('details-desc').textContent = result.title.description;
    scheduleEpisodeRefresh(movie, result.stale ? result.retryAt : result.nextRefreshAt);
    const seasons = [...new Set(result.episodes.map(episode => episode.season))];
    if (!seasons.length) {
      list.replaceChildren(element('p', 'Episode listings are unavailable.', 'notice'), button('Retry', () => loadEpisodes(movie)));
      return;
    }
    const select = $('season-select');
    const previousSeason = silent ? Number(select.value) : NaN;
    select.replaceChildren(...seasons.map(season => new Option(season ? `Season ${season}` : 'Specials', season)));
    const key = selectedEpisode?.key ?? movie.resumeEpisode?.key ?? result.suggestedKey;
    const season = Number.isInteger(previousSeason) && seasons.includes(previousSeason)
      ? previousSeason
      : result.episodes.find(episode => episode.key === key)?.season ?? seasons[0];
    select.value = String(season);
    select.hidden = false;
    renderSeason(season, key);
  } catch {
    if (selected === movie && details.open) {
      if (silent) scheduleEpisodeRefresh(movie, Date.now() + 60_000);
      else list.replaceChildren(element('p', 'Could not load episodes.', 'notice'), button('Retry', () => loadEpisodes(movie)));
    }
  }
}

function clearEpisodeRefresh() {
  clearTimeout(episodeRefreshTimer);
  episodeRefreshTimer = undefined;
}

// Keep an open episode list current at release boundaries. The timer
// is capped for long waits and rescheduled, and a failed silent refresh retries
// after the catalog's own refresh backoff.
function scheduleEpisodeRefresh(movie, at) {
  clearEpisodeRefresh();
  if (!Number.isFinite(at) || !details.open || selected !== movie) return;
  const delay = Math.max(at - Date.now() + 1000, 1000);
  episodeRefreshTimer = setTimeout(() => {
    if (!details.open || selected !== movie) return;
    if (Date.now() < at) {
      scheduleEpisodeRefresh(movie, at);
      return;
    }
    void loadEpisodes(movie, { silent: true });
  }, Math.min(delay, 2_147_000_000));
}

function formatDurationStamp(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  return hrs > 0
    ? `${hrs}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`
    : `${mins}:${String(rem).padStart(2, '0')}`;
}

function watchedButton() {
  const node = $('details-watched');
  if (!selected || selected.type === 'series') {
    node.hidden = true;
    return;
  }
  node.hidden = false;
  node.setAttribute('aria-pressed', String(selectedMovieWatched));
  node.querySelector('span').textContent = selectedMovieWatched ? 'Watched' : 'Mark watched';
}

async function loadMovieDetails(movie) {
  if (typeof api.movieDetails !== 'function') return;
  try {
    const result = await api.movieDetails(movie.id);
    if (selected !== movie || !details.open || !result?.title) return;
    selected = { ...movie, ...result.title };
    selectedMovieWatched = Boolean(result.watched);
    metaRow($('details-meta'), selected, false);
    genreChips(selected);
    $('details-desc').textContent = selected.description || '';
    const hasResume = Boolean(result.position && result.position.seconds >= 10 && !result.watched);
    $('details-play').querySelector('span').textContent = hasResume
      ? `Resume movie (${formatDurationStamp(result.position.seconds)})`
      : 'Play movie';
    const siteRef = (selected.providers || []).find(p => p.pageUrl);
    const siteBtn = $('details-watch-site');
    if (siteRef) {
      siteBtn.hidden = false;
      siteBtn.querySelector('span').textContent = `Play using ${siteRef.name || siteRef.id}`;
    }
    if (!movie.backdrop && selected.backdrop) artwork($('details-image'), backdropUrls(selected));
    if (!movie.poster && selected.poster) artwork($('details-poster'), posterUrls(selected));
    watchedButton();
  } catch {
    // Keep card-level metadata if enrichment fails offline.
  }
}

function showDetails(movie) {
  clearEpisodeRefresh();
  selected = movie;
  selectedEpisode = null;
  selectedMovieWatched = false;
  episodeDetails = null;
  $('episodes').hidden = movie.type !== 'series';
  $('season-select').hidden = true;
  $('details-title').textContent = movie.title;
  metaRow($('details-meta'), movie, false);
  genreChips(movie);
  $('details-desc').textContent = movie.description || '';
  $('details-play').disabled = movie.type === 'series';
  $('details-play').querySelector('span').textContent = movie.type === 'series' ? 'Select an episode' : movie.seconds ? 'Resume movie' : 'Play movie';
  const siteRef = movie.type === 'movie' && (movie.providers || []).find(p => p.pageUrl);
  const siteBtn = $('details-watch-site');
  if (siteRef) {
    siteBtn.hidden = false;
    siteBtn.querySelector('span').textContent = `Play using ${siteRef.name || siteRef.id}`;
  } else {
    siteBtn.hidden = true;
  }
  artwork($('details-image'), backdropUrls(movie));
  artwork($('details-poster'), posterUrls(movie));
  savedButton();
  watchedButton();
  details.scrollTop = 0;
  details.showModal();
  if (movie.type === 'series') void loadEpisodes(movie);
  else void loadMovieDetails(movie);
}

function scheduleTheatreHide() {
  clearTimeout(theatreTimer);
  theatreTimer = setTimeout(() => {
    if (!isPlayerFullscreen() || !player.open || video.hidden || video.paused) return;
    if (player.querySelector('.player-header:hover, .player-controls:hover')) {
      scheduleTheatreHide();
      return;
    }
    player.classList.add('theatre-idle');
  }, 2800);
}

function noteTheatreActivity() {
  if (!isPlayerFullscreen() || !player.open) return;
  player.classList.remove('theatre-idle');
  scheduleTheatreHide();
}

function isPlayerFullscreen() {
  return Boolean(document.fullscreenElement || mainFullscreen);
}

function syncFullscreenUi() {
  const active = isPlayerFullscreen();
  document.documentElement.classList.toggle('player-fullscreen', Boolean(active || siteState.fullscreen));
  const use = $('player-fullscreen').querySelector('use');
  if (use) use.setAttribute('href', active ? '#i-compress' : '#i-expand');
  if (active && player.open) {
    noteTheatreActivity();
  } else {
    clearTimeout(theatreTimer);
    theatreTimer = undefined;
    player.classList.remove('theatre-idle');
  }
}

async function togglePlayerFullscreen(force) {
  if (!player.open) return;
  const want = typeof force === 'boolean' ? force : !isPlayerFullscreen();
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  // Use the app window fullscreen so the player chrome (episode/season,
  // subtitles, sources) stays usable for both movies and series.
  const accepted = await api.setFullscreen(want).catch(() => false);
  if (!want) {
    fullscreenPending = false;
    mainFullscreen = false;
    syncFullscreenUi();
    return;
  }
  if (accepted === false) {
    // Sources are still resolving; enter theatre as soon as playback starts.
    fullscreenPending = true;
    return;
  }
  mainFullscreen = true;
  syncFullscreenUi();
}

function playerStatus(text, message = '', busy = true, actionNode = null) {
  $('player-status').textContent = text;
  const msg = $('player-message');
  msg.replaceChildren();
  if (message) msg.append(document.createTextNode(message));
  if (actionNode) msg.append(actionNode);
  msg.hidden = !message && !actionNode;
  msg.classList.toggle('idle', !busy);
}

function showOsd(text) {
  if (!playerOsd || !text) return;
  playerOsd.textContent = text;
  playerOsd.classList.add('visible');
  clearTimeout(osdTimer);
  osdTimer = setTimeout(() => playerOsd.classList.remove('visible'), 1200);
}

const SUBTITLE_LANGUAGE_ALIASES = {
  en: ['english', 'eng'], es: ['spanish', 'spa', 'español', 'espanol'], fr: ['french', 'fre', 'fra', 'français', 'francais'],
  de: ['german', 'ger', 'deu', 'deutsch'], it: ['italian', 'ita', 'italiano'], pt: ['portuguese', 'por', 'português', 'portugues'],
  nl: ['dutch', 'dut', 'nld', 'nederlands'], ru: ['russian', 'rus'], pl: ['polish', 'pol'], tr: ['turkish', 'tur'],
  ar: ['arabic', 'ara'], hi: ['hindi', 'hin'], ja: ['japanese', 'jpn'], ko: ['korean', 'kor'],
  zh: ['chinese', 'chi', 'zho', 'mandarin', 'cantonese'], uk: ['ukrainian', 'ukr'], he: ['hebrew', 'heb'],
  sv: ['swedish', 'swe'], no: ['norwegian', 'nor'], da: ['danish', 'dan'], fi: ['finnish', 'fin'],
  cs: ['czech', 'cze', 'ces'], el: ['greek', 'ell', 'gre'], hu: ['hungarian', 'hun'], ro: ['romanian', 'rum', 'ron'],
  id: ['indonesian', 'ind'], vi: ['vietnamese', 'vie'], th: ['thai', 'tha'], fa: ['persian', 'farsi', 'per', 'fas'],
  sk: ['slovak', 'slo', 'slk'], sl: ['slovenian', 'slv'], hr: ['croatian', 'hrv'], sr: ['serbian', 'srp'],
  bg: ['bulgarian', 'bul'], bs: ['bosnian', 'bos'], mk: ['macedonian', 'mac', 'mkd'], sq: ['albanian', 'alb', 'sqi'],
  af: ['afrikaans', 'afr'], is: ['icelandic', 'ice', 'isl'], ga: ['irish', 'gle'], cy: ['welsh', 'wel', 'cym'],
  lt: ['lithuanian', 'lit'], lv: ['latvian', 'lav'], et: ['estonian', 'est'], be: ['belarusian', 'bel'],
  ka: ['georgian', 'geo', 'kat'], hy: ['armenian', 'arm', 'hye'], az: ['azerbaijani', 'aze'], kk: ['kazakh', 'kaz'],
  ky: ['kyrgyz', 'kir'], uz: ['uzbek', 'uzb'], mn: ['mongolian', 'mon'], bn: ['bengali', 'ben'], ta: ['tamil', 'tam'],
  te: ['telugu', 'tel'], ml: ['malayalam', 'mal'], kn: ['kannada', 'kan'], mr: ['marathi', 'mar'], gu: ['gujarati', 'guj'],
  pa: ['punjabi', 'pan'], ur: ['urdu', 'urd'], ne: ['nepali', 'nep'], si: ['sinhala', 'sin'], ms: ['malay', 'may', 'msa'],
  tl: ['tagalog', 'tgl'], my: ['burmese', 'bur', 'mya'], km: ['khmer', 'khm'], lo: ['lao'], sw: ['swahili', 'swa'],
  so: ['somali', 'som'], zu: ['zulu', 'zul'], am: ['amharic', 'amh'], eo: ['esperanto', 'epo'], la: ['latin', 'lat'],
  ca: ['catalan', 'cat'], gl: ['galician', 'glg'], eu: ['basque', 'baq', 'eus'], ht: ['haitian', 'hat'],
  mt: ['maltese', 'mlt'], ps: ['pashto', 'pus'], ku: ['kurdish', 'kur'], fil: ['filipino', 'fil'],
};

// Metadata lives on the TextTrack, not the <track> element: Hls.js also creates
// text tracks without a matching element, and the select lists both kinds.
const subtitleTrackMeta = new WeakMap();

function getPreferredSubtitleLang() {
  try {
    const saved = localStorage.getItem('subtitle-lang');
    return saved === null || saved === 'und' ? 'en' : saved;
  } catch { return 'en'; }
}

function setPreferredSubtitleLang(lang) {
  try { localStorage.setItem('subtitle-lang', lang); } catch { /* storage unavailable */ }
}

function subtitleAliases(value) {
  const saved = String(value || '').trim().toLowerCase();
  if (!saved) return new Set();
  const code = subtitleLanguageCode(saved);
  return new Set([saved, code, ...(SUBTITLE_LANGUAGE_ALIASES[code] || [])]);
}

function subtitleLanguageCode(value, fallback = 'en') {
  const saved = String(value || '').trim().toLowerCase();
  const base = saved.split(/[-_]/, 1)[0];
  for (const [code, names] of Object.entries(SUBTITLE_LANGUAGE_ALIASES)) {
    if (code === base || names.includes(base)) return code;
  }
  // Preserve a valid-looking code instead of silently turning it into English.
  if (/^[a-z]{2,3}$/.test(base)) return base;
  return fallback;
}

function isSubtitleTrack(track) {
  return track.kind === 'subtitles' || track.kind === 'captions';
}

function subtitlePreferenceForTrack(track) {
  if (!track) return '';
  const language = String(track.language || '').toLowerCase();
  return language && language !== 'und' ? language : (track.label || '');
}

function preferredSubtitleIndex(tracks, preferred) {
  const aliases = subtitleAliases(preferred);
  if (!aliases.size) return -1;
  let fallback = -1;
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    if (!isSubtitleTrack(track)) continue;
    const language = subtitleLanguageCode(track.srclang || track.language, '');
    const label = String(track.label || '').toLowerCase();
    const matches = [...aliases].some(alias => language === alias ||
      (alias.length > 3 && label.includes(alias)));
    if (!matches) continue;
    if (fallback < 0) fallback = index;
    // A track shipped with the stream is already timed to that stream, so it
    // wins over an equivalent OpenSubtitles track.
    if (subtitleTrackMeta.get(track)?.source !== 'opensubtitles') return index;
  }
  return fallback;
}

// Manual subtitle timing: cue times are shifted from their originals so repeated
// nudges never compound, and cues Hls.js adds later are shifted as they arrive.
const subtitleTiming = new WeakMap();
const subtitleTimingBound = new WeakSet();
const SUBTITLE_DELAY_LIMIT = 120;

function formatDelay(seconds) {
  const value = Math.round((Number(seconds) || 0) * 10) / 10;
  return `${value > 0 ? '+' : ''}${value.toFixed(1)}s`;
}

function subtitleTimingFor(track) {
  let timing = subtitleTiming.get(track);
  if (!timing) {
    timing = { delay: 0, originals: new WeakMap() };
    subtitleTiming.set(track, timing);
  }
  return timing;
}

function applyCueDelay(cue, timing) {
  let original = timing.originals.get(cue);
  if (!original) {
    original = { start: cue.startTime, end: cue.endTime };
    timing.originals.set(cue, original);
  }
  const start = timing.delay ? Math.max(0, original.start + timing.delay) : original.start;
  const end = timing.delay ? Math.max(start, original.end + timing.delay) : original.end;
  if (cue.startTime !== start) cue.startTime = start;
  if (cue.endTime !== end) cue.endTime = end;
}

function applySubtitleDelay(track) {
  const timing = subtitleTiming.get(track);
  if (!timing || !track.cues) return;
  for (const cue of Array.from(track.cues)) applyCueDelay(cue, timing);
}

function bindSubtitleTiming(track) {
  if (!track || subtitleTimingBound.has(track)) return;
  subtitleTimingBound.add(track);
  // Hls.js inserts cues through addCue(), which does not emit an addcue event.
  const addCue = track.addCue;
  track.addCue = function (cue) {
    addCue.call(this, cue);
    const timing = subtitleTiming.get(this);
    if (timing?.delay) applyCueDelay(cue, timing);
  };
}

function showingSubtitleTrack() {
  return [...video.textTracks].find(track => isSubtitleTrack(track) && track.mode === 'showing') || null;
}

function syncSubtitleTiming() {
  const track = showingSubtitleTrack();
  subtitleDelayLabel.hidden = !track;
  if (!track) return;
  bindSubtitleTiming(track);
  applySubtitleDelay(track);
  subtitleDelayValue.textContent = formatDelay(subtitleTimingFor(track).delay);
  scheduleAudioSubtitleSync(track);
}

function adjustSubtitleDelay(delta) {
  const track = showingSubtitleTrack();
  if (!track) return;
  cancelAudioSubtitleSync();
  audioSyncAttempted.add(track);
  const timing = subtitleTimingFor(track);
  timing.delay = Math.max(-SUBTITLE_DELAY_LIMIT, Math.min(SUBTITLE_DELAY_LIMIT,
    Math.round((timing.delay + delta) * 10) / 10));
  applySubtitleDelay(track);
  subtitleDelayValue.textContent = formatDelay(timing.delay);
  showOsd(`Subtitle timing ${formatDelay(timing.delay)}`);
}

function resetSubtitleDelay() {
  const track = showingSubtitleTrack();
  if (!track) return;
  cancelAudioSubtitleSync();
  subtitleTimingFor(track).delay = 0;
  applySubtitleDelay(track);
  subtitleDelayValue.textContent = formatDelay(0);
  showOsd('Subtitle timing reset');
}

const SUBTITLE_SIZES = new Set(['small', 'medium', 'large', 'xlarge']);
function applySubtitleSize(value) {
  screen.dataset.subtitleSize = SUBTITLE_SIZES.has(value) ? value : 'medium';
}
try { subtitleSizeSelect.value = localStorage.getItem('subtitle-size') || 'medium'; } catch { /* storage unavailable */ }
applySubtitleSize(subtitleSizeSelect.value);

function applySubtitleSelection(index) {
  subtitleSelectionGeneration += 1;
  cancelAudioSubtitleSync();
  if (hls) hls.subtitleDisplay = index >= 0;
  const tracks = [...video.textTracks];
  tracks.forEach((track, i) => {
    if (!isSubtitleTrack(track)) return;
    track.mode = i === index ? 'showing' : 'disabled';
  });
  subtitleSelect.value = String(index >= 0 && index < tracks.length ? index : -1);
  syncSubtitleTiming();
}

function syncSubtitleOptions() {
  const tracks = [...video.textTracks];
  const showing = tracks.find(track => isSubtitleTrack(track) && track.mode === 'showing');
  subtitleLabel.hidden = !tracks.some(isSubtitleTrack);
  subtitleSizeLabel.hidden = subtitleLabel.hidden;
  subtitleSelect.replaceChildren(new Option('Off', '-1'));
  tracks.forEach((track, index) => {
    if (!isSubtitleTrack(track)) return;
    const option = new Option(track.label || track.language || `Subtitles ${index + 1}`, String(index));
    const meta = subtitleTrackMeta.get(track);
    if (meta?.release) option.title = meta.release;
    if (meta?.sync) option.title = `${meta.release ? `${meta.release} · ` : ''}${meta.sync}`;
    subtitleSelect.add(option);
  });
  subtitleSelect.value = String(showing ? tracks.indexOf(showing) : -1);
  syncSubtitleTiming();
}

function subtitleIdentity(subtitle) {
  return subtitle.upstreamId || subtitle.url;
}

function appendSubtitleTracks(subtitles, { autoSelect = true } = {}) {
  if (!Array.isArray(subtitles) || !subtitles.length) return false;
  const existing = new Set([...video.textTracks]
    .map(track => subtitleTrackMeta.get(track)?.identity)
    .filter(Boolean));
  let added = false;
  for (const subtitle of subtitles) {
    if (!subtitle?.url) continue;
    const identity = subtitleIdentity(subtitle);
    if (existing.has(identity)) continue;
    existing.add(identity);
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.src = subtitle.url;
    track.label = subtitle.label || subtitle.language || 'Subtitles';
    track.srclang = subtitle.language || 'und';
    video.append(track);
    const textTrack = track.track;
    if (textTrack) {
      const offset = Number(subtitle.offset) || 0;
      const scale = Number(subtitle.scale) || 1;
      const corrections = [];
      if (Math.abs(offset) >= 0.05) corrections.push(`offset ${offset > 0 ? '+' : ''}${offset.toFixed(2)}s`);
      if (Math.abs(scale - 1) > 0.0005) corrections.push(`${scale.toFixed(4)}× time`);
      subtitleTrackMeta.set(textTrack, {
        identity,
        source: subtitle.source,
        release: subtitle.release ? String(subtitle.release).slice(0, 200) : '',
        sync: corrections.length ? `Auto-synced (${corrections.join(', ')})` : '',
      });
      // The browser inserts cues for external tracks internally, bypassing the
      // addCue wrapper, so reapply a delay the viewer set before the load ended.
      track.addEventListener('load', () => {
        bindSubtitleTiming(textTrack);
        applySubtitleDelay(textTrack);
      });
    }
    added = true;
  }
  if (!added) return false;
  if (autoSelect) autoSelectPreferredSubtitle();
  syncSubtitleOptions();
  return true;
}

function autoSelectPreferredSubtitle() {
  if (subtitleUserChoice) return;
  const tracks = [...video.textTracks];
  const showing = tracks.findIndex(track => isSubtitleTrack(track) && track.mode === 'showing');
  const preferred = getPreferredSubtitleLang();
  if (!preferred) {
    if (showing >= 0) applySubtitleSelection(-1);
    return;
  }
  const index = preferredSubtitleIndex(tracks, preferred);
  if (index >= 0) {
    if (index !== showing) applySubtitleSelection(index);
  } else if (showing >= 0 && preferredSubtitleIndex([tracks[showing]], preferred) < 0) {
    // Do not leave an Hls.js default track showing in the wrong language.
    applySubtitleSelection(-1);
  }
}

function candidateSubtitleTracks(state, selectedIndex) {
  const candidates = Array.isArray(state?.candidates) ? state.candidates : [];
  const ordered = [];
  if (candidates[selectedIndex]) ordered.push(selectedIndex);
  for (let index = 0; index < candidates.length; index += 1) {
    if (index !== selectedIndex && candidates[index]) ordered.push(index);
  }
  const seen = new Set();
  const subtitles = [];
  for (const index of ordered) {
    const candidate = candidates[index];
    for (const subtitle of Array.isArray(candidate.subtitles) ? candidate.subtitles : []) {
      if (typeof subtitle?.url !== 'string' || !subtitle.url) continue;
      const identity = subtitleIdentity(subtitle);
      if (seen.has(identity)) continue;
      seen.add(identity);
      subtitles.push({ ...subtitle, source: index });
    }
  }
  return subtitles;
}

function setupSubtitles(subtitles = []) {
  subtitleUserChoice = false;
  appendSubtitleTracks(subtitles, { autoSelect: true });
  syncSubtitleOptions();
}

function vttTime(seconds) {
  const total = Math.max(0, Math.round((Number(seconds) || 0) * 1000));
  const ms = total % 1000;
  const s = Math.floor(total / 1000) % 60;
  const m = Math.floor(total / 60000) % 60;
  const h = Math.floor(total / 3600000);
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`;
}

// Hls.js keeps timed-text renditions as TextTracks. Loading one (hidden keeps
// it off screen) gives the synchronizer a correctly timed reference even when
// the provider did not list its subtitle tracks in the stream metadata.
function hlsSubtitleReference(current, selectedIndex, timeoutMs = 1500) {
  const eligible = track => {
    const meta = subtitleTrackMeta.get(track);
    return isSubtitleTrack(track) && (!meta || meta.source === selectedIndex);
  };
  const tracks = [...video.textTracks].filter(eligible);
  const elements = new Set([...video.querySelectorAll('track')]
    .map(element => element.track)
    .filter(Boolean));
  const track = tracks.find(item => item.cues?.length) ||
    tracks.find(item => !elements.has(item)) ||
    tracks[0];
  if (!track) {
    // Hls.js can create subtitle tracks just after playback starts. Give it a
    // short grace period before deciding there is no reference at all.
    const grace = Math.min(600, timeoutMs);
    return new Promise(resolve => {
      const deadline = Date.now() + grace;
      const poll = setInterval(() => {
        if (!current()) {
          clearInterval(poll);
          resolve('');
          return;
        }
        if ([...video.textTracks].some(eligible)) {
          clearInterval(poll);
          resolve(hlsSubtitleReference(current, selectedIndex, Math.max(200, timeoutMs - grace)));
        } else if (Date.now() >= deadline) {
          clearInterval(poll);
          resolve('');
        }
      }, 100);
    });
  }
  const serialize = () => {
    const originals = subtitleTiming.get(track)?.originals;
    const cues = [...(track.cues || [])]
      .filter(cue => Number.isFinite(cue.startTime) && Number.isFinite(cue.endTime))
      .slice(0, 4000);
    if (!cues.length) return '';
    return `WEBVTT\n\n${cues.map(cue => {
      const original = originals?.get(cue);
      return `${vttTime(original?.start ?? cue.startTime)} --> ${vttTime(original?.end ?? cue.endTime)}\n${String(cue.text || '').slice(0, 4000)}`;
    }).join('\n\n')}`;
  };
  if (track.cues?.length) return Promise.resolve(serialize());
  return new Promise(resolve => {
    const previousMode = track.mode;
    const generation = subtitleSelectionGeneration;
    let changedMode = false;
    let finished = false;
    let poll;
    let timer;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearInterval(poll);
      clearTimeout(timer);
      const valid = current();
      const text = valid ? serialize() : '';
      if (valid && changedMode && subtitleSelectionGeneration === generation && track.mode === 'hidden') {
        track.mode = previousMode;
      }
      resolve(text);
    };
    const check = () => { if (track.cues?.length) finish(); };
    if (previousMode === 'disabled') {
      track.mode = 'hidden';
      changedMode = track.mode === 'hidden';
    }
    poll = setInterval(check, 250);
    timer = setTimeout(finish, timeoutMs);
    setTimeout(check, 100);
  });
}

const AUDIO_SYNC_SAMPLE_MS = 15000;

function cancelAudioSubtitleSync() {
  if (audioSyncTimer) {
    clearTimeout(audioSyncTimer);
    audioSyncTimer = undefined;
  }
  if (audioSyncTask) {
    audioSyncTask.cancelled = true;
    audioSyncTask = undefined;
  }
  setAutoSyncBusy(false);
}

function waitMs(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function subtitleCuesForSync(track) {
  const originals = subtitleTiming.get(track)?.originals;
  const cues = [];
  for (const cue of Array.from(track?.cues || [])) {
    const original = originals?.get(cue);
    const start = Number(original?.start ?? cue.startTime);
    const end = Number(original?.end ?? cue.endTime);
    if (Number.isFinite(start) && Number.isFinite(end) && end > start) cues.push({ start, end });
  }
  return cues;
}

function measureSpeechEnergy(audio) {
  const data = new Uint8Array(audio.analyser.frequencyBinCount);
  audio.analyser.getByteFrequencyData(data);
  const sampleRate = audio.context.sampleRate || 48000;
  const binWidth = sampleRate / audio.analyser.fftSize;
  const start = Math.max(1, Math.floor(250 / binWidth));
  const end = Math.min(data.length, Math.ceil(3800 / binWidth));
  if (end <= start) return 0;
  let sum = 0;
  for (let index = start; index < end; index += 1) {
    const value = data[index] / 255;
    sum += value * value;
  }
  return Math.sqrt(sum / (end - start));
}

function createSubtitleAnalyser() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  try {
    if (typeof video.captureStream === 'function') {
      let stream = null;
      try { stream = video.captureStream(); } catch { stream = null; }
      const tracks = stream?.getAudioTracks?.() || [];
      if (stream && tracks.length) {
        const context = new AudioCtor();
        const source = context.createMediaStreamSource(stream);
        const analyser = context.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.15;
        source.connect(analyser);
        return {
          context,
          source,
          analyser,
          close() {
            try { source.disconnect(); } catch { /* ignore */ }
            try { stream.getTracks().forEach(track => track.stop()); } catch { /* ignore */ }
            try { void context.close().catch(() => {}); } catch { /* ignore */ }
          },
        };
      }
      try { stream?.getTracks?.().forEach(track => track.stop()); } catch { /* ignore */ }
    }
    if (!subtitleAudioPersistent) {
      const context = new AudioCtor();
      const source = context.createMediaElementSource(video);
      source.connect(context.destination);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.15;
      source.connect(analyser);
      subtitleAudioPersistent = { context, source, analyser };
    }
    return { ...subtitleAudioPersistent, close() { /* keep the media element audio graph */ } };
  } catch {
    return null;
  }
}

function announceSubtitleSync(message, { manual = false } = {}) {
  showOsd(message);
  if (!manual || !subtitleSyncStatus) return;
  subtitleSyncStatus.textContent = '';
  requestAnimationFrame(() => {
    if (subtitleSyncStatus) subtitleSyncStatus.textContent = message;
  });
}

function setAutoSyncBusy(busy) {
  if (!subtitleAutoSync) return;
  subtitleAutoSync.disabled = busy;
  subtitleAutoSync.textContent = busy ? 'Syncing…' : 'Auto-sync';
  if (busy) subtitleAutoSync.setAttribute('aria-busy', 'true');
  else subtitleAutoSync.removeAttribute('aria-busy');
}

async function runAudioSubtitleSync({ manual = false } = {}) {
  const state = playback;
  const track = showingSubtitleTrack();
  if (!state || !track || video.hidden || !player.open) {
    if (manual) announceSubtitleSync('Select subtitles first', { manual });
    return;
  }
  if (manual) audioSyncAttempted.add(track);
  if (audioSyncTimer) {
    clearTimeout(audioSyncTimer);
    audioSyncTimer = undefined;
  }
  if (audioSyncTask) {
    audioSyncTask.cancelled = true;
    audioSyncTask = undefined;
  }
  const task = { cancelled: false };
  audioSyncTask = task;
  if (manual) {
    setAutoSyncBusy(true);
    announceSubtitleSync('Syncing subtitles to audio…', { manual });
  }
  let audio = null;
  try {
    const readyDeadline = performance.now() + (manual ? 3000 : 10000);
    while (!task.cancelled && (video.paused || video.readyState < 2) && performance.now() < readyDeadline) {
      await waitMs(120);
    }
    if (task.cancelled || video.paused || video.readyState < 2) {
      if (manual) announceSubtitleSync('Start playback to sync', { manual });
      return;
    }
    audio = createSubtitleAnalyser();
    if (!audio) {
      if (manual) announceSubtitleSync("Couldn't analyze audio", { manual });
      return;
    }
    if (audio.context.state === 'suspended') await audio.context.resume().catch(() => {});
    const samples = [];
    const startedAt = performance.now();
    const sampleIntervalMs = 100;
    let lastSampleAt = -Infinity;
    while (!task.cancelled && playback === state && player.open && !video.hidden && showingSubtitleTrack() === track) {
      const elapsed = performance.now() - startedAt;
      if (elapsed >= AUDIO_SYNC_SAMPLE_MS) break;
      if (!video.paused && video.readyState >= 2) {
        if (lastSampleAt < 0 || elapsed - lastSampleAt >= sampleIntervalMs) {
          lastSampleAt = elapsed;
          samples.push({ time: video.currentTime, energy: measureSpeechEnergy(audio) });
        }
      }
      await waitMs(80);
    }
    if (task.cancelled || playback !== state || !player.open || video.hidden || showingSubtitleTrack() !== track) return;
    const cues = subtitleCuesForSync(track);
    if (!cues.length) {
      if (manual) announceSubtitleSync('Subtitles not loaded yet', { manual });
      return;
    }
    const estimate = estimateSubtitleDelay(samples, cues);
    if (!estimate) {
      if (manual) announceSubtitleSync("Couldn't sync subtitles", { manual });
      else audioSyncAttempted.add(track);
      return;
    }
    if (task.cancelled || playback !== state || showingSubtitleTrack() !== track) return;
    audioSyncAttempted.add(track);
    const delay = Math.max(-SUBTITLE_DELAY_LIMIT, Math.min(SUBTITLE_DELAY_LIMIT,
      Math.round(estimate.delayMs / 100) / 10));
    const timing = subtitleTimingFor(track);
    timing.delay = delay;
    bindSubtitleTiming(track);
    applySubtitleDelay(track);
    subtitleDelayValue.textContent = formatDelay(delay);
    announceSubtitleSync(delay === 0 ? 'Subtitles already in sync' : `Subtitles synced ${formatDelay(delay)}`, { manual });
  } finally {
    audio?.close();
    if (audioSyncTask === task) {
      audioSyncTask = undefined;
      if (manual) setAutoSyncBusy(false);
    }
  }
}

function scheduleAudioSubtitleSync(track) {
  if (audioSyncTimer) {
    clearTimeout(audioSyncTimer);
    audioSyncTimer = undefined;
  }
  if (!track || video.hidden || !player.open) return;
  if (subtitleTrackMeta.get(track)?.sync) return;
  if (subtitleTimingFor(track).delay !== 0) return;
  if (audioSyncAttempted.has(track)) return;
  audioSyncTimer = setTimeout(() => {
    audioSyncTimer = undefined;
    const current = showingSubtitleTrack();
    if (current !== track || !playback || playback.exhausted || video.hidden || video.paused) return;
    if (subtitleTimingFor(track).delay !== 0 || subtitleTrackMeta.get(track)?.sync) return;
    if (audioSyncAttempted.has(track)) return;
    void runAudioSubtitleSync({ manual: false }).catch(() => {});
  }, 6000);
}

// OpenSubtitles is searched after the stream starts so playback never waits on
// it. The response is merged into the existing subtitle menu.
let subtitleLookupSequence = 0;
function loadOpenSubtitles(state, attempt, fps = 0, reference = '') {
  if (playback !== state || state.attempt !== attempt || state.exhausted || state.subtitleLookup || typeof api.subtitles !== 'function') return;
  const preferred = getPreferredSubtitleLang();
  const language = preferred ? subtitleLanguageCode(preferred) : 'en';
  const token = ++subtitleLookupSequence;
  state.subtitleLookup = { attempt, token, language };
  const seconds = Number(video.duration);
  void api.subtitles(state.key, {
    duration: Number.isFinite(seconds) && seconds > 0 ? seconds : 0,
    fps: Number.isFinite(Number(fps)) ? Number(fps) : 0,
    language,
    reference: typeof reference === 'string' ? reference : '',
  }).then(result => {
    if (playback !== state || state.attempt !== attempt || state.exhausted) return;
    if (state.subtitleLookup?.token !== token) return;
    if (result?.failed) {
      if (getPreferredSubtitleLang() && ![...video.textTracks].some(track => isSubtitleTrack(track) && track.mode === 'showing')) {
        showOsd('Subtitles unavailable');
      }
      return;
    }
    if (!result?.tracks?.length) return;
    if (!appendSubtitleTracks(result.tracks, { autoSelect: true })) return;
    const tracks = [...video.textTracks];
    const index = tracks.findIndex(track => subtitleTrackMeta.get(track)?.source === 'opensubtitles');
    if (index >= 0 && tracks[index].mode === 'showing') {
      const meta = subtitleTrackMeta.get(tracks[index]);
      showOsd(`Subtitles: ${tracks[index].label || 'English'}${meta?.sync ? ' · auto-synced' : ''}`);
    }
  }).catch(() => {});
}

function loadPreferredAudioLang() {
  try {
    const saved = localStorage.getItem('audio-lang');
    return normalizeAudioPreference(saved);
  } catch { return 'en'; }
}

async function setPreferredAudioLang(lang) {
  audioPreferenceDirty = true;
  const normalized = normalizeAudioPreference(lang);
  preferredAudioLang = normalized;
  try { localStorage.setItem('audio-lang', normalized); } catch { /* storage unavailable */ }
  const select = $('preferred-audio-select');
  if (select && select.value !== normalized) {
    if (normalized && ![...select.options].some(opt => opt.value === normalized)) {
      select.add(new Option(formatAudioLanguage(normalized), normalized));
    }
    select.value = normalized;
  }
  if (typeof api.setAudioPreference === 'function') {
    try {
      const stored = await api.setAudioPreference(normalized);
      if (typeof stored === 'string') preferredAudioLang = normalizeAudioPreference(stored);
    } catch { /* keep local preference if IPC write fails */ }
  }
  return preferredAudioLang;
}

function autoSelectPreferredAudio(engine) {
  if (audioUserChoice || !preferredAudioLang) return;
  if (engine && Array.isArray(engine.audioTracks) && engine.audioTracks.length >= 2) {
    const match = preferredAudioTrackIndex(engine.audioTracks, preferredAudioLang);
    if (match >= 0 && match !== engine.audioTrack) engine.audioTrack = match;
    return;
  }
  const nativeTracks = video.audioTracks;
  if (!engine && nativeTracks && nativeTracks.length >= 2) {
    const list = Array.from(nativeTracks);
    const match = preferredAudioTrackIndex(list, preferredAudioLang);
    if (match >= 0 && !list[match].enabled) {
      list.forEach((track, i) => { track.enabled = i === match; });
    }
  }
}

function sourceAudioShortLabel(source, lang) {
  const langs = normalizeSourceAudioLanguages(source.audioLanguages, source.audioLabel || '');
  const label = (langs.length === 1 && source.audioLabel) || formatAudioLanguage(lang) || 'Audio';
  const rawName = String(source?.source || '').trim();
  if (!rawName) return label;
  const baseName = rawName.replace(/\s*\([^)]*\)\s*$/, '').trim() || rawName;
  if (rawName.toLowerCase().includes(label.toLowerCase())) return `${label} · ${baseName}`;
  return `${label} · ${rawName}`;
}

function syncAudioOptions() {
  const state = playback;
  if (!state || state.exhausted || video.hidden) {
    audioSelect.replaceChildren();
    audioSelect.disabled = true;
    audioLabel.hidden = true;
    return;
  }
  const currentSource = state.candidates[state.index];
  const options = [];
  const embeddedLangs = new Set();
  let selectedValue = '';

  if (hls && Array.isArray(hls.audioTracks) && hls.audioTracks.length > 0) {
    const activeTrack = Math.max(0, hls.audioTrack);
    hls.audioTracks.forEach((track, idx) => {
      const value = `hls:${idx}`;
      options.push(new Option(formatAudioTrackLabel(track, idx), value));
      const lang = trackAudioLanguage(track);
      if (lang) embeddedLangs.add(lang);
      if (idx === activeTrack) selectedValue = value;
    });
  } else if (video.audioTracks && video.audioTracks.length > 0) {
    const list = Array.from(video.audioTracks);
    let activeTrack = list.findIndex(track => track.enabled);
    if (activeTrack < 0) activeTrack = 0;
    list.forEach((track, idx) => {
      const value = `native:${idx}`;
      options.push(new Option(formatAudioTrackLabel(track, idx), value));
      const lang = trackAudioLanguage(track);
      if (lang) embeddedLangs.add(lang);
      if (idx === activeTrack) selectedValue = value;
    });
  }

  const hasContainerTracks = options.length > 0;
  const currentLangs = normalizeSourceAudioLanguages(currentSource?.audioLanguages, currentSource?.audioLabel || '');
  if (!options.length && currentLangs.length) {
    const label = currentSource?.audioLabel || currentLangs.map(formatAudioLanguage).join(' / ');
    options.push(new Option(label, 'current'));
    selectedValue = 'current';
    if (currentSource?.audioLabel) {
      for (const lang of currentLangs) embeddedLangs.add(lang);
    }
  }

  // Expose other unblocked, non-failed sources that offer a distinct audio language
  // (e.g., English Dub vs Japanese Sub on anime embeds/servers) — and when the
  // active stream has no real container audio tracks, still expose explicit dubbed
  // or labeled alternatives so the viewer can switch away from a mislabeled track.
  const altByLang = new Map();
  state.candidates.forEach((candidate, idx) => {
    if (idx === state.index || state.failed.has(idx) || isBlockedSource(candidate)) return;
    const langs = normalizeSourceAudioLanguages(candidate.audioLanguages, candidate.audioLabel || '');
    for (const lang of langs) {
      if (embeddedLangs.has(lang)) continue;
      if (!hasContainerTracks && currentLangs.includes(lang) && !candidate.audioLabel) continue;
      const existing = altByLang.get(lang);
      if (existing === undefined || isBetterSource(candidate, state.candidates[existing])) {
        altByLang.set(lang, idx);
      }
    }
  });

  if (altByLang.size > 0) {
    if (!options.length) {
      options.push(new Option('Default', 'current'));
      selectedValue = 'current';
    }
    const sortedAlts = [...altByLang.entries()].sort((a, b) => {
      const aPref = a[0] === preferredAudioLang ? 0 : 1;
      const bPref = b[0] === preferredAudioLang ? 0 : 1;
      return aPref - bPref || formatAudioLanguage(a[0]).localeCompare(formatAudioLanguage(b[0]));
    });
    for (const [lang, idx] of sortedAlts) {
      options.push(new Option(sourceAudioShortLabel(state.candidates[idx], lang), `source:${idx}:${lang}`));
    }
  }

  audioSelect.replaceChildren(...options);
  if (selectedValue) audioSelect.value = selectedValue;
  audioSelect.disabled = options.length < 2;
  audioLabel.hidden = options.length === 0;
}

// Blocked sources stay listed but are skipped by automatic selection. The list
// is per domain so a bad host does not have to be re-blocked for every title.
function loadBlockedSourceDomains() {
  try {
    const saved = JSON.parse(localStorage.getItem('blocked-sources') || '[]');
    return new Set(Array.isArray(saved) ? saved.map(value => String(value).toLowerCase()).filter(Boolean) : []);
  } catch { return new Set(); }
}

function saveBlockedSourceDomains() {
  try { localStorage.setItem('blocked-sources', JSON.stringify([...blockedSourceDomains])); } catch { /* storage unavailable */ }
}

function sourceDomain(source) {
  const known = String(source?.domain || '').trim().toLowerCase();
  if (known) return known;
  try { return new URL(String(source?.url || '')).hostname.toLowerCase(); } catch { return ''; }
}

function isBlockedSource(source) {
  const domain = sourceDomain(source);
  return Boolean(domain) && blockedSourceDomains.has(domain);
}

function sourceOptionText(source) {
  return `${isBlockedSource(source) ? '⛔ ' : ''}${formatSourceOption(source)}`;
}

function syncSourceBlockButton() {
  const source = playback?.candidates[Number(sources.value)];
  sourceBlock.disabled = !source;
  const blocked = Boolean(source) && isBlockedSource(source);
  sourceBlock.textContent = blocked ? 'Unblock source' : 'Block source';
  sourceBlock.classList.toggle('active', blocked);
  sourceBlock.title = blocked ? 'Allow this source again' : 'Hide this source from automatic selection';
}

function syncSourceOptions(selectedIndex) {
  const state = playback;
  if (!state) return;
  sources.replaceChildren(...state.candidates.map((source, index) => new Option(sourceOptionText(source), String(index))));
  sources.disabled = !state.candidates.length;
  if (Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < state.candidates.length) {
    sources.value = String(selectedIndex);
  }
  syncSourceBlockButton();
}

function formatSourceOption(source) {
  const quality = source.height ? formatQuality(source.height) : (source.qualityLabel || source.domain || 'Adaptive');
  const bitrate = Number(source.bitrate) || 0;
  const langs = normalizeSourceAudioLanguages(source.audioLanguages, source.audioLabel || '');
  const primaryLabel = source.audioLabel || (langs[0] ? formatAudioLanguage(langs[0]) : '');
  const alreadyNamed = primaryLabel && String(source.source || '').toLowerCase().includes(primaryLabel.toLowerCase());
  const audioTag = langs.length && (langs.length > 1 || !alreadyNamed) ? ` · ${langs.map(code => code.toUpperCase()).join('/')}` : '';
  return `${source.source} · ${quality}${bitrate >= 1_000_000 ? ` · ${(bitrate / 1_000_000).toFixed(1)} Mbps` : ''}${audioTag}`;
}

// Mirrors the resolver's ordering — preferred audio & direct before embed
// before provider page, then measured resolution, then tier — so a source that
// arrives mid-connect can be compared with the one the player is already trying.
const SOURCE_TIER_RANK = { 'custom-4k': 0, 'custom-dedicated': 1, custom: 2 };
function sourceRank(source) {
  return [
    audioSourceTier(source, preferredAudioLang),
    -(Number(source?.height) || 0),
    -(Number(source?.bitrate) || 0),
    SOURCE_TIER_RANK[source?.tier] ?? 3,
  ];
}

function isBetterSource(candidate, current) {
  const a = sourceRank(candidate);
  const b = sourceRank(current);
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index];
  }
  return false;
}

function resetVideo() {
  clearTimeout(deadline);
  clearTimeout(osdTimer);
  playerOsd?.classList.remove('visible');
  cancelAudioSubtitleSync();
  hls?.destroy();
  hls = null;
  video.pause();
  video.hidden = true;
  video.removeAttribute('src');
  video.playbackRate = 1;
  video.querySelectorAll('track').forEach(track => track.remove());
  video.load();
  qualities.replaceChildren(new Option('Auto', '-1'));
  qualities.disabled = true;
  subtitleSelect.replaceChildren(new Option('Off', '-1'));
  subtitleLabel.hidden = true;
  subtitleDelayLabel.hidden = true;
  subtitleDelayValue.textContent = '0.0s';
  subtitleSizeLabel.hidden = true;
  qualityPinned = false;
  sourceBlock.disabled = true;
  audioSelect.replaceChildren();
  audioSelect.disabled = true;
  audioLabel.hidden = true;
  audioUserChoice = false;
  speedSelect.value = '1';
  speedLabel.hidden = true;
}

// Best untried, unblocked candidate by measured height, then bitrate. Ties
// keep list order, which for embeds is the verified/latency registry order.
function bestRemainingIndex(state, fromIndex = 0) {
  let best = -1;
  state.candidates.forEach((source, position) => {
    if (position < fromIndex || state.failed.has(position) || isBlockedSource(source)) return;
    if (best < 0 || isBetterSource(source, state.candidates[best])) {
      best = position;
    }
  });
  return best;
}

function exhaustPlayback(state) {
  state.exhausted = true;
  resetVideo();
  syncSourceBlockButton();
  const blockedRemaining = state.candidates.some((source, position) =>
    !state.failed.has(position) && isBlockedSource(source));
  const actions = element('div', '', 'actions');
  actions.style.marginTop = '4px';
  actions.append(button('Retry sources', () => {
    if (playback !== state) return;
    void play(state.movie, state.episode);
  }, 'control', 'refresh'));
  const siteRef = (state.movie?.providers || []).find(p => p?.pageUrl);
  if (siteRef?.pageUrl) {
    actions.append(button(`Open on ${siteRef.name || siteRef.id}`, () => {
      void openInAppSite(siteRef.pageUrl, siteRef.name || state.movie.title);
    }, 'primary', 'globe'));
  }
  playerStatus('No playable stream', blockedRemaining
    ? 'Every remaining source is blocked. Unblock a source to try it again.'
    : 'All sources checked so far did not provide a stream the player could open.', false, actions);
}

function advance(state, index) {
  if (playback !== state || state.index !== index || state.failed.has(index)) return;
  state.failed.add(index);
  const next = bestRemainingIndex(state);
  if (next >= 0) {
    state.manualSelection = false;
    void selectSource(state, next, { fallback: true });
    return;
  }
  requestMoreSources(state);
}

function needsSource(state) {
  return state.exhausted || state.index < 0 || state.failed.has(state.index);
}

function requestMoreSources(state) {
  if (playback !== state || state.exhausted) return;
  if (typeof api.moreSources !== 'function' || state.noMoreSources) {
    exhaustPlayback(state);
    return;
  }
  const { attempt } = state;
  if (state.moreSourcesRequest && state.moreSourcesRequest.attempt === attempt) return;
  const request = { attempt };
  state.moreSourcesRequest = request;
  const sourceCount = state.candidates.length;
  const current = () => playback === state && state.attempt === attempt && !state.exhausted;
  const done = () => {
    if (state.moreSourcesRequest === request) state.moreSourcesRequest = null;
  };
  playerStatus('Checking more sources', 'Looking for additional providers…');
  void api.moreSources(state.key).then(count => {
    done();
    if (!count) {
      state.noMoreSources = true;
      if (current()) exhaustPlayback(state);
    } else if (current() && state.candidates.length > sourceCount && bestRemainingIndex(state) < 0) {
      // If onSources already received a blocked batch, keep paging now.
      // Otherwise onSources will handle the batch when it arrives.
      requestMoreSources(state);
    }
  }).catch(() => {
    done();
    if (current()) exhaustPlayback(state);
  });
}

async function selectSource(state, index, { upgrade = false, fallback = false } = {}) {
  const attempt = {};
  state.attempt = attempt;
  if (upgrade && state.started && !video.hidden && !video.seeking) {
    state.continuityPosition = video.currentTime;
    const speed = Number(speedSelect.value) || video.playbackRate || 1;
    attempt.upgradePlaybackRate = Number.isFinite(speed) && speed !== 1 ? speed : null;
  } else if (!upgrade && !fallback) {
    delete state.continuityPosition;
  }
  const current = () => playback === state && state.attempt === attempt && !state.exhausted;
  if (state.started && !video.hidden && !video.seeking && (upgrade || video.currentTime > 0)) {
    state.resume = { seconds: video.currentTime, duration: video.duration };
    void saveVideoPosition(state);
  }
  state.exhausted = false;
  state.index = index;
  state.failed.delete(index);
  state.started = false;
  state.subtitleLookup = null;
  state.subtitleReference = '';
  subtitleUserChoice = false;
  resetVideo();
  sources.value = String(index);
  syncSourceBlockButton();
  playerStatus(`Connecting to ${state.candidates[index].source}`, 'Looking for playable media…');
  try {
    const candidate = await api.select(state.key, index);
    if (!current()) return;
    if (!candidate) throw new Error('No playable media found.');
    state.candidates[index] = candidate;
    sources.options[index].text = sourceOptionText(candidate);
    playerStatus(`Connecting to ${candidate.source}`, 'Starting playback…');
    deadline = setTimeout(() => advance(state, index), 16_000);
    video.hidden = false;
    speedLabel.hidden = false;
    setupSubtitles(candidateSubtitleTracks(state, index));
    syncAudioOptions();
    if (candidate.type === 'hls') {
      if (!window.Hls.isSupported()) throw new Error('HLS is unsupported.');
      const engine = new window.Hls({
        startLevel: -1, capLevelToPlayerSize: false, maxBufferLength: 35, enableInterstitialPlayback: false,
        abrEwmaDefaultEstimate: 8_000_000, abrEwmaDefaultEstimateMax: 8_000_000,
      });
      hls = engine;
      engine.subtitleDisplay = Boolean(getPreferredSubtitleLang());
      let networkRecoveries = 0;
      let mediaRecoveries = 0;
      const syncAudioTracks = () => {
        if (!current() || engine !== hls) return;
        autoSelectPreferredAudio(engine);
        syncAudioOptions();
      };
      engine.on(window.Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (!current() || engine !== hls) return;
        data.levels.forEach((level, levelIndex) => qualities.add(new Option(
          level.height ? formatQuality(level.height) : `Level ${levelIndex + 1}`,
          levelIndex,
        )));
        qualities.disabled = data.levels.length < 2;
        // After an Auto fallback the viewer's pin is gone, so a reloaded manifest
        // must not silently put it back.
        if (!qualityPinned && !attempt.autoRetried && data.levels.length > 1) {
          // Default to the best rendition available; Auto is still one click away.
          // Manifest order is not a quality ranking (many CDNs list the highest
          // variant first), so pick by measured height, then bitrate, then rate.
          let best = 0;
          data.levels.forEach((level, levelIndex) => {
            const current = data.levels[best];
            const score = item => [Number(item?.height) || 0, Number(item?.bitrate) || 0, Number(item?.frameRate) || 0];
            const [h, b, f] = score(level);
            const [ch, cb, cf] = score(current);
            if (h > ch || (h === ch && (b > cb || (b === cb && f > cf)))) best = levelIndex;
          });
          qualities.value = String(best);
          engine.currentLevel = best;
        }
        syncAudioTracks();
        void video.play().catch(() => {});
      });
      engine.on(window.Hls.Events.AUDIO_TRACKS_UPDATED, syncAudioTracks);
      engine.on(window.Hls.Events.AUDIO_TRACK_SWITCHED, () => {
        if (!current() || engine !== hls) return;
        syncAudioOptions();
      });
      engine.on(window.Hls.Events.SUBTITLE_TRACKS_UPDATED, () => {
        // Hls.js applies its default and creates the text tracks after this event.
        queueMicrotask(() => {
          if (!current() || engine !== hls) return;
          if (!getPreferredSubtitleLang()) applySubtitleSelection(-1);
          else autoSelectPreferredSubtitle();
          syncSubtitleOptions();
          if (!state.subtitleLookup && !attempt.subtitleProbe) {
            attempt.subtitleProbe = true;
            const frameRate = hlsSubtitleFrameRate(engine);
            void hlsSubtitleReference(current, index).then(reference => {
              if (!current()) return;
              state.subtitleReference = reference;
              if (!reference) attempt.subtitleProbe = false;
              loadOpenSubtitles(state, attempt, frameRate, reference);
            }).catch(() => { attempt.subtitleProbe = false; });
          }
        });
      });
      engine.on(window.Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal || !current() || engine !== hls) return;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && networkRecoveries < 1 && state.started) {
          networkRecoveries += 1;
          engine.startLoad();
          return;
        }
        if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && mediaRecoveries < 1) {
          mediaRecoveries += 1;
          engine.recoverMediaError();
          return;
        }
        advance(state, index);
      });
      engine.attachMedia(video);
      engine.loadSource(candidate.url);
    } else {
      video.src = candidate.url;
      void video.play().catch(() => {});
    }
  } catch {
    if (current()) advance(state, index);
  }
}

function renderPlayerEpisodes(season, preferredKey) {
  const select = $('player-episode-select');
  const episodes = (playerSeries?.details?.episodes || []).filter(item => item.season === season);
  select.replaceChildren(...episodes.map(item => {
    const option = new Option(`${item.episode}. ${item.title}`, item.key);
    option.disabled = !item.playable;
    return option;
  }));
  if (preferredKey && episodes.some(item => item.key === preferredKey)) select.value = preferredKey;
  $('player-episode-label').hidden = !episodes.length;
}

async function syncPlayerEpisodes(movie, episode) {
  const seasonLabel = $('player-season-label');
  const episodeLabel = $('player-episode-label');
  if (!episode || movie.type !== 'series') {
    seasonLabel.hidden = true;
    episodeLabel.hidden = true;
    return;
  }
  if (playerSeries?.id !== movie.id || !playerSeries.details) {
    playerSeries = { id: movie.id, details: null };
    try {
      const details = await api.seriesDetails(movie.id);
      if (playerSeries?.id === movie.id) playerSeries.details = details;
    } catch {
      if (playerSeries?.id === movie.id) playerSeries = null;
      return;
    }
  }
  if (playback?.movie !== movie) return;
  const details = playerSeries?.details;
  if (!details) return;
  const seasons = [...new Set(details.episodes.map(item => item.season))];
  const seasonSelect = $('player-season-select');
  seasonSelect.replaceChildren(...seasons.map(season => new Option(season ? `Season ${season}` : 'Specials', season)));
  seasonSelect.value = String(episode.season);
  seasonLabel.hidden = false;
  renderPlayerEpisodes(episode.season, episode.key);
}

async function play(movie, episode = null, preferredProvider = null) {
  if (profileSwitching) return;
  if (details.open) details.close();
  if (siteDialog.open) siteDialog.close();
  const state = {
    movie, episode, key: episode?.key ?? movie.id,
    index: -1, candidates: [], pendingSources: [], failed: new Set(), started: false, resume: null, next: null,
    subtitleLookup: null, subtitleReference: '', manualSelection: false,
  };
  playback = state;
  lastProgress = 0;
  $('player-title').textContent = episode ? `${movie.title} · ${episodeNumber(episode)} · ${episode.title}` : movie.title;
  void syncPlayerEpisodes(movie, episode);
  $('next-episode').hidden = true;
  $('next-episode').disabled = false;
  $('autoplay-next-label').hidden = true;
  sources.replaceChildren(new Option('Finding sources…', ''));
  sources.disabled = true;
  resetVideo();
  playerStatus('Checking direct & FMHY sources', 'Looking up 4K/HD streams and available resolutions…');
  if (!player.open) player.showModal();
  try {
    const result = await api.find(state.key);
    if (playback !== state || !result) return;
    state.candidates = [...result.sources, ...state.pendingSources];
    state.pendingSources = null;
    state.resume = result.resume;
    state.next = result.next;
    if (state.next) {
      $('next-episode').hidden = false;
      $('next-episode').title = `${episodeNumber(state.next)} · ${state.next.title}`;
      $('autoplay-next-label').hidden = false;
    }
    if (!state.candidates.length) {
      playerStatus('No sources found', 'No integrated source found a stream for this title.', false);
      return;
    }
    syncSourceOptions();
    let preferred = preferredProvider ? state.candidates.findIndex(source =>
      source.providerId === preferredProvider.id || source.domain === preferredProvider.domain) : -1;
    if (preferred < 0 || isBlockedSource(state.candidates[preferred])) {
      // Best measured quality first (late sources may sit after the ranked
      // initial list); ties keep registry/list order.
      preferred = bestRemainingIndex(state);
    }
    if (preferred < 0) {
      requestMoreSources(state);
      return;
    }
    state.manualSelection = false;
    await selectSource(state, preferred);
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

export async function switchProfile(applyProfile) {
  profileSwitching = true;
  try {
    const savedPosition = finishPlayback();
    if (player.open) player.close();
    await savedPosition;
    if (!await applyProfile()) return false;
    if (details.open) details.close();
    if (siteDialog.open) siteDialog.close();
    selected = undefined;
    selectedEpisode = undefined;
    episodeDetails = undefined;
    library = { saved: [], recent: [] };
    watchlistFilter = 'all';
    query = '';
    search.value = '';
    clearTimeout(searchDelay);
    clearTimeout(suggestDelay);
    hideSuggestions();
    await showPage(page);
    return true;
  } finally {
    profileSwitching = false;
  }
}

function finishPlayback() {
  const state = playback;
  if (!state) return;
  playback = null;
  playerSeries = undefined;
  fullscreenPending = false;
  clearTimeout(theatreTimer);
  theatreTimer = undefined;
  player.classList.remove('theatre-idle');
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
  mainFullscreen = false;
  syncFullscreenUi();
  const savedPosition = saveVideoPosition(state);
  resetVideo();
  void api.close();
  if (!profileSwitching && (page === 'popular' || page === 'series') && !query && state?.started) void showPage(page);
  return savedPosition;
}

// Instant matches answered by this device's own index, before any network search.
function hideSuggestions() {
  suggestRevision += 1;
  const panel = $('suggestions');
  panel.hidden = true;
  panel.replaceChildren();
  suggestionNodes = [];
  suggestionIndex = -1;
}

function paintSuggestion() {
  suggestionNodes.forEach((node, index) => {
    if (index === suggestionIndex) node.setAttribute('aria-selected', 'true');
    else node.removeAttribute('aria-selected');
  });
}

function renderSuggestions(items) {
  const panel = $('suggestions');
  panel.replaceChildren();
  suggestionNodes = [];
  suggestionIndex = -1;
  if (!items.length) {
    panel.hidden = true;
    return;
  }
  panel.append(element('p', 'In your library', 'suggestion-head'));
  for (const item of items) {
    const row = element('button', '', 'suggestion');
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.title = item.title;
    const art = element('img', '', 'suggestion-art');
    art.alt = '';
    artwork(art, posterUrls(item));
    const copy = element('span', '', 'suggestion-copy');
    copy.append(element('strong', item.title), element('span', movieMeta(item)));
    row.append(art, copy);
    row.addEventListener('mousedown', event => event.preventDefault());
    row.addEventListener('click', () => {
      hideSuggestions();
      search.value = '';
      showDetails(item);
    });
    panel.append(row);
    suggestionNodes.push(row);
  }
  panel.hidden = false;
}

async function loadSuggestions() {
  const value = search.value.trim();
  const revision = ++suggestRevision;
  if (value.length < 2 || typeof api.searchLocal !== 'function') {
    hideSuggestions();
    return;
  }
  const items = await api.searchLocal({ query: value, limit: 8 }).catch(() => []);
  if (revision !== suggestRevision || search.value.trim() !== value) return;
  renderSuggestions(items);
}

function openSuggestion(index) {
  const node = suggestionNodes[index];
  if (node) node.click();
}

document.querySelector('.brand').addEventListener('click', event => {
  event.preventDefault();
  search.value = '';
  clearTimeout(searchDelay);
  hideSuggestions();
  void showPage('popular');
});
document.querySelectorAll('[data-page]').forEach(node => node.addEventListener('click', () => {
  clearTimeout(searchDelay);
  search.value = '';
  hideSuggestions();
  void showPage(node.dataset.page);
}));
function searchMovies() {
  const value = search.value.trim();
  if (value !== query || page !== 'popular') void showPage('popular', value);
}
$('search-form').addEventListener('submit', event => {
  event.preventDefault();
  clearTimeout(searchDelay);
  clearTimeout(suggestDelay);
  hideSuggestions();
  searchMovies();
});
search.addEventListener('input', () => {
  clearTimeout(searchDelay);
  searchDelay = setTimeout(searchMovies, 340);
  clearTimeout(suggestDelay);
  suggestDelay = setTimeout(() => void loadSuggestions(), 150);
});
search.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    if (suggestionNodes.length) {
      hideSuggestions();
      return;
    }
    if (search.value) {
      search.value = '';
      clearTimeout(searchDelay);
      searchMovies();
    }
    return;
  }
  if (!suggestionNodes.length) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    // The first press selects an end of the list; later presses wrap around.
    suggestionIndex = suggestionIndex < 0
      ? (step > 0 ? 0 : suggestionNodes.length - 1)
      : (suggestionIndex + step + suggestionNodes.length) % suggestionNodes.length;
    paintSuggestion();
    suggestionNodes[suggestionIndex].scrollIntoView({ block: 'nearest' });
    return;
  }
  if (event.key === 'Enter' && suggestionIndex >= 0) {
    event.preventDefault();
    clearTimeout(searchDelay);
    openSuggestion(suggestionIndex);
  }
});
search.addEventListener('blur', () => { setTimeout(hideSuggestions, 120); });
search.addEventListener('focus', () => { if (search.value.trim().length >= 2) void loadSuggestions(); });
document.addEventListener('pointerdown', event => {
  if ($('suggestions').contains(event.target) || $('search-form').contains(event.target)) return;
  hideSuggestions();
});
window.addEventListener('keydown', event => {
  const tag = event.target?.tagName;
  const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' && !player.open && !details.open && !siteDialog.open) {
    event.preventDefault();
    search.focus();
    search.select();
    return;
  }
  if (!player.open || typing || event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key.toLowerCase();
  noteTheatreActivity();
  if (key === 'f') {
    event.preventDefault();
    void togglePlayerFullscreen();
    return;
  }
  if (key === 'n' && playback?.next) {
    event.preventDefault();
    void playNext(playback);
    return;
  }
  if (video.hidden) return;
  if (event.code === 'Space' || key === 'k') {
    event.preventDefault();
    if (video.paused) {
      void video.play().catch(() => {});
      showOsd('Playing');
    } else {
      video.pause();
      showOsd('Paused');
    }
  } else if (event.key === 'ArrowLeft' || key === 'j') {
    event.preventDefault();
    video.currentTime = Math.max(0, (video.currentTime || 0) - 10);
    showOsd('-10s');
  } else if (event.key === 'ArrowRight' || key === 'l') {
    event.preventDefault();
    const maxTime = Number.isFinite(video.duration) ? video.duration : (video.currentTime || 0) + 10;
    video.currentTime = Math.min(maxTime, (video.currentTime || 0) + 10);
    showOsd('+10s');
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    video.muted = false;
    video.volume = Math.min(1, Math.round((video.volume + 0.1) * 10) / 10);
    showOsd(`Volume ${Math.round(video.volume * 100)}%`);
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    video.volume = Math.max(0, Math.round((video.volume - 0.1) * 10) / 10);
    showOsd(video.volume === 0 ? 'Muted' : `Volume ${Math.round(video.volume * 100)}%`);
  } else if (key === 'm') {
    event.preventDefault();
    video.muted = !video.muted;
    showOsd(video.muted ? 'Muted' : `Volume ${Math.round(video.volume * 100)}%`);
  } else if (key === 'c' && !subtitleLabel.hidden) {
    event.preventDefault();
    const indices = [...video.textTracks]
      .map((track, index) => isSubtitleTrack(track) ? index : -1)
      .filter(index => index >= 0);
    if (indices.length > 0) {
      const current = Number(subtitleSelect.value);
      const position = indices.indexOf(current);
      const nextIndex = position >= 0
        ? (position + 1 < indices.length ? indices[position + 1] : -1)
        : indices[0];
      subtitleUserChoice = true;
      if (nextIndex < 0) setPreferredSubtitleLang('');
      else setPreferredSubtitleLang(subtitlePreferenceForTrack(video.textTracks[nextIndex]));
      applySubtitleSelection(nextIndex);
      showOsd(nextIndex >= 0 ? `Subtitles: ${video.textTracks[nextIndex].label || 'On'}` : 'Subtitles: Off');
    }
  } else if (key === 'a' && !audioLabel.hidden && !audioSelect.disabled && audioSelect.options.length > 1) {
    event.preventDefault();
    const nextIdx = (audioSelect.selectedIndex + 1) % audioSelect.options.length;
    audioSelect.selectedIndex = nextIdx;
    audioSelect.dispatchEvent(new Event('change'));
  } else if ((key === '[' || key === ']') && !subtitleDelayLabel.hidden) {
    event.preventDefault();
    adjustSubtitleDelay(key === '[' ? -0.1 : 0.1);
  }
});
$('details-close').addEventListener('click', () => details.close());
details.addEventListener('click', event => { if (event.target === details) details.close(); });
details.addEventListener('close', clearEpisodeRefresh);
$('details-play').addEventListener('click', () => play(selected, selectedEpisode));
$('details-watch-site').addEventListener('click', () => {
  const siteRef = (selected?.providers || []).find(p => p.pageUrl);
  if (siteRef) void play(selected, null, siteRef);
});
$('season-select').addEventListener('change', event => renderSeason(Number(event.target.value)));
$('details-save').addEventListener('click', async () => {
  $('details-save').disabled = true;
  try {
    library = await api.save(selected.id, !isSaved(selected.id));
    savedButton();
    if (page === 'saved') void showPage('saved');
  } catch {
    $('details-save').textContent = 'Try saving again';
  } finally {
    $('details-save').disabled = false;
  }
});
$('details-watched').addEventListener('click', async () => {
  if (!selected || selected.type === 'series' || typeof api.markWatched !== 'function') return;
  const btn = $('details-watched');
  btn.disabled = true;
  try {
    const nextWatched = !selectedMovieWatched;
    library = await api.markWatched(selected.id, nextWatched);
    selectedMovieWatched = nextWatched;
    watchedButton();
    $('details-play').querySelector('span').textContent = 'Play movie';
    if ((page === 'popular' || page === 'series') && !query) void showPage(page);
  } catch {
    // Ignore mark-watched errors
  } finally {
    btn.disabled = false;
  }
});

// Player events & Fullscreen guards
$('player-fullscreen').addEventListener('click', () => { void togglePlayerFullscreen(); });
$('player-close').addEventListener('click', () => player.close());
$('next-episode').addEventListener('click', () => playNext(playback));
$('player-season-select').addEventListener('change', event => {
  renderPlayerEpisodes(Number(event.target.value), $('player-episode-select').value);
});
$('player-episode-select').addEventListener('change', async event => {
  const state = playback;
  const target = playerSeries?.details?.episodes.find(item => item.key === event.target.value);
  if (!state || !target?.playable) return;
  await saveVideoPosition(state);
  if (playback === state) await play(state.movie, target);
});
player.addEventListener('pointermove', noteTheatreActivity);
player.addEventListener('pointerdown', noteTheatreActivity);
const autoplayNext = $('autoplay-next');
try { autoplayNext.checked = localStorage.getItem('autoplay-next') === 'true'; } catch { /* storage unavailable */ }
autoplayNext.addEventListener('change', () => {
  try { localStorage.setItem('autoplay-next', String(autoplayNext.checked)); } catch { /* storage unavailable */ }
});
player.addEventListener('cancel', event => {
  if (isPlayerFullscreen()) {
    event.preventDefault();
    void togglePlayerFullscreen(false);
  }
});
player.addEventListener('close', finishPlayback);
sources.addEventListener('change', () => {
  if (!playback) return;
  playback.manualSelection = true;
  void selectSource(playback, Number(sources.value));
});
qualities.addEventListener('change', () => {
  qualityPinned = true;
  if (hls) hls.currentLevel = Number(qualities.value);
});
subtitleSelect.addEventListener('change', () => {
  const idx = Number(subtitleSelect.value);
  subtitleUserChoice = true;
  applySubtitleSelection(idx);
  const track = idx >= 0 ? video.textTracks[idx] : null;
  const preference = subtitlePreferenceForTrack(track);
  setPreferredSubtitleLang(preference);
  showOsd(track ? `Subtitles: ${track.label || 'On'}` : 'Subtitles: Off');
  const state = playback;
  if (state?.subtitleLookup && track) {
    const language = subtitleLanguageCode(preference);
    if (language && state.subtitleLookup.language !== language) {
      // The pending lookup is for the old preference; discard it and ask for
      // the language the viewer just selected.
      state.subtitleLookup = null;
      loadOpenSubtitles(state, state.attempt, hlsSubtitleFrameRate(hls), state.subtitleReference || '');
    }
  }
});
audioSelect.addEventListener('change', () => {
  const value = audioSelect.value;
  if (value.startsWith('hls:')) {
    const idx = Number(value.slice(4));
    if (hls && Number.isInteger(idx) && idx >= 0 && idx < hls.audioTracks.length) {
      audioUserChoice = true;
      hls.audioTrack = idx;
      const track = hls.audioTracks[idx];
      const label = formatAudioTrackLabel(track, idx);
      const lang = trackAudioLanguage(track);
      if (lang) void setPreferredAudioLang(lang);
      showOsd(`Audio: ${label}`);
    }
  } else if (value.startsWith('native:')) {
    const idx = Number(value.slice(7));
    const tracks = video.audioTracks;
    if (tracks && Number.isInteger(idx) && idx >= 0 && idx < tracks.length) {
      audioUserChoice = true;
      for (let i = 0; i < tracks.length; i += 1) tracks[i].enabled = i === idx;
      const track = tracks[idx];
      const label = formatAudioTrackLabel(track, idx);
      const lang = trackAudioLanguage(track);
      if (lang) void setPreferredAudioLang(lang);
      showOsd(`Audio: ${label}`);
    }
  } else if (value.startsWith('source:')) {
    const [, index, lang] = value.split(':');
    const idx = Number(index);
    const state = playback;
    const candidate = state?.candidates[idx];
    if (state && candidate && idx !== state.index) {
      const langs = normalizeSourceAudioLanguages(candidate.audioLanguages, candidate.audioLabel || '');
      if (!langs.includes(lang)) return;
      void setPreferredAudioLang(lang);
      state.manualSelection = true;
      const label = (langs.length === 1 && candidate.audioLabel) || formatAudioLanguage(lang);
      showOsd(`Audio: ${label}`);
      void selectSource(state, idx, { upgrade: state.started });
    }
  }
});
subtitleDelayLabel.querySelectorAll('[data-delay]').forEach(node => {
  node.addEventListener('click', () => adjustSubtitleDelay(Number(node.dataset.delay)));
});
$('subtitle-delay-reset').addEventListener('click', resetSubtitleDelay);
subtitleAutoSync.addEventListener('click', () => { void runAudioSubtitleSync({ manual: true }).catch(() => {}); });
subtitleSizeSelect.addEventListener('change', () => {
  try { localStorage.setItem('subtitle-size', subtitleSizeSelect.value); } catch { /* storage unavailable */ }
  applySubtitleSize(subtitleSizeSelect.value);
  showOsd(`Subtitle size: ${subtitleSizeSelect.selectedOptions[0]?.textContent || subtitleSizeSelect.value}`);
});
sourceBlock.addEventListener('click', () => {
  const state = playback;
  const index = Number(sources.value);
  const source = state?.candidates[index];
  const domain = sourceDomain(source);
  if (!domain) return;
  if (blockedSourceDomains.has(domain)) blockedSourceDomains.delete(domain);
  else blockedSourceDomains.add(domain);
  saveBlockedSourceDomains();
  syncSourceOptions(index);
  syncAudioOptions();
  const blocked = blockedSourceDomains.has(domain);
  showOsd(blocked ? `Blocked ${domain}` : `Unblocked ${domain}`);
  if (blocked) {
    const next = bestRemainingIndex(state);
    if (next >= 0) {
      state.manualSelection = false;
      void selectSource(state, next, { fallback: true });
    } else {
      requestMoreSources(state);
    }
  }
});
speedSelect.addEventListener('change', () => {
  const rate = Number(speedSelect.value) || 1;
  if (playback?.attempt?.upgradePlaybackRate) playback.attempt.upgradePlaybackRate = rate;
  video.playbackRate = rate;
  showOsd(`Speed ${rate}×`);
});
document.addEventListener('fullscreenchange', syncFullscreenUi);
api.onFullscreen?.(state => {
  mainFullscreen = Boolean(state?.active);
  syncFullscreenUi();
});

// In-App Site Browser controls
$('site-back').addEventListener('click', () => { void api.siteBack(); });
$('site-forward').addEventListener('click', () => { void api.siteForward(); });
$('site-reload').addEventListener('click', () => { void api.siteReload(); });
$('site-fullscreen').addEventListener('click', () => { void api.siteFullscreen(); });
$('site-external').addEventListener('click', () => {
  if (siteState.url) void api.openSource(siteState.url).catch(() => {});
});
$('site-close').addEventListener('click', () => siteDialog.close());
siteDialog.addEventListener('cancel', event => {
  if (siteState.fullscreen) {
    event.preventDefault();
    void api.siteFullscreen(false);
  }
});
siteDialog.addEventListener('close', () => {
  siteState = { ...siteState, open: false, fullscreen: false };
  updateSiteChrome();
  void api.siteClose();
});
api.onSiteState?.(next => {
  siteState = { ...siteState, ...next };
  updateSiteChrome();
  if (!siteState.open && siteDialog.open) {
    siteDialog.close();
  } else if (siteState.open && !siteState.fullscreen) {
    void syncSiteBounds();
  }
});
new ResizeObserver(() => { void syncSiteBounds(); }).observe(siteStage);
siteDialog.addEventListener('animationend', () => { void syncSiteBounds(); });

window.addEventListener('resize', syncSiteBounds);
video.addEventListener('loadedmetadata', () => {
  const candidate = playback?.candidates[playback.index];
  if (!video.hidden && candidate?.discovered && Number.isFinite(video.duration) && video.duration < 90) {
    advance(playback, playback.index);
    return;
  }
  const continuity = playback?.continuityPosition;
  const seconds = playback?.resume?.seconds;
  if (continuity !== undefined) {
    if (continuity > 0 && continuity < video.duration) video.currentTime = continuity;
  } else if (seconds > 10 && seconds < video.duration - 30) {
    video.currentTime = seconds;
  }
  const upgradeRate = playback?.attempt?.upgradePlaybackRate;
  if (upgradeRate) {
    if (video.playbackRate !== upgradeRate) video.playbackRate = upgradeRate;
    if (speedSelect.value !== String(upgradeRate)) speedSelect.value = String(upgradeRate);
  }
  if (playback && candidate && candidate.type !== 'hls') {
    autoSelectPreferredAudio(null);
    syncAudioOptions();
    loadOpenSubtitles(playback, playback.attempt, 0);
  }
});
for (const event of ['addtrack', 'removetrack', 'change']) {
  video.textTracks.addEventListener(event, () => {
    if (playback && !playback.exhausted && !video.hidden) syncSubtitleOptions();
  });
}

function hlsSubtitleFrameRate(engine) {
  if (!engine || !Array.isArray(engine.levels) || !engine.levels.length) return 0;
  const rate = level => {
    const value = Number(level?.frameRate);
    return Number.isFinite(value) && value > 0 ? value : 0;
  };
  if (engine.levels[engine.currentLevel]) return rate(engine.levels[engine.currentLevel]);
  const first = rate(engine.levels[0]);
  return engine.levels.every(level => rate(level) === first) ? first : 0;
}

video.addEventListener('play', noteTheatreActivity);
video.addEventListener('pause', noteTheatreActivity);
video.addEventListener('playing', () => {
  if (!playback || video.hidden) return;
  playback.started = true;
  delete playback.continuityPosition;
  clearTimeout(deadline);
  scheduleAudioSubtitleSync(showingSubtitleTrack());
  if (fullscreenPending) {
    fullscreenPending = false;
    void togglePlayerFullscreen(true);
  }
  const candidate = playback.candidates[playback.index];
  if (hls && !playback.attempt.subtitleProbe) {
    const state = playback;
    const { attempt } = state;
    const engine = hls;
    const current = () => playback === state && state.attempt === attempt && !state.exhausted && engine === hls;
    attempt.subtitleProbe = true;
    void hlsSubtitleReference(current, state.index).then(reference => {
      if (!current()) return;
      state.subtitleReference = reference;
      if (!reference) attempt.subtitleProbe = false;
      loadOpenSubtitles(state, attempt, hlsSubtitleFrameRate(engine), reference);
    }).catch(() => { attempt.subtitleProbe = false; });
  }
  playerStatus(`${candidate.source}${video.videoHeight ? ` · ${formatQuality(video.videoHeight)}` : ''}`);
  maybeUpgradeSource(playback);
});
video.addEventListener('seeked', () => maybeUpgradeSource(playback));
video.addEventListener('resize', () => {
  if (playback?.started && !video.hidden && video.videoHeight) {
    playerStatus(`${playback.candidates[playback.index].source} · ${formatQuality(video.videoHeight)}`);
  }
});
video.addEventListener('waiting', () => {
  if (!playback?.started || video.hidden || video.paused || video.seeking) return;
  clearTimeout(deadline);
  const state = playback;
  const index = state.index;
  deadline = setTimeout(() => {
    if (video.paused || video.readyState >= 3) return;
    // A pinned quality on a host that cannot sustain it is the usual cause of a
    // long stall. Losing the pin is cheaper than losing the source, so Auto is
    // tried once before the player fails over.
    if (hls && qualityPinned && !state.attempt?.autoRetried) {
      state.attempt.autoRetried = true;
      qualityPinned = false;
      qualities.value = '-1';
      hls.currentLevel = -1;
      showOsd('Quality: Auto');
      deadline = setTimeout(() => {
        if (!video.paused && video.readyState < 3) advance(state, index);
      }, 12_000);
      return;
    }
    advance(state, index);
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
api.onSources?.(payload => {
  if (!playback || !payload || payload.id !== playback.key || !Array.isArray(payload.appended) || !payload.appended.length) return;
  if (playback.pendingSources) {
    playback.pendingSources.push(...payload.appended);
    return;
  }
  const startIndex = playback.candidates.length;
  playback.candidates.push(...payload.appended);
  payload.appended.forEach((source, offset) => {
    sources.add(new Option(sourceOptionText(source), String(startIndex + offset)));
  });
  sources.disabled = false;
  syncSourceBlockButton();
  if (!video.hidden) {
    appendSubtitleTracks(candidateSubtitleTracks(playback, playback.index), { autoSelect: false });
    syncAudioOptions();
  }
  const appendedBest = bestRemainingIndex(playback, startIndex);
  if (needsSource(playback)) {
    const fallback = appendedBest >= 0 ? appendedBest : bestRemainingIndex(playback);
    if (fallback >= 0) {
      playback.manualSelection = false;
      void selectSource(playback, fallback, { fallback: true });
    } else {
      requestMoreSources(playback);
    }
    return;
  }
  if (playback.manualSelection || appendedBest < 0) return;
  const attempt = playback.attempt;
  attempt.upgradeFrom = Math.min(attempt.upgradeFrom ?? startIndex, startIndex);
  maybeUpgradeSource(playback);
});

function maybeUpgradeSource(state) {
  const from = state?.attempt?.upgradeFrom;
  if (from === undefined || playback !== state || state.manualSelection || needsSource(state)) return;
  // Once playback is active, wait until video is visible and not paused, seeking, or ended.
  // Before playback starts, let a better newcomer take over immediately.
  if (state.started && (video.hidden || video.paused || video.seeking || video.ended)) return;
  delete state.attempt.upgradeFrom;
  const index = bestRemainingIndex(state, from);
  if (index < 0) return;
  const candidate = state.candidates[index];
  const current = state.candidates[state.index];
  const currentCeiling = current.type === 'hls'
    ? (Number(current.height) || Number(video.videoHeight) || 0)
    : (Number(video.videoHeight) || Number(current.height) || 0);
  const candidateHeight = Number(candidate.height) || 0;
  const candidateBitrate = Number(candidate.bitrate) || 0;
  const currentAudioTier = audioSourceTier(current, preferredAudioLang);
  const candidateAudioTier = audioSourceTier(candidate, preferredAudioLang);
  const betterAudio = candidateAudioTier < currentAudioTier;
  const worseAudio = candidateAudioTier > currentAudioTier;
  const better = !worseAudio && (
    betterAudio
    || candidateHeight > currentCeiling
    || (candidateHeight === currentCeiling && currentCeiling > 0
      && candidateBitrate > (Number(current.bitrate) || 0))
    || (!state.started && isBetterSource(candidate, current))
  );
  if (better || isBlockedSource(current)) void selectSource(state, index, { upgrade: state.started });
}

// App version & auto-update banner
const updateBanner = $('update-banner');
const updateBannerText = $('update-banner-text');
const updateInstallBtn = $('update-install');
const checkUpdatesBtn = $('check-updates');

function renderUpdateState(state) {
  if (!state) return;
  if (state.version) $('app-version').textContent = `v${state.version}`;
  if (state.status === 'checking') {
    checkUpdatesBtn.disabled = true;
    checkUpdatesBtn.textContent = 'Checking…';
    return;
  }
  checkUpdatesBtn.disabled = false;
  checkUpdatesBtn.textContent = 'Check updates';
  if (state.status === 'downloaded') {
    updateBannerText.textContent = `KB Movies v${state.availableVersion} is ready to install.`;
    updateInstallBtn.hidden = false;
    updateBanner.hidden = false;
  } else if (state.status === 'available') {
    updateBannerText.textContent = `Downloading KB Movies v${state.availableVersion}…`;
    updateInstallBtn.hidden = true;
    updateBanner.hidden = false;
  } else if (state.status === 'up-to-date' || state.status === 'dev' || state.status === 'error') {
    if (checkUpdatesBtn.dataset.manual === 'true') {
      updateBannerText.textContent = state.message || 'Up to date.';
      updateInstallBtn.hidden = true;
      updateBanner.hidden = false;
      checkUpdatesBtn.dataset.manual = '';
    }
  }
}

checkUpdatesBtn?.addEventListener('click', async () => {
  if (typeof api.checkUpdates !== 'function') return;
  checkUpdatesBtn.dataset.manual = 'true';
  checkUpdatesBtn.disabled = true;
  checkUpdatesBtn.textContent = 'Checking…';
  try {
    const state = await api.checkUpdates();
    renderUpdateState(state);
  } catch {
    renderUpdateState({ status: 'error', message: 'Could not check for updates.' });
  }
});
updateInstallBtn?.addEventListener('click', () => { void api.installUpdate?.(); });
$('update-dismiss')?.addEventListener('click', () => { updateBanner.hidden = true; });
api.onUpdateState?.(renderUpdateState);
if (typeof api.appInfo === 'function') {
  void api.appInfo().then(info => {
    if (info?.version) $('app-version').textContent = `v${info.version}`;
    if (info?.update && info.update.status !== 'idle') renderUpdateState(info.update);
  }).catch(() => {});
}

if (typeof api.audioPreference === 'function') {
  void api.audioPreference().then(saved => {
    if (audioPreferenceDirty || typeof saved !== 'string') return;
    preferredAudioLang = normalizeAudioPreference(saved);
    try { localStorage.setItem('audio-lang', preferredAudioLang); } catch { /* storage unavailable */ }
    const select = $('preferred-audio-select');
    if (select) {
      if (preferredAudioLang && ![...select.options].some(opt => opt.value === preferredAudioLang)) {
        select.add(new Option(formatAudioLanguage(preferredAudioLang), preferredAudioLang));
      }
      select.value = preferredAudioLang;
    }
  }).catch(() => {});
}

void showPage();
