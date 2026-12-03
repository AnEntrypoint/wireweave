export const PROBE_MS = 20000
export const REDUCED_AFTER_MS = 60000
export const CLOSED_AFTER_MS = 120000

export const quorum = (relays) => Math.floor(relays / 2) + 1

export function health({ lastGoodRead, now }) {
  if (!Number.isFinite(now)) throw new Error('capabilities: now required, in milliseconds')
  if (lastGoodRead === null || lastGoodRead === undefined) return 'closed'
  const age = now - lastGoodRead
  if (age < REDUCED_AFTER_MS) return 'full'
  return age < CLOSED_AFTER_MS ? 'reduced' : 'closed'
}
