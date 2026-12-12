'use strict';

// One background source-compatibility sweep. Kept free of the WebStream engine and
// provider imports so the batching and time budget can be exercised on their own.

// Upper bound on one sweep. The batch still selects the most overdue domains;
// whatever the budget did not reach keeps its old stamp, which puts it first in
// the next batch, so coverage does not depend on the budget.
const SWEEP_BUDGET_MS = 20_000;
const SWEEP_CONCURRENCY = 4;

function saveResult({ result, site, probes, save, stamp }) {
  if (result?.type === 'matched') {
    save(site.domain, stamp, result.match.familyId, null);
    return;
  }
  if (result?.failure?.code === 'UNSUPPORTED_SOURCE_PATTERN') {
    save(site.domain, stamp, null, null);
    return;
  }
  // Inconclusive probes keep their previous family so playback does not lose a
  // matched source, but record the check so the batch rotates on instead of
  // rescanning the same domains forever. The explicit retry time brings a
  // transiently failing host back in a later cycle.
  save(site.domain, stamp, probes.get(site.domain)?.family ?? null, stamp + 60 * 60_000);
}

// Resolves to the number of hosts checked. Returns early when the budget is spent
// or the caller's signal aborts.
async function sweepBatch(batch, {
  signal, save, probes, runner, sourceFor,
  budgetMs = SWEEP_BUDGET_MS, concurrency = SWEEP_CONCURRENCY, now = Date.now,
}) {
  const expires = now() + budgetMs;
  let checked = 0;
  for (let offset = 0; offset < batch.length && !signal.aborted; offset += concurrency) {
    if (now() >= expires) break;
    await Promise.all(batch.slice(offset, offset + concurrency).map(async site => {
      const source = sourceFor(site, now());
      const result = await runner.recognize(source, signal).catch(() => null);
      if (signal.aborted) return;
      saveResult({ result, site, probes, save, stamp: now() });
      checked += 1;
    }));
  }
  return checked;
}

module.exports = { sweepBatch, SWEEP_BUDGET_MS, SWEEP_CONCURRENCY };
