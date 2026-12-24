# Video call signaling server

Zero-config WebRTC signaling server for in-editor video calls. It owns room
membership and relays SDP offers/answers and ICE candidates between a room's
members; media never touches it — peers connect directly over WebRTC
(DTLS-SRTP encrypted). All state is in memory: **a restart drops every room by
design.** Not shipped with VS Code.

The room registry (`src/vs/workbench/contrib/videoCall/common/callRoomRegistry.ts`)
and the wire-protocol types
(`src/vs/workbench/contrib/videoCall/common/callSignalingProtocol.ts`) are the
single source of truth shared with the client (PR2's `ISignalingClient` /
`ICallService`). This README documents that contract.

## Running

Requires node 24 (the repo's `remote/package.json` nativeBuild target).

```sh
pnpm run call-signaling-server                 # ws://127.0.0.1:8765
pnpm run call-signaling-server -- --port 9001  # any port via CLI arg
pnpm run call-signaling-server -- --host 0.0.0.0 --port 9001
```

On startup the server prints a one-time connection token. Every WebSocket
connection must present it as the `tkn` query parameter — the same pattern as
the agentHost transport (`src/vs/platform/agentHost/node/webSocketTransport.ts`,
`connectionTokenQueryName = 'tkn'` in `src/vs/base/common/network.ts`).
Upgrades without a valid token get HTTP 403 before any WebSocket framing.

```
Listening  ws://127.0.0.1:8765
Token      9f86d081...   (connect with ?tkn=<token>)
```

So a client connects to `ws://127.0.0.1:8765/?tkn=<token>`. The token is per
server process: restart the server and every client must re-read it.

## Connection lifecycle

- One WebSocket per participant. A socket has **no identity** until it sends
  `createRoom` or `joinRoom`; until then only those two (plus `leave`, which
  errors) are meaningful.
- After a successful create/join the socket is bound to a participant id, which
  it uses as the `to`/`from` address for signaling.
- `leave` or a dropped connection unbinds the identity and leaves the room. If
  the room then empties, or the leaver was the host, the room closes and every
  remaining member gets `roomClosed` and a `1000 room-closed` close frame.
- All frames are single JSON objects, one per WebSocket text message.

## Wire protocol

All messages carry a `kind` field. Types live in `callSignalingProtocol.ts`;
every message below names its TypeScript type.

### Client → server

| kind | Type | Fields | Server's response |
|---|---|---|---|
| `createRoom` | `ICreateRoomMessage` | `name?` (trimmed to 64 chars) | `roomCreated`, or typed error |
| `joinRoom` | `IJoinRoomMessage` | `joinCode` (6 chars, case-insensitive; trimmed), `name?` | `roomJoined`, or typed error |
| `leave` | `ILeaveMessage` | — | (no reply on success; peers get the membership event) |
| `offer` | `IOfferMessage` | `to` (participant id), `sdp` | (relayed; no reply) |
| `answer` | `IAnswerMessage` | `to`, `sdp` | (relayed; no relayed message carries your id) |
| `ice` | `IIceMessage` | `to`, `candidate` (an `RTCIceCandidateInit`-shaped object, relayed verbatim) | (relayed; no reply) |

### Server → client

| kind | Type | Meaning |
|---|---|---|
| `roomCreated` | `IRoomCreatedEvent` | You are the host. `joinCode` to share out-of-band, `you` = your `IParticipantInfo`. |
| `roomJoined` | `IRoomJoinedEvent` | You joined. `you` plus the full `participants` array (host included). |
| `participantJoined` | `IParticipantJoinedEvent` | Another participant joined your room (not sent to the joiner). |
| `participantLeft` | `IParticipantLeftEvent` | `participantId` left the room; the room continues. |
| `roomClosed` | `IRoomClosedEvent` | The host left. The room is gone; reconnect and start or join anew. Followed by a `1000 room-closed` close frame. |
| `offer` | `IOfferRelayEvent` | SDP offer from `from` (participant id). |
| `answer` | `IAnswerRelayEvent` | SDP answer from `from`. |
| `ice` | `IIceRelayEvent` | ICE candidate from `from`. |
| `error` | `ISignalingErrorEvent` | Typed error, see below. |

### Shared shapes

```ts
interface IParticipantInfo {
	participantId: string; // opaque; the addressing id for offer/answer/ice
	name?: string;         // omitted when not provided or blank
	isHost: boolean;
}
```

## Typed error codes

Errors are `{ kind: 'error', code, message }`:

| code | When |
|---|---|
| `invalidMessage` | Frame was not a JSON object, `kind` unknown, or fields missing/invalid for the kind. |
| `invalidJoinCode` | Join code not 6 characters of [A-Za-z0-9]. |
| `roomNotFound` | Unknown or expired (closed) join code. |
| `roomFull` | Room already holds `VIDEO_CALL_MAX_PARTICIPANTS` (4). |
| `alreadyInRoom` | `createRoom`/`joinRoom` while already in a room. |
| `notInRoom` | Signaling or `leave` before joining a room. |
| `unknownParticipant` | `offer`/`answer`/`ice` to someone not another member of your room. |

## Example session

```jsonc
// A connects: ws://host:8765/?tkn=<token>
A → { "kind": "createRoom", "name": "Alice" }
← { "kind": "roomCreated", "joinCode": "H7K2M9", "you": { "participantId": "mabc...", "name": "Alice", "isHost": true } }

// B connects and joins
B → { "kind": "joinRoom", "joinCode": "H7K2M9", "name": "Bob" }
B ← { "kind": "roomJoined", "you": { "participantId": "pdef...", "name": "Bob", "isHost": false },
      "participants": [ { "participantId": "mabc...", "name": "Alice", "isHost": true },
                        { "participantId": "pdef...", "name": "Bob", "isHost": false } ] }
A ← { "kind": "participantJoined", "participant": { "participantId": "pdef...", "name": "Bob", "isHost": false } }

// WebRTC signaling, addressed by participantId
A → { "kind": "offer", "to": "pdef...", "sdp": "v=0..." }
B ← { "kind": "offer", "from": "mabc...", "sdp": "v=0..." }
B → { "kind": "answer", "to": "mabc...", "sdp": "v=0..." }
A ← { "kind": "answer", "from": "pdef...", "sdp": "v=0..." }
A → { "kind": "ice", "to": "pdef...", "candidate": { "candidate": "candidate:1 1 udp ...", "sdpMid": "0", "sdpMLineIndex": 0 } }
B ← { "kind": "ice", "from": "mabc...", "candidate": { ... } }

// Bob leaves
B → { "kind": "leave" }
A ← { "kind": "participantLeft", "participantId": "pdef..." }

// Alice (host) leaves: the room closes for everyone
A → { "kind": "leave" }
// (with Bob still connected) B ← { "kind": "roomClosed", "reason": "hostLeft" }
//                          B   ← close frame 1000 "room-closed"
```

## Design notes

- **Mesh cap.** Rooms hold at most `VIDEO_CALL_MAX_PARTICIPANTS = 4` members
  including the host; a 5th `joinRoom` gets `roomFull`. Mesh-only: no SFU.
- **Relay scoping.** `offer`/`answer`/`ice` are delivered only when the target
  is another member of the sender's room; anything else gets
  `unknownParticipant`. The server never inspects or stores SDP/candidate
  contents beyond this membership check.
- **Ephemerality.** No persistence anywhere. A restart drops all rooms, and the
  connection token rotates.
- **Token security.** The token check hashes both sides (SHA-256) and compares
  digests, so the comparison does not leak the token through timing.
- **No identity/accounts.** Trust model is the shared connection token plus
  unguessable join codes, per the spec's assumptions. Org/identity restriction
  is a new scope conversation, not a patch here.
