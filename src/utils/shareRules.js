// Share Case rules (no DB) — unit-tested in test/share.test.js
// The visit stays owned by its field officer (leg.executive). leg.share only says which registered
// third person may do it, and it counts only while that same officer still owns the visit.

const HOUR = 3600 * 1000;

/** The share in force on a visit, or null. */
export function activeShare(leg) {
  const s = leg?.share;
  if (!s?.to?.id || !leg.executive) return null;
  return String(s.owner) === String(leg.executive) ? s : null;
}

export const isSharedWith = (leg, userId) => String(activeShare(leg)?.to.id ?? '') === String(userId);

/** When Admin should step in: the visit was shared but not started by then. null = started, or the check is off. */
export function shareActionBy(leg, hours) {
  const s = activeShare(leg);
  if (!s || !hours || leg.status !== 'ASSIGNED') return null;
  return new Date(new Date(s.at).getTime() + hours * HOUR);
}

/** Gives a visit to a third person (or moves it to another one), keeping the history. */
export function setShare(leg, to, by, at = new Date()) {
  const from = activeShare(leg)?.to ?? null;
  leg.shareLog.push({ action: from ? 'REASSIGNED' : 'SHARED', from, to, by, at });
  leg.share = { owner: leg.executive, to, by, at };
}

/** Ends the share: the third person loses the visit at once and the officer has it back. */
export function endShare(leg, by, at = new Date()) {
  const from = activeShare(leg)?.to;
  if (from) leg.shareLog.push({ action: 'ENDED', from, to: null, by, at });
  leg.share = null;
}

/** The next person starts the visit from the beginning. */
export function resetVisit(leg) {
  leg.status = 'ASSIGNED';
  leg.startedAt = null;
  leg.startPoint = undefined;
}
