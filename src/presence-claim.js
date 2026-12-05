// A guest says in its presence that it holds a pass, so a host can keep connection places for presences that do. The
// pass is sealed to the host: relays learn that a claim is there, not whose. The presence itself is signed by the key
// the pass names, so a claim moved to another key, or kept by a relay and sent again by someone else, does not read.
import { dTag } from './capabilities/records.js'

const MAX_BOX = 4096

export const presenceClaim = ({ nostrTools, secretKey, host, pass }) => ({ v: 1, box: nostrTools.nip44.v2.encrypt(JSON.stringify(pass), nostrTools.nip44.v2.utils.getConversationKey(secretKey, host)) })

// For the host: the pass in a presence signed by `from`, or null. Whether the pass's signer may join is the caller's
// question, asked of the same rules as when the data channel shows the pass.
export const readPresenceClaim = ({ nostrTools, secretKey, from, claim, session, now = Date.now() }) => {
  if (claim?.v !== 1 || typeof claim.box !== 'string' || claim.box.length > MAX_BOX) return null
  try {
    const pass = JSON.parse(nostrTools.nip44.v2.decrypt(claim.box, nostrTools.nip44.v2.utils.getConversationKey(secretKey, from)))
    const tag = (name) => pass.tags.find((t) => t[0] === name)?.[1]
    if (tag('d') !== dTag.guest(session, from) || !(Number(tag('expiration')) > now / 1000) || JSON.parse(pass.content).revoked !== false) return null
    return nostrTools.verifyEvent(pass) ? pass : null
  } catch { return null }
}
