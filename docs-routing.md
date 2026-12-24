# Routing: how two participants reach each other

One routing layer (src/mesh) carries data, voice and screen. Apps send to a participant and do not know the path.

## Order
1. Direct (ICE with STUN only), attempted by every pair and pursued for the whole session.
2. Through one other participant that has direct links to both ends (never more than two hops).
3. TURN, when no participant can carry the link and the direct attempts have failed. TURN is never preferred
   over direct or a participant.

Nostr carries negotiation only, always sealed to the peer.

## Measurement
Over each direct link a ping every second on the unreliable channel gives round trip, jitter and loss. Every two
seconds, and when a link appears or goes, each participant signs a summary with its key of this stay: direct (never
TURN) links with those figures, upload budget, whether it forwards, metered, low battery, demand per traffic class
and uptime. Summaries are flooded three hops, so they reach participants without a direct link.

## Plan
One coordinator, chosen by every participant from the same summaries (most direct links, then
minutes of uptime on a doubling scale, then key), computes a versioned, signed plan with the pure planner
in src/mesh/plan.js. The plan names a forwarder only for flows that should not go direct, per direction and per
class: game (latency first), voice (latency and jitter), bulk (bandwidth). A sender follows it for what it sends.

- A working direct link is kept unless a two-hop path costs under 60% of it less 20 ms, or the sender's measured
  upload cannot carry its direct streams; then its copies go once to a participant that copies them on, until the
  direct streams fit in 60% of the upload.
- A working route is replaced only by one at least 25% and 10 ms cheaper.
- Without a plan, or when the planned forwarder is unusable, a sender takes direct if it works and otherwise the
  cheapest forwarder it can see. A forwarder that stops answering probes for 1.8 s is avoided for ten seconds.

Receivers accept a frame by whatever path it came and drop repeats, so the two ends never have to agree on a
route and cannot disagree about one.

## Switching
Reliable messages carry a sequence number, are acknowledged end to end and are sent again on the new route, so none
is lost or doubled. Unreliable frames are sent on both routes for 800 ms.

## Secrecy
A forwarded frame is AES-GCM sealed with a key made from the two ends' keys of this stay, with both names
authenticated. The forwarder cannot read, alter, redirect or reflect it. A copied (fanned) frame is sealed once
with a stream key each listener was given under its pair key, plus one tag per listener under that pair key, so the
participant that copies it cannot forge it.

## Camera and screen
Where a pair is direct, video is an ordinary WebRTC track. Where the path is forwarded, the sender encodes it once as VP8, cuts each frame into datagrams and sends them over the mesh as bulk traffic, so the planner routes it apart from voice. A receiver that loses a frame asks for a key frame, and one is sent at least every two seconds. The carried picture is handed to `onVideoTrack` like any other, and the direct track is handed over again when the pair is direct. It needs VideoEncoder and VideoDecoder.

## Hosts
rankHosts orders participants by how few they cannot reach, then worst and mean delay to the rest, for games that
want to put their host where it serves everyone best.
