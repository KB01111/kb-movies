// Canonical categories shared by the catalog, the provider adapters and the UI.
// Cinemeta accepts these exact labels in its `genre` catalog extra, so the same
// names browse upstream and filter the local index without a second mapping.
export const GENRES = [
  'Action', 'Adventure', 'Animation', 'Biography', 'Comedy', 'Crime', 'Documentary', 'Drama',
  'Family', 'Fantasy', 'History', 'Horror', 'Music', 'Mystery', 'Romance', 'Sci-Fi', 'Sport',
  'Thriller', 'War', 'Western',
];

const ALIASES = new Map([
  ['science fiction', 'Sci-Fi'],
  ['sci fi', 'Sci-Fi'],
  ['scifi', 'Sci-Fi'],
  ['anime', 'Animation'],
  ['animated', 'Animation'],
  ['cartoon', 'Animation'],
  ['kids', 'Family'],
  ['children', 'Family'],
  ['musical', 'Music'],
  ['biopic', 'Biography'],
  ['biographical', 'Biography'],
  ['sports', 'Sport'],
  ['romantic', 'Romance'],
  ['documentaries', 'Documentary'],
  ['horror film', 'Horror'],
]);

export function canonicalGenre(value) {
  const key = String(value ?? '').trim().toLowerCase().replace(/[_\s]+/g, ' ');
  if (!key) return '';
  const direct = GENRES.find(genre => genre.toLowerCase() === key);
  return direct ?? ALIASES.get(key) ?? '';
}

export function canonicalGenres(list) {
  const genres = new Set();
  for (const value of Array.isArray(list) ? list : []) {
    const genre = canonicalGenre(value);
    if (genre) genres.add(genre);
  }
  return [...genres];
}
