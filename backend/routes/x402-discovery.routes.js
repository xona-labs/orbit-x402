/**
 * GET /api/x402-discovery
 *
 * xpay-compatible discovery endpoint. Combines:
 *   1. orbitx402's own probed resources (endpoint → resource, pricing → accepts)
 *   2. PayAI catalog (facilitator.payai.network)
 *   3. pay.sh catalog (pay.sh/api/catalog)
 *   4. AceData catalog (platform.acedata.cloud)
 *
 * Response shape matches PayAI's pagination format so xpay can use the same
 * fetcher pattern: { items: Resource[], pagination: { limit, offset, total } }
 *
 * Requests serve from the prebuilt in-memory snapshot (see
 * catalog-snapshot.service.js) - aggregation and endpoint probing happen in
 * the background, never on the request path. Cold-cache requests used to take
 * 30s+ and 504; they're now millisecond slices at any page size.
 *
 * Optional query params:
 *   ?query=   keyword filter (matched against resource URL + metadata)
 *   ?source=  orbitx402|payai|paysh|acedata  (default: all)
 *   ?limit=   max items (default 500, max 2000)
 *   ?offset=  pagination offset (default 0)
 */

const express = require('express');
const router = express.Router();
const { getSnapshot } = require('../services/catalog-snapshot.service');

router.get('/', async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit) || 500, 1), 2000);
  const offset = Math.max(parseInt(req.query.offset) || 0, 0);
  const query = String(req.query.query || '').trim().toLowerCase();
  const sourceFilter = req.query.source ? String(req.query.source).split(',') : null;

  let entries = await getSnapshot();

  if (sourceFilter) {
    entries = entries.filter(e => sourceFilter.includes(e.item.metadata?.source));
  }

  if (query) {
    const terms = query.split(/\s+/).filter(Boolean);
    entries = entries.filter(e => terms.every(t => e.hay.includes(t)));
  }

  const page = entries.slice(offset, offset + limit).map(e => e.item);

  res.json({
    items: page,
    pagination: { limit, offset, total: entries.length },
  });
});

module.exports = router;
