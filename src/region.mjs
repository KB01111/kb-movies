// Titles from the Indian film industries are kept out of every suggestion list.
// Cinemeta reports a title's countries, TMDB-backed adapters report the original
// language, and both are checked before a title is stored, indexed or rendered.
const INDIAN_COUNTRIES = new Set(['india', 'in']);

const INDIAN_LANGUAGE_CODES = new Set([
  'hi', 'ta', 'te', 'ml', 'kn', 'bn', 'mr', 'pa', 'gu', 'ur', 'as', 'or', 'bho', 'sa', 'kok',
  'mni', 'doi', 'mai', 'sat',
]);

const INDIAN_LANGUAGE_NAMES = new Set([
  'hindi', 'tamil', 'telugu', 'malayalam', 'kannada', 'bengali', 'marathi', 'punjabi', 'gujarati',
  'urdu', 'assamese', 'odia', 'oriya', 'bhojpuri', 'sanskrit', 'konkani', 'maithili', 'dogri',
  'manipuri', 'tulu',
]);

function parts(value) {
  if (Array.isArray(value)) return value.flatMap(parts);
  if (typeof value === 'string') {
    return value.split(/[,;|/]+/).map(part => part.trim()).filter(Boolean);
  }
  return [];
}

export function isIndianCountry(value) {
  return parts(value).some(part => INDIAN_COUNTRIES.has(part.toLowerCase()));
}

export function isIndianLanguage(value) {
  return parts(value).some(part => {
    const key = part.toLowerCase();
    return INDIAN_LANGUAGE_CODES.has(key) || INDIAN_LANGUAGE_NAMES.has(key);
  });
}

export function isIndianOrigin(media) {
  if (!media || typeof media !== 'object') return false;
  const countries = [media.country, media.countries, media.originCountry, media.origin_country, media.productionCountries];
  if (countries.some(isIndianCountry)) return true;
  const languages = [media.language, media.languages, media.originalLanguage,
    media.original_language, media.spokenLanguages, media.spoken_languages];
  return languages.some(isIndianLanguage);
}
