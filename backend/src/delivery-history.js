'use strict';

// Delivery version history: every landed submission of one
// milestone, oldest first, with the pinned evidence each
// version carried. It mirrors the contract's
// get_delivery_history (interface 9) row for row, derived from
// the mirrored deal so it also serves deployments that predate
// that view. Those older milestones carry no history field, so
// only the standing version can be named there: the derived
// entry is flagged current_only and the history complete:
// false, rather than dressing the one visible snapshot up as
// the whole record. Origins and hashes only -- a full signed
// URL or an excerpt never rides this surface, exactly as in
// every other view.

function urlOrigin(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return '';
    }
    return parsed.origin;
  } catch {
    return '';
  }
}

function currentVersionEntry(milestone) {
  const items = Array.isArray(milestone.evidence_items)
    ? milestone.evidence_items
    : [];
  const pages = items
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      url_origin: urlOrigin(item.url),
      evidence_hash: typeof item.evidence_hash === 'string'
        ? item.evidence_hash
        : '',
    }));
  if (pages.length === 0 && milestone.evidence_hash) {
    pages.push({
      url_origin: urlOrigin(milestone.delivery_url),
      evidence_hash: milestone.evidence_hash,
    });
  }
  return {
    version: milestone.delivery_version || 0,
    submitted_at: milestone.delivered_at || 0,
    round: (milestone.revision_count || 0) + 1,
    // The standing snapshot replaced an earlier one in this
    // round exactly when the resubmit counter moved; whether
    // its bundle matched the version it replaced is not
    // recorded on an older deployment, so same_evidence stays
    // false and current_only carries the caveat.
    resubmission: (milestone.resubmit_count || 0) > 0,
    same_evidence: false,
    delivery_url_origin: urlOrigin(milestone.delivery_url),
    delivery_note: milestone.delivery_note || '',
    evidence_hash: milestone.evidence_hash || '',
    evidence_pages: pages,
    delivery_files: Array.isArray(milestone.delivery_files)
      ? milestone.delivery_files
      : [],
    current_only: true,
  };
}

// deal: a normalized deal payload (as store.getDeal returns).
// Returns null when the milestone index names no milestone, so
// the route can answer 404 instead of an empty history a
// caller would read as "nothing was ever delivered".
function buildDeliveryHistory(deal, milestoneIndex) {
  const milestones = deal && Array.isArray(deal.milestones)
    ? deal.milestones
    : [];
  const milestone = milestones[milestoneIndex];
  if (!milestone || typeof milestone !== 'object') return null;
  const deliveryVersion = milestone.delivery_version || 0;
  const recorded = Array.isArray(milestone.delivery_history)
    ? milestone.delivery_history
    : [];
  if (recorded.length > 0) {
    // Complete only when the record names every counted
    // submission in order; a partial or out-of-order record
    // (a non-conforming payload the normalizer bounded) is
    // served as it stands, flagged incomplete.
    const complete = recorded.length === deliveryVersion
      && recorded.every(
        (entry, position) => entry.version === position + 1,
      );
    return {
      deal_id: deal.deal_id,
      milestone_index: milestoneIndex,
      delivery_version: deliveryVersion,
      total: recorded.length,
      complete,
      versions: recorded,
    };
  }
  if (deliveryVersion === 0) {
    return {
      deal_id: deal.deal_id,
      milestone_index: milestoneIndex,
      delivery_version: 0,
      total: 0,
      complete: true,
      versions: [],
    };
  }
  return {
    deal_id: deal.deal_id,
    milestone_index: milestoneIndex,
    delivery_version: deliveryVersion,
    total: 1,
    complete: false,
    versions: [currentVersionEntry(milestone)],
  };
}

module.exports = { buildDeliveryHistory, urlOrigin };
