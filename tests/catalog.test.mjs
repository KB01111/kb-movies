import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Catalog } from '../src/catalog.mjs';
import { parseDirectory } from '../src/fmhy-directory.mjs';
import { embedSources, rankSources } from '../src/selection.mjs';

test('directory parses providers and mirrors within the FMHY streaming heading', () => {
  const fill = Array.from({ length: 20 }, (_, index) => `* [Site ${index}](https://site${index}.example.org/) - 720p`).join('\n');
  const wiki = `# ► Streaming Sites
## ▷ Stream Aggregators
* ⭐ **[Rive](https://www.rivestream.app/)**, [2](https://rivestream.st/) - 4K / [Discord](https://discord.gg/id)
${fill}
# ► Specialty Streaming
## ▷ Anime Streaming
* [Other](https://other.example.org/)
`;
  const sites = parseDirectory(wiki);
  assert.equal(sites.length, 22);
  assert.deepEqual(sites.slice(0, 2).map(site => [site.name, site.domain, site.quality]), [
    ['Rive', 'www.rivestream.app', '4K'], ['Rive', 'rivestream.st', '4K'],
  ]);
  assert.equal(embedSources(sites, 603)[0].url, 'https://watch.rivestream.app/embed?type=movie&id=603');
  assert.deepEqual(embedSources(sites, null), []);
  assert.throws(() => parseDirectory('# Bad upstream response'));
});

test('quality ranking prefers measured direct streams, deduplicates URLs and keeps embed fallbacks', () => {
  const hls = { type: 'hls', url: 'a', height: 2160 };
  const file = { type: 'file', url: 'b', height: 720 };
  const embed = { type: 'embed', url: 'c', height: 0 };
  assert.deepEqual(rankSources([embed, file, hls, file]), [hls, file, embed]);
});

test('one IMDb identity backs catalog results, saved movies, progress and offline search', async t => {
  const seen = [];
  t.mock.method(globalThis, 'fetch', async url => {
    seen.push(url);
    return Response.json({ metas: [
      { type: 'movie', id: 'tt0133093', moviedb_id: 603, name: 'The Matrix', year: '1999' },
      { type: 'movie', id: 'tt0133093', moviedb_id: 603, name: 'The Matrix', year: '1999' },
      { type: 'series', id: 'tt0133094', name: 'Something else' },
    ] });
  });
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  const first = catalog.browse('popular', 'The Matrix');
  const second = catalog.browse('popular', 'The Matrix');
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(b.items.length, 1);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /search=The%20Matrix/);
  catalog.save('tt0133093', true);
  catalog.progress('tt0133093', 120, 8000);
  t.mock.restoreAll();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  const cached = await catalog.browse('popular', 'Matrix');
  assert.equal(cached.stale, true);
  assert.equal(cached.items[0].tmdbId, 603);
  assert.equal(catalog.library().saved[0].title, 'The Matrix');
  assert.equal(catalog.library().recent[0].seconds, 120);
  catalog.save('tt0133093', false);
  assert.equal(catalog.library().saved.length, 0);
});
