/**
 * Combined-catalog snapshot for /api/x402-discovery.
 *
 * Before this existed, the route aggregated all four sources on the request
 * path. Cold caches meant paging PayAI's full 21k-item catalog sequentially
 * (~40-60s) and live-probing ~70 AceData endpoints (up to ~2 min) before
 * responding - past the gateway's ~60s limit, hence the 504s clients saw.
 *
 * Now the merged snapshot is built in the background:
 *   - refresh() pulls every source with allSettled; a failing source keeps its
 *     last-good items instead of dropping out (stale beats empty)
 *   - the merged + deduped list is cached, with a precomputed lowercase
 *     haystack per item so keyword search doesn't re-stringify 21k metadata
 *     objects per request
 *   - requests only ever read the current snapshot; if it's past TTL a
 *     refresh is kicked off in the background (stale-while-revalidate)
 *
 * Only the very first request after a cold boot may wait, and even that is
 * capped by FIRST_BUILD_WAIT_MS - it then serves whatever sources finished.
 */

const dataService = require('./data.service');
const { fetchPayAIResources } = require('./payai-catalog.service');
const { fetchPayshResources } = require('./paysh-catalog.service');
const { fetchAcedataResources } = require('./acedata-catalog.service');

const SNAPSHOT_TTL_MS = parseInt(process.env.DISCOVERY_SNAPSHOT_TTL_SECONDS || '300') * 1000;
/** How long a first-boot request waits for the initial build before serving a partial snapshot. */
const FIRST_BUILD_WAIT_MS = 8000;

function orbitResourceToXpay(r) {
  return {
    resource: r.endpoint,
    type: 'http',
    method: r.method || 'GET',
    accepts: (r.pricing || []).map(p => ({
      asset: p.asset,
      payTo: p.payTo,
      amount: String(p.amount),
      scheme: p.scheme || 'exact',
      network: p.network,
    })),
    lastUpdated: r.updatedAt,
    metadata: {
      source: r.source || 'orbitx402',
      serverUrl: r.serverUrl,
      description: r.description,
      slug: r.slug,
    },
    inputSchema: r.inputSchema,
  };
}

// Dedup priority: earlier sources win on a shared resource URL.
const SOURCES = [
  {
    name: 'orbitx402',
    load: async () => (await dataService.getResources())
      .filter(r => r.endpoint)
      .map(orbitResourceToXpay)
      .filter(r => r.accepts.length > 0), // skip unprobed
  },
  {
    name: 'payai',
    load: async () => (await fetchPayAIResources())
      .filter(r => r.resource && r.accepts?.length > 0),
  },
  {
    name: 'paysh',
    // pay.sh entries ship no accepts[] until the sync job probes them; keep
    // the route's old behavior of hiding unprobed ones.
    load: async () => (await fetchPayshResources())
      .filter(r => r.resource && r.accepts?.length > 0),
  },
  {
    name: 'acedata',
    load: async () => (await fetchAcedataResources())
      .filter(r => r.endpoint)
      .map(orbitResourceToXpay)
      .filter(r => r.accepts.length > 0),
  },
];

const state = {
  perSource: new Map(),   // name -> last-good items[]
  items: [],              // merged + deduped, each with a hidden _hay string
  builtAt: 0,
  refreshing: null,       // in-flight refresh promise
  everBuilt: false,
};

function rebuildMerged() {
  const seen = new Set();
  const merged = [];
  for (const src of SOURCES) {
    for (const r of state.perSource.get(src.name) || []) {
      const key = r.resource;
      if (!key || seen.has(key)) continue;
      seen.add(key);
      // Precompute the search haystack once per snapshot instead of
      // JSON.stringify-ing 21k metadata objects on every queried request.
      const hay = [
        r.resource,
        JSON.stringify(r.metadata || {}),
        JSON.stringify(r.inputSchema || {}),
      ].join(' ').toLowerCase();
      merged.push({ item: r, hay });
    }
  }
  state.items = merged;
  state.builtAt = Date.now();
  state.everBuilt = true;
}

async function refresh() {
  if (state.refreshing) return state.refreshing;
  state.refreshing = (async () => {
    const settled = await Promise.allSettled(SOURCES.map(s => s.load()));
    settled.forEach((res, i) => {
      const name = SOURCES[i].name;
      if (res.status === 'fulfilled') {
        state.perSource.set(name, res.value);
      } else {
        // Keep last-good items for this source; log and move on.
        console.error(`[CatalogSnapshot] ${name} refresh failed:`, res.reason?.message);
      }
    });
    rebuildMerged();
    console.log(`[CatalogSnapshot] Rebuilt: ${state.items.length} resources (${SOURCES.map((s, i) => `${s.name}=${(state.perSource.get(s.name) || []).length}${settled[i].status === 'rejected' ? '!' : ''}`).join(', ')})`);
  })().finally(() => { state.refreshing = null; });
  return state.refreshing;
}

/**
 * Current snapshot entries ({item, hay}). Never blocks once a snapshot
 * exists; kicks a background refresh when past TTL. On first boot it waits
 * up to FIRST_BUILD_WAIT_MS, then serves whatever partial data landed.
 */
async function getSnapshot() {
  if (!state.everBuilt) {
    const inflight = refresh();
    await Promise.race([inflight, sleep(FIRST_BUILD_WAIT_MS)]);
    // Serve per-source data that already settled even if the build isn't done.
    if (!state.everBuilt) rebuildMerged();
    return state.items;
  }
  if (Date.now() - state.builtAt > SNAPSHOT_TTL_MS) {
    refresh().catch(() => {}); // background; current snapshot keeps serving
  }
  return state.items;
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

/** Build at boot and keep rebuilding on an interval so TTL never lapses. */
function startAutoRefresh(intervalMs = SNAPSHOT_TTL_MS) {
  refresh().catch(err => console.error('[CatalogSnapshot] Initial build failed:', err.message));
  const timer = setInterval(() => {
    refresh().catch(err => console.error('[CatalogSnapshot] Scheduled refresh failed:', err.message));
  }, intervalMs);
  timer.unref?.();
  return timer;
}

module.exports = { getSnapshot, refresh, startAutoRefresh };
