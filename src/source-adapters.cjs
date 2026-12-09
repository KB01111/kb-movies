const { deploymentSourceRegistry } = require('fmhy-webstream/src/engine/registry');
const { SourceFamilyProbeRunner } = require('fmhy-webstream/src/engine/health/source-family');
const { TransportDirector } = require('fmhy-webstream/src/engine/transport');
const { AnicineFamily } = require('fmhy-webstream/src/extractors/sources/anicine-family');
const { ArrowTvFamily } = require('fmhy-webstream/src/extractors/sources/arrowtv-family');
const { AtlanticFamily } = require('fmhy-webstream/src/extractors/sources/atlantic-family');
const { BingeBangFamily } = require('fmhy-webstream/src/extractors/sources/bingebang-family');
const { CineforkFamily } = require('fmhy-webstream/src/extractors/sources/cinefork-family');
const { CinemaOsFamily } = require('fmhy-webstream/src/extractors/sources/cinemaos-family');
const { CineruvFamily } = require('fmhy-webstream/src/extractors/sources/cineruv-family');
const { CinetaroFamily } = require('fmhy-webstream/src/extractors/sources/cinetaro-family');
const { CinriftFamily } = require('fmhy-webstream/src/extractors/sources/cinrift-family');
const { DooplayFamily } = require('fmhy-webstream/src/extractors/sources/dooplay-family');
const { FlyflixFamily } = require('fmhy-webstream/src/extractors/sources/flyflix-family');
const { GreyBoxFamily } = require('fmhy-webstream/src/extractors/sources/greybox-family');
const { MilkBoxFamily } = require('fmhy-webstream/src/extractors/sources/milkbox-family');
const { MovieNerdsFamily } = require('fmhy-webstream/src/extractors/sources/movienerds-family');
const { MovyFamily } = require('fmhy-webstream/src/extractors/sources/movy-family');
const { PressPlayXFamily } = require('fmhy-webstream/src/extractors/sources/pressplayx-family');
const { SixtySevenMoviesFamily } = require('fmhy-webstream/src/extractors/sources/sixty-seven-movies-family');
const { SoaperFamily } = require('fmhy-webstream/src/extractors/sources/soaper-family');
const { TmdbEmbedCatalogFamily } = require('fmhy-webstream/src/extractors/sources/tmdb-embed-catalog-family');
const { nextAdapterChecks, playbackRecords } = require('./selection.mjs');
const { CUSTOM_DOMAINS } = require('./providers/registry.mjs');

const families = new Map([
  new AnicineFamily(), new ArrowTvFamily(), new AtlanticFamily(), new BingeBangFamily(),
  new CineforkFamily(), new CinemaOsFamily(), new CineruvFamily(), new CinetaroFamily(),
  new CinriftFamily(), new DooplayFamily(), new FlyflixFamily(), new GreyBoxFamily(),
  new MilkBoxFamily(), new MovieNerdsFamily(), new MovyFamily(), new PressPlayXFamily(),
  new SixtySevenMoviesFamily(), new SoaperFamily(), new TmdbEmbedCatalogFamily(),
].map(family => [family.id, family]));
const seeds = new Map(deploymentSourceRegistry.records.filter(record => families.has(record.family?.id))
  .map(record => [record.canonicalDomain, record]));
// Seed live-verified 4K FMHY domains backed by existing families so they work immediately.
for (const [domain, familyId, name, section] of [
  ['bingebang.sx', 'bingebang', 'BingeBang', 'Stream Aggregators'],
  ['www.movy.sx', 'movy', 'Movy', 'Stream Aggregators'],
]) {
  if (!seeds.has(domain) && families.has(familyId)) {
    const stamp = new Date();
    seeds.set(domain, {
      id: `${familyId}:${domain}`, canonicalDomain: domain, aliases: [],
      family: { id: familyId }, status: 'supported',
      fmhy: { name, section, tags: ['4K'], firstSeenAt: stamp, lastSeenAt: stamp },
    });
  }
}
const seedHealth = new Map(deploymentSourceRegistry.health.map(entry => [entry.sourceId, entry]));

function toRecord(site, family, checked) {
  const stamp = new Date(checked);
  return {
    id: `${family}:${site.domain}`, canonicalDomain: site.domain, aliases: [],
    fmhy: { name: site.name, section: site.group, tags: [], firstSeenAt: stamp, lastSeenAt: stamp },
  };
}

function adaptersFor(sites, probes) {
  const { entries, compatible } = playbackRecords(sites, seeds, probes, families);
  for (const site of sites) {
    if (site.url?.startsWith('https:') && CUSTOM_DOMAINS.has(site.domain.toLowerCase())) {
      compatible.add(site.domain);
    }
  }
  const records = new Map();
  const health = new Map();
  for (const { site, seed, family, checked } of entries) {
    const record = seed
      ? { ...seed, aliases: [], fmhy: { ...seed.fmhy, name: site.name, section: site.group } }
      : { ...toRecord(site, family, checked), family: { id: family }, status: 'supported' };
    records.set(record.id, record);
    const previous = seedHealth.get(record.id);
    if (previous) health.set(record.id, previous);
  }
  return { records, health, compatible };
}

function createAdapterChecks() {
  const transport = new TransportDirector({ globalConcurrency: 4, perHostConcurrency: 1, maxRetries: 0, maxRedirects: 2 });
  const runner = new SourceFamilyProbeRunner(transport, [...families.values()], {
    maxRequests: 1, maxBytes: 512 * 1024, deadlineMs: 4000,
  });
  return async (sites, probes, signal, save) => {
    // Check a wide batch each cycle so every compatible source is revalidated
    // within minutes instead of days; transport concurrency stays at 4.
    const batch = nextAdapterChecks(sites, seeds, probes, Date.now(), 48);
    for (let offset = 0; offset < batch.length && !signal.aborted; offset += 4) {
      await Promise.all(batch.slice(offset, offset + 4).map(async site => {
        const source = { ...toRecord(site, 'probe', Date.now()), status: 'unknown' };
        const result = await runner.recognize(source, signal).catch(() => null);
        if (signal.aborted) return;
        const now = Date.now();
        if (result?.type === 'matched') save(site.domain, now, result.match.familyId, null);
        else if (result?.failure?.code === 'UNSUPPORTED_SOURCE_PATTERN') save(site.domain, now, null, null);
        else {
          // Inconclusive probes keep their previous family so playback does not
          // lose a matched source, but record the check so the batch rotates on
          // instead of rescanning the same 48 domains forever. The explicit retry
          // time brings a transiently failing host back in a later cycle.
          save(site.domain, now, probes.get(site.domain)?.family ?? null, now + 60 * 60_000);
        }
      }));
    }
  };
}

module.exports = { families, adaptersFor, createAdapterChecks };
