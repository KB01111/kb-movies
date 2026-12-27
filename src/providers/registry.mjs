import { bikiniflixAdapter } from './bikiniflix.mjs';
import { cnoAdapter } from './cno.mjs';
import { play4uAdapter } from './play4u.mjs';
import { bingebangAdapter } from './bingebang.mjs';
import { flicxAdapter } from './flicx.mjs';

const adapters = [bikiniflixAdapter, cnoAdapter, play4uAdapter, bingebangAdapter, flicxAdapter];
const byId = new Map(adapters.map(a => [a.id, a]));
const byDomain = new Map();
for (const adapter of adapters) {
  for (const domain of adapter.domains) byDomain.set(domain.toLowerCase(), adapter);
}

export const CUSTOM_DOMAINS = new Set(byDomain.keys());

export function getProviders() {
  return adapters.map(({ id, name, domains, primaryUrl, tier, maxQuality, sections, capabilities }) => ({
    id, name, domains, primaryUrl, tier, maxQuality, sections, capabilities,
  }));
}

export function getProvider(id) {
  return byId.get(id) ?? null;
}

export function findProviderByDomain(domain) {
  if (typeof domain !== 'string') return null;
  const host = domain.toLowerCase().replace(/^www\./, '');
  return byDomain.get(domain.toLowerCase()) ?? byDomain.get(host) ?? null;
}

export async function browseProvider(providerId, { type = 'movie', section = 'popular', page = 1, signal } = {}) {
  const adapter = byId.get(providerId);
  if (!adapter || !adapter.capabilities.catalog) return { items: [], hasMore: false, nextPage: null };
  return adapter.browse({ type, section, page, signal }).catch(() => ({ items: [], hasMore: false, nextPage: null }));
}

export async function searchProviders(query, { type = 'movie', source = 'all', page = 1, signal } = {}) {
  const targets = source === 'all'
    ? adapters.filter(a => a.capabilities.search)
    : [byId.get(source)].filter(a => a?.capabilities.search);
  const providerStatus = {};
  const settled = await Promise.all(targets.map(async adapter => {
    try {
      const res = await adapter.search({ query, type, page, signal });
      providerStatus[adapter.id] = res.blocked ? res.blocked : res.items.length ? 'ok' : 'empty';
      return res;
    } catch {
      providerStatus[adapter.id] = 'error';
      return { items: [], hasMore: false, nextPage: null };
    }
  }));
  const items = settled.flatMap(r => r.items || []);
  const hasMore = settled.some(r => r.hasMore);
  const nextPage = hasMore ? (Number(page) || 1) + 1 : null;
  // A single-source search needs the adapter's block reason itself, not only
  // the per-provider map, so the catalog can surface a verification check.
  const blocked = settled.find(r => r.blocked)?.blocked;
  return { items, hasMore, nextPage, providerStatus, ...(blocked ? { blocked } : {}) };
}

export async function getProviderDetails(providerId, { externalId, type = 'movie', pageUrl, signal } = {}) {
  const adapter = byId.get(providerId);
  if (!adapter?.details) return null;
  return adapter.details({ externalId, type, pageUrl, signal }).catch(() => null);
}

export async function resolveDirectStreams({ title, episode, episodes, providerRefs = [], signal } = {}) {
  const refsByProvider = new Map(
    (Array.isArray(providerRefs) ? providerRefs : []).map(ref => [ref.id || ref.provider, ref])
  );
  const directAdapters = adapters.filter(a => a.capabilities.directStream && typeof a.resolve === 'function');
  // Prioritize providers that explicitly have a providerRef for this title
  directAdapters.sort((a, b) => Number(refsByProvider.has(b.id)) - Number(refsByProvider.has(a.id)));

  const budgetSignal = signal || AbortSignal.timeout(9000);
  const results = await Promise.allSettled(directAdapters.map(adapter => {
    const adapterTimeout = AbortSignal.timeout(5500);
    const adapterSignal = typeof AbortSignal.any === 'function'
      ? AbortSignal.any([budgetSignal, adapterTimeout])
      : budgetSignal;
    return adapter.resolve({
      title,
      episode,
      episodes,
      providerRef: refsByProvider.get(adapter.id) ?? null,
      signal: adapterSignal,
    });
  }));

  const streams = [];
  for (const r of results) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) streams.push(...r.value);
  }
  return streams;
}
