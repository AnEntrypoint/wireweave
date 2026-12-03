import { dtag } from '../dtag.js'
import { normalizeChannelData } from '../channels-normalize.js'
import { ownerOf } from '../policy/resolve.js'
import { KIND, contentOf, newestPer, tagOf, verified } from './records.js'

const MEMBER_THREAD = /^th-([0-9a-f]{16})-[a-z0-9]{4,16}$/

export const channelListFilter = (server) => ({ kinds: [KIND], authors: [ownerOf(server)], '#d': [dtag('channels', server)] })

function newest(events, d, verify, accept) {
  const mine = events.filter((e) => e.kind === KIND && tagOf(e, 'd') === d && accept(e) && verified(e, verify))
  return newestPer(mine, () => d)[0] ?? null
}

function listed(events, server, channel, verify) {
  const owner = ownerOf(server)
  const event = newest(events, dtag('channels', server), verify, (e) => e.pubkey === owner)
  const content = event && contentOf(event)
  if (!content || !Array.isArray(content.channels)) return null
  try {
    return normalizeChannelData({ categories: Array.isArray(content.categories) ? content.categories : [], channels: content.channels }).channels.find((c) => c.id === channel) ?? null
  } catch {
    return null
  }
}

export function threadEvent(events, server, channel, verify) {
  const author = MEMBER_THREAD.exec(channel)?.[1]
  if (!author) return null
  return newest(events, dtag('thread', server, channel), verify, (e) => {
    const content = e.pubkey?.startsWith(author) && contentOf(e)
    return !!content && content.id === channel && typeof content.parentChannelId === 'string' && !!content.parentChannelId
  })
}

export const isMemberThread = (channel) => MEMBER_THREAD.test(channel)

export function parentOf({ events, server, channel, parents = null, verify }) {
  const given = parents?.get(channel)
  if (given) return { known: true, parent: given }
  const entry = listed(events, server, channel, verify)
  if (entry) return { known: true, parent: typeof entry.parentChannelId === 'string' && entry.parentChannelId ? entry.parentChannelId : null }
  if (!isMemberThread(channel)) return { known: true, parent: null }
  const thread = threadEvent(events, server, channel, verify)
  return thread ? { known: true, parent: contentOf(thread).parentChannelId } : { known: false, parent: null }
}

export function lineageFilters({ events, server, channel, verify }) {
  if (!isMemberThread(channel)) return [channelListFilter(server)]
  const thread = threadEvent(events, server, channel, verify)
  return [channelListFilter(server), { kinds: [KIND], ...(thread ? { authors: [thread.pubkey] } : {}), '#d': [dtag('thread', server, channel)], limit: 100 }]
}
