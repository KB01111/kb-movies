import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Catalog } from '../src/catalog.mjs';
import { FmhyDirectory, parseDirectory } from '../src/fmhy-directory.mjs';
import { embedSources, nextAdapterChecks, playbackRecords } from '../src/selection.mjs';

const directory = `# Films
## Streaming Sites {#streaming-sites}
### Stream Aggregators
- ⭐ **[Alpha - Movies](https://alpha.example/)**,
  [2](https://alt.example/watch) - 4K / [Status](https://status.example/)
### Multi-Server
* [Search one](https://find.example/?id=1), [2](https://find.example/?id=2) - 21 Sources
### Free w/ Ads
+ [Library](http://library.example/) or [Film](https://library.example/film/) - Movies
## Other Tools
### Video Streaming
* [Unrelated](https://unrelated.example/)
`;

test('FMHY preserves categories, wrapped mirrors, exact links and aggregator metadata', () => {
  const items = parseDirectory(directory);
  assert.equal(items.length, 6);
  assert.deepEqual(items.slice(0, 2).map(item => [item.name, item.mirror, item.quality]), [
    ['Alpha - Movies', false, '4K'], ['Alpha - Movies', true, '4K'],
  ]);
  assert.equal(items[0].listing, items[1].listing);
  assert.deepEqual(items[0].references, [{ name: 'Status', url: 'https://status.example/' }]);
  assert.deepEqual(items[0].tags, []);
  assert.deepEqual(items.slice(2, 4).map(item => [item.url, item.serverCount]), [
    ['https://find.example/?id=1', 21], ['https://find.example/?id=2', 21],
  ]);
  assert.equal(items[4].url, 'http://library.example/');
});

test('FMHY refresh coalesces requests and retains the last good snapshot during an outage', async t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  let clock = 1_000_000;
  const requests = [];
  const latest = directory.replaceAll('alt.example', 'new.example');
  const responses = [
    () => new Response(directory, { headers: { etag: '"v1"' } }),
    () => new Response(null, { status: 304 }),
    () => new Response(latest, { headers: { etag: '"v2"' } }),
    () => new Response('# Streaming Sites\nUnparseable'),
  ];
  const cache = new FmhyDirectory(catalog.readCache, catalog.writeCache, {
    now: () => clock,
    fetcher: async (_url, options) => {
      requests.push(options);
      return responses.shift()();
    },
  });
  const pending = cache.sync();
  assert.equal(cache.sync(true), pending);
  assert.equal((await pending).refreshed, clock);
  assert.ok(cache.contains('https://alt.example/watch'));
  assert.equal((await cache.sync()).stale, false);
  assert.equal(requests.length, 1);
  clock += 6 * 60 * 60_000;
  const checked = await cache.sync();
  assert.equal(checked.checked, clock);
  assert.equal(checked.refreshed, 1_000_000);
  assert.equal(requests[1].headers['If-None-Match'], '"v1"');
  clock += 60_000;
  await cache.read(true);
  assert.equal(cache.contains('https://alt.example/watch'), false);
  assert.equal(cache.contains('https://new.example/watch'), true);
  assert.equal((await cache.read(true)).stale, true);
  assert.equal((await cache.sync()).items.length, 6);
  assert.equal(requests.length, 4);
  assert.equal(new FmhyDirectory(catalog.readCache, catalog.writeCache).current().items[1].domain, 'new.example');
});

test('v1 remains available offline while the new format is fetched', async t => {
  const catalog = new Catalog(':memory:');
  t.after(() => catalog.db.close());
  const items = [{ domain: 'legacy.example', url: 'https://legacy.example/', group: 'Stream Aggregators' }];
  catalog.writeCache.run('fmhy-directory-v1', 100, JSON.stringify(items));
  const cache = new FmhyDirectory(catalog.readCache, catalog.writeCache, {
    fetcher: async () => { throw new Error('offline'); },
  });
  assert.deepEqual((await cache.sync()).items, items);
  assert.equal((await cache.read()).stale, true);
});

test('adapter checks are bounded and deduplicated and playback uses only current directory hosts', () => {
  const sites = parseDirectory(directory);
  const seeds = new Map([['alpha.example', { family: { id: 'alpha' } }]]);
  const families = new Set(['alpha']);
  const probes = new Map([
    ['alt.example', { family: 'alpha', checked: 100 }],
    ['gone.example', { family: 'alpha', checked: 100 }],
  ]);
  assert.deepEqual(nextAdapterChecks(sites, seeds, probes, 100, 2).map(site => site.domain), ['find.example']);
  const known = playbackRecords(sites, seeds, probes, families);
  assert.deepEqual([...known.compatible], ['alpha.example', 'alt.example']);
  assert.deepEqual(known.entries.map(entry => entry.site.domain), ['alpha.example', 'alt.example']);
  assert.deepEqual(playbackRecords(sites.slice(1), seeds, probes, families).entries.map(entry => entry.site.domain), ['alt.example']);
});

test('an explicit probe retry deadline re-queues a host without losing its family', () => {
  const sites = parseDirectory(directory);
  const probes = new Map([['alt.example', { family: 'alpha', checked: 100, retry: 200 }]]);
  assert.ok(!nextAdapterChecks(sites, new Map(), probes, 199, 10).some(site => site.domain === 'alt.example'));
  assert.ok(nextAdapterChecks(sites, new Map(), probes, 200, 10).some(site => site.domain === 'alt.example'));
  assert.equal(playbackRecords(sites, new Map(), probes, new Set(['alpha'])).compatible.has('alt.example'), true);
});

test('new Rive mirrors are discovered from FMHY and its mirror reference stays in the directory', () => {
  const items = parseDirectory(`# Streaming Sites
## Stream Aggregators
- [Rive](https://new-rive.example/), [2](https://backup-rive.example/) - 4K / [Mirrors](https://status.example/)
`);
  assert.equal(items[2].mirrorReference, true);
  assert.deepEqual(embedSources(items, 603).map(item => item.domain), ['new-rive.example', 'backup-rive.example']);
});
