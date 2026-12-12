import test from 'node:test';
import assert from 'node:assert/strict';
import { sweepBatch } from '../src/sweep.cjs';

const sites = count => Array.from({ length: count }, (_, index) => ({
  domain: `host${index}.example`, name: `Host ${index}`, group: 'Stream Aggregators',
}));

function harness({ ms = 0, abortAfter = null, result = { type: 'matched', match: { familyId: 'movy' } } } = {}) {
  const saved = [];
  const probed = [];
  return {
    saved,
    probed,
    save: (domain, checked, family, retry) => saved.push({ domain, checked, family, retry }),
    probes: new Map(),
    signal: abortAfter
      ? (() => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), abortAfter);
        return controller.signal;
      })()
      : new AbortController().signal,
    runner: {
      async recognize(source) {
        probed.push(source.canonicalDomain);
        if (ms) await new Promise(resolve => setTimeout(resolve, ms));
        return result;
      },
    },
  };
}

test('a sweep stops once its time budget is spent and reports what it checked', async () => {
  const state = harness({ ms: 40 });
  const checked = await sweepBatch(sites(12), {
    ...state,
    sourceFor: (site, stamp) => ({ canonicalDomain: site.domain, stamp }),
    budgetMs: 10,
  });
  // The first group of four is already running when the budget is checked again.
  assert.equal(checked, 4);
  assert.equal(state.saved.length, 4);
  assert.equal(state.probed.length, 4);
});

test('a sweep with budget to spare checks the whole batch', async () => {
  const state = harness({ ms: 1 });
  const checked = await sweepBatch(sites(10), {
    ...state,
    sourceFor: (site, stamp) => ({ canonicalDomain: site.domain, stamp }),
    budgetMs: 5_000,
    concurrency: 4,
  });
  assert.equal(checked, 10);
  assert.deepEqual(state.saved.map(entry => [entry.domain, entry.family, entry.retry]),
    sites(10).map(site => [site.domain, 'movy', null]));
});

test('a sweep stops immediately when the app is shutting down', async () => {
  const state = harness({ ms: 50, abortAfter: 5 });
  const checked = await sweepBatch(sites(8), {
    ...state,
    sourceFor: (site, stamp) => ({ canonicalDomain: site.domain, stamp }),
    budgetMs: 5_000,
  });
  // The running group finishes without recording anything, then the abort stops
  // the next one before it starts.
  assert.equal(checked, 0);
  assert.equal(state.saved.length, 0);
});

test('an inconclusive probe keeps its family and gets a retry time an hour out', async () => {
  const state = harness({ result: { type: 'unrecognized', failure: { code: 'NO_MATCH' } } });
  state.probes.set('host0.example', { family: 'atlantic' });
  await sweepBatch(sites(1), {
    ...state,
    sourceFor: (site, stamp) => ({ canonicalDomain: site.domain, stamp }),
    budgetMs: 5_000,
    now: () => 1_000,
  });
  assert.deepEqual(state.saved, [{
    domain: 'host0.example', checked: 1_000, family: 'atlantic', retry: 1_000 + 60 * 60_000,
  }]);
});
