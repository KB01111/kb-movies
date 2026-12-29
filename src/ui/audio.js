// Shared audio language normalization, preference matching, track selection,
// and source audio ranking used by both the main process and the player UI.

export const AUDIO_LANGUAGE_ALIASES = {
  en: ['english', 'eng'],
  ja: ['japanese', 'jpn', 'nihongo'],
  es: ['spanish', 'spa', 'espanol', 'español', 'castellano', 'latino'],
  fr: ['french', 'fre', 'fra', 'francais', 'français'],
  de: ['german', 'ger', 'deu', 'deutsch'],
  it: ['italian', 'ita', 'italiano'],
  pt: ['portuguese', 'por', 'portugues', 'português'],
  ko: ['korean', 'kor'],
  zh: ['chinese', 'chi', 'zho', 'mandarin', 'cantonese'],
  ru: ['russian', 'rus'],
  ar: ['arabic', 'ara'],
  nl: ['dutch', 'dut', 'nld', 'nederlands'],
  pl: ['polish', 'pol', 'polski'],
  tr: ['turkish', 'tur', 'turkce', 'türkçe'],
  hi: ['hindi', 'hin'],
  uk: ['ukrainian', 'ukr'],
  sv: ['swedish', 'swe'],
  no: ['norwegian', 'nor', 'nob', 'nno'],
  da: ['danish', 'dan'],
  fi: ['finnish', 'fin'],
  cs: ['czech', 'cze', 'ces'],
  el: ['greek', 'ell', 'gre'],
  hu: ['hungarian', 'hun'],
  ro: ['romanian', 'rum', 'ron'],
  id: ['indonesian', 'ind'],
  vi: ['vietnamese', 'vie'],
  th: ['thai', 'tha'],
  he: ['hebrew', 'heb'],
  fa: ['persian', 'farsi', 'per', 'fas'],
};

export const AUDIO_LANGUAGE_LABELS = {
  en: 'English',
  ja: 'Japanese',
  es: 'Spanish',
  fr: 'French',
  de: 'German',
  it: 'Italian',
  pt: 'Portuguese',
  ko: 'Korean',
  zh: 'Chinese',
  ru: 'Russian',
  ar: 'Arabic',
  nl: 'Dutch',
  pl: 'Polish',
  tr: 'Turkish',
  hi: 'Hindi',
  uk: 'Ukrainian',
  sv: 'Swedish',
  no: 'Norwegian',
  da: 'Danish',
  fi: 'Finnish',
  cs: 'Czech',
  el: 'Greek',
  hu: 'Hungarian',
  ro: 'Romanian',
  id: 'Indonesian',
  vi: 'Vietnamese',
  th: 'Thai',
  he: 'Hebrew',
  fa: 'Persian',
};

export const AUDIO_PREFERENCE_OPTIONS = [
  { value: 'en', label: 'English' },
  { value: '', label: 'Original / source default' },
  { value: 'ja', label: 'Japanese' },
  { value: 'es', label: 'Spanish' },
  { value: 'fr', label: 'French' },
  { value: 'de', label: 'German' },
  { value: 'it', label: 'Italian' },
  { value: 'pt', label: 'Portuguese' },
  { value: 'ko', label: 'Korean' },
  { value: 'zh', label: 'Chinese' },
  { value: 'ru', label: 'Russian' },
  { value: 'ar', label: 'Arabic' },
  { value: 'nl', label: 'Dutch' },
  { value: 'pl', label: 'Polish' },
  { value: 'tr', label: 'Turkish' },
  { value: 'hi', label: 'Hindi' },
];

const IGNORED_CODES = new Set(['und', 'unk', 'unknown', 'mul', 'zxx', 'mis', 'none', 'auto', 'dub', 'sub', 'raw', 'aac', 'ac3', 'dts', 'hdr', 'sdr']);
const DESCRIPTIVE_TRACK_RE = /\b(?:audio\s+description|descriptive|commentary|director'?s?\s+commentary|visually\s+impaired|ad)\b/i;

const ALIAS_TO_CODE = new Map();
for (const [code, aliases] of Object.entries(AUDIO_LANGUAGE_ALIASES)) {
  ALIAS_TO_CODE.set(code, code);
  for (const alias of aliases) ALIAS_TO_CODE.set(alias, code);
}

const LANGUAGE_WORD = `(?<![\\p{L}])(?:${[...ALIAS_TO_CODE.keys()].join('|')})(?![\\p{L}])`;
const SUBTITLE_MARKER = '\\b(?:burned[- ]in\\s+)?(?:subtitles?|subs|(?:closed\\s+)?captions?)\\b';
const LANGUAGE_SEPARATOR = '(?:\\s*[,/&+]\\s*|\\s+and\\s+)';
const LANGUAGES_BEFORE_SUBTITLES = new RegExp(
  `${LANGUAGE_WORD}(?:${LANGUAGE_SEPARATOR}${LANGUAGE_WORD})*\\s+${SUBTITLE_MARKER}`, 'giu',
);
const SUBTITLE_LANGUAGE = `${LANGUAGE_WORD}(?!\\s+(?:audio|dub(?:bed)?)\\b)`;
const LANGUAGES_AFTER_SUBTITLES = new RegExp(
  `${SUBTITLE_MARKER}(?:\\s*:\\s*|\\s+in\\s+)${SUBTITLE_LANGUAGE}(?:${LANGUAGE_SEPARATOR}${SUBTITLE_LANGUAGE})*`, 'giu',
);

const NAME_MATCHERS = Object.entries(AUDIO_LANGUAGE_ALIASES).map(([code, aliases]) => ({
  code,
  patterns: aliases
    .filter(alias => alias.length >= 4)
    .map(alias => new RegExp(`(?:^|[^\\p{L}])${alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^\\p{L}])`, 'iu')),
}));

export function normalizeAudioLanguage(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw || IGNORED_CODES.has(raw)) return '';
  if (ALIAS_TO_CODE.has(raw)) return ALIAS_TO_CODE.get(raw);
  const tagMatch = /^([a-z]{2,3})(?:[-_][a-z0-9]{2,8})*$/.exec(raw);
  if (tagMatch) {
    const base = tagMatch[1];
    if (IGNORED_CODES.has(base)) return '';
    return ALIAS_TO_CODE.get(base) || base;
  }
  return detectAudioLanguageFromText(raw);
}

export function normalizeAudioPreference(value) {
  if (value === null || value === undefined) return 'en';
  const raw = String(value).trim().toLowerCase();
  if (!raw || raw === 'auto' || raw === 'original' || raw === 'default') return '';
  return normalizeAudioLanguage(raw);
}

export function detectAudioLanguageFromText(text) {
  const raw = String(text ?? '').trim()
    .replace(LANGUAGES_BEFORE_SUBTITLES, ' ')
    .replace(LANGUAGES_AFTER_SUBTITLES, ' ');
  if (!raw) return '';
  for (const { code, patterns } of NAME_MATCHERS) {
    if (patterns.some(pattern => pattern.test(raw))) return code;
  }
  const lower = raw.toLowerCase();
  if (/\beng\b/.test(lower)) return 'en';
  if (/\bjpn\b/.test(lower)) return 'ja';
  // Only infer English/Japanese from standalone "dub"/"sub" tokens when not
  // talking about subtitles or burned-in captions.
  const withoutSubtitles = lower.replace(new RegExp(SUBTITLE_MARKER, 'g'), ' ');
  if (/\bdub(?:bed)?\b/.test(withoutSubtitles) && !/\bsub(?:bed)?\b/.test(withoutSubtitles)) return 'en';
  if (/\bsub(?:bed)?\b/.test(withoutSubtitles) && !/\bdub(?:bed)?\b/.test(withoutSubtitles)) return 'ja';
  return '';
}

export function formatAudioLanguage(code) {
  const normalized = normalizeAudioLanguage(code);
  if (!normalized) return '';
  if (AUDIO_LANGUAGE_LABELS[normalized]) return AUDIO_LANGUAGE_LABELS[normalized];
  try {
    if (typeof Intl !== 'undefined' && typeof Intl.DisplayNames === 'function') {
      const display = new Intl.DisplayNames(['en'], { type: 'language' }).of(normalized);
      if (display && display.toLowerCase() !== normalized) return display;
    }
  } catch { /* ignore unsupported language display names */ }
  return normalized.toUpperCase();
}

export function normalizeSourceAudioLanguages(languages, fallbackText = '') {
  const result = [];
  const seen = new Set();
  const add = value => {
    const code = normalizeAudioLanguage(value);
    if (!code || seen.has(code)) return;
    seen.add(code);
    result.push(code);
  };
  if (Array.isArray(languages)) {
    for (const item of languages) add(item);
  } else if (typeof languages === 'string') {
    add(languages);
  }
  if (!result.length && fallbackText) {
    const inferred = detectAudioLanguageFromText(fallbackText);
    if (inferred) add(inferred);
  }
  return result;
}

export function formatAudioTrackLabel(track, index = 0) {
  const rawName = String(track?.name || track?.label || '').trim();
  const rawLang = String(track?.lang || track?.language || '').trim();
  const langLabel = formatAudioLanguage(rawLang);
  const genericName = !rawName || /^(?:und|unknown|audio|default|main|track\s*\d+)$/i.test(rawName);
  if (!genericName) {
    if (langLabel && !rawName.toLowerCase().includes(langLabel.toLowerCase()) && !detectAudioLanguageFromText(rawName)) {
      return `${langLabel} (${rawName})`;
    }
    return rawName;
  }
  if (langLabel) return langLabel;
  if (rawName && !/^(?:und|unknown)$/i.test(rawName)) return rawName;
  return `Track ${index + 1}`;
}

export function trackAudioLanguage(track) {
  const fromLang = normalizeAudioLanguage(track?.lang || track?.language);
  if (fromLang) return fromLang;
  return detectAudioLanguageFromText(track?.name || track?.label);
}

export function preferredAudioTrackIndex(tracks, preferredLang) {
  const target = normalizeAudioLanguage(preferredLang);
  if (!target || !Array.isArray(tracks) || !tracks.length) return -1;
  let best = -1;
  let bestScore = -1;
  for (let index = 0; index < tracks.length; index += 1) {
    const track = tracks[index];
    const code = trackAudioLanguage(track);
    if (code !== target) continue;
    const label = String(track?.name || track?.label || '');
    let score = 10;
    if (!DESCRIPTIVE_TRACK_RE.test(label)) score += 10;
    if (track?.default) score += 2;
    if (track?.autoselect) score += 1;
    if (score > bestScore) {
      bestScore = score;
      best = index;
    }
  }
  return best;
}

export function audioMatchState(source, preferredLang) {
  const target = normalizeAudioLanguage(preferredLang);
  if (!target) return 'unknown';
  const langs = normalizeSourceAudioLanguages(source?.audioLanguages, source?.audioLabel || '');
  if (!langs.length) return 'unknown';
  return langs.includes(target) ? 'match' : 'mismatch';
}

// Seven-tier source ordering that respects the user's preferred audio language
// without hiding playable streams or stalling behind unverified embeds:
// 0: Direct stream + confirmed audio match
// 1: Embed + confirmed audio match (e.g. explicit English Dub / Japanese Sub)
// 2: Direct stream + unknown audio
// 3: Direct stream + confirmed audio mismatch
// 4: Embed + unknown audio
// 5: Embed + confirmed audio mismatch
// 6: Provider landing page (site)
export function audioSourceTier(source, preferredLang) {
  const type = source?.type;
  if (type === 'site') return 6;
  const isEmbed = type === 'embed';
  const match = audioMatchState(source, preferredLang);
  if (!isEmbed) {
    if (match === 'match') return 0;
    if (match === 'unknown') return 2;
    return 3;
  }
  if (match === 'match') return 1;
  if (match === 'unknown') return 4;
  return 5;
}

// Generic FMHY aggregators (MovieNerds, CinemaOS, Cineruv) frequently echo a
// default `lang=en` / "English" label onto single-track streams whose audio
// track was never declared in the manifest (including Japanese-audio anime
// mirrors such as kkphim). Only treat manifest-declared audio tracks as
// confirmed English; keep explicit non-English labels so foreign dubs stay
// identifiable without falsely outranking real English dub sources.
export function webstreamAudioLanguages(probe, stream) {
  const confirmed = [
    ...(Array.isArray(probe?.audioLanguages) ? probe.audioLanguages : []),
    ...(Array.isArray(stream?.audioLanguages) ? stream.audioLanguages : []),
  ];
  const normalized = normalizeSourceAudioLanguages(confirmed);
  if (normalized.length) return normalized;
  const declared = normalizeAudioLanguage(stream?.language);
  if (!declared || declared === 'en') return [];
  return [declared];
}
