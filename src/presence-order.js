// Relays answer in their own time: a slow one can hand over a goodbye after another has handed over the hello that
// followed it. Presence is therefore read in the order the sender gave it, not the order it arrived.
// since: when the sender's session began, where it says; at: the event's own date.
const OTHER_SESSION_S = 10;

export const presenceMark = (event, data) => ({ since: typeof data.since === 'number' ? data.since : 0, at: event.created_at });

export const outOfOrder = (seen, next) => {
  if (!seen) return false;
  if (!next.since || !seen.since || next.since === seen.since) return next.at < seen.at;
  if (next.since > seen.since) return false;
  // An older session speaking well after the newer one was heard is a second device still there, not a late delivery.
  return next.at <= seen.at + OTHER_SESSION_S;
};
