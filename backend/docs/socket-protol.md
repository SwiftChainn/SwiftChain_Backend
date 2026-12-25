# Socket.IO Realtime Protocol Reference

## Overview

SwiftChain uses Socket.IO for authenticated realtime communication between drivers, merchants, and other clients.

Primary implementation files:

```text
src/sockets/connectionHandler.ts
src/sockets/socket.types.ts
src/sockets/locationHandler.ts
src/sockets/syncHandler.ts
src/sockets/socket.service.ts
src/sockets/sync.service.ts
src/sockets/multiTenancy.ts
src/sockets/adminChannel.ts
src/services/indexerTelemetryService.ts
src/sockets/rateLimit.ts
src/sockets/replayHandler.ts
src/sockets/replay.service.ts
src/utils/replayCursor.ts
src/sockets/messageQueue.ts
src/config/env.ts
```

---

## Connection

The server is initialized by `initializeSocketServer()`.

Production transport:

```text
websocket
```

Development/test transport:

```text
websocket
polling
```

CORS is controlled by:

```text
CORS_ORIGIN
```

Socket.IO heartbeat configuration:

```text
SOCKET_PING_INTERVAL_MS
SOCKET_PING_TIMEOUT_MS
```

---

## Authentication Handshake

The supported client handshake is:

```ts
import { io } from 'socket.io-client';

const socket = io(API_URL, {
  auth: {
    token: `Bearer ${jwt}`,
  },
});
```

The server reads:

```text
socket.handshake.auth.token
```

and verifies the JWT using `JWT_SECRET`.

The decoded `userId` and token expiry are stored in socket state.

The implementation also contains a query-token helper for compatibility:

```ts
const socket = io(API_URL, {
  query: {
    token: jwt,
  },
});
```

The active connection setup primarily extracts the token from `handshake.auth`.

---

## Authentication State

Authenticated socket state includes:

```text
userId
token
tokenExp
connectedAt
rooms
```

The socket service tracks active connections and room membership.

Unauthenticated sockets may connect, but protected operations such as driver location updates and offline location synchronization require an authenticated `userId`.

---

# Rooms

Delivery tracking rooms use:

```text
delivery:<deliveryId>
```

Example:

```text
delivery:66f123456789abcdef123456
```

Clients join using:

```ts
socket.emit(
  'join_room',
  'delivery:66f123456789abcdef123456',
);
```

The connection handler calls:

```ts
socket.join(room);
```

and records the room membership.

Clients leave with:

```ts
socket.emit(
  'leave_room',
  'delivery:66f123456789abcdef123456',
);
```

The server then calls:

```ts
socket.leave(room);
```

Fleet streams use:

```text
fleet:<fleetId>
```

---

# Multi-Tenant Isolation

Implementation: `src/sockets/multiTenancy.ts`.

When a socket connects, the server loads its tenant context from the database:
the user's role, and the active fleets the user operates. A user operates a fleet
as its owner or as an `admin` or `viewer` member. The socket joins
`fleet:<id>` for each of those fleets automatically. Suspended, banned, unknown
and anonymous users get no tenant context, so every stream is refused.

## Who may subscribe (`join_room`)

| Room | Allowed |
|---|---|
| `delivery:<id>` | The delivery's participants: sender, recipient, customer account and assigned driver |
| `fleet:<id>` | Operators of that active fleet (owner, `admin`, `viewer`). Drivers are not operators. |
| `admin:indexer` | Active platform admins only; see [Admin Live Channel](#admin-live-channel) |
| Anything else | Refused as unknown scope |

Platform admins (`role: admin`) may subscribe to any delivery or fleet stream.
Every admin grant writes a `socket.stream.global_access` entry to the audit log.
The grant is refused if that write fails. An admin who is a participant of a
delivery joins as a participant, and that is not audited.

A refused join emits `chat_error` with `event: 'join_room'` and logs a warning
with the user, room and reason (`unauthenticated`, `unknown_scope`,
`not_a_member` or `audit_unavailable`).

## Which fleet owns a delivery

A delivery belongs to the fleet that employs its assigned driver. The server
counts both `members` entries with the `driver` role and the legacy `drivers`
array. If the driver works for no fleet, or for **more than one**, the delivery
has no fleet scope. Fleet operators then never receive it, because guessing the
owner would leak one tenant's events to another. The driver still receives it
as a participant.

## Per-frame filtering

Each delivery-scoped frame is checked against the delivery's current tenant
scope, which is read from the database for that frame, before it is sent:

| Event | Rooms | Audience |
|---|---|---|
| `delivery_status_updated`, `handoff_event` | `delivery:<id>`, `fleet:<owning fleet>` | Participants, the owning fleet's operators, subscribed admins |
| `message`, `typing`, `read_receipt` | `delivery:<id>` | Participants and subscribed admins |

A socket in one of those rooms that fails the check receives nothing. A warning
is logged, and the socket is removed from the room. A revoked fleet membership
or a driver reassignment therefore takes effect on the next frame. Frames for a
delivery whose scope cannot be resolved (unknown or archived) are dropped.
Frames for one delivery are always sent in publish order.

`location:update` is broadcast to `delivery:<id>` (see `location.service.ts`).
It relies on the participant-only join check above and on the eviction that
per-frame filtering performs.

---

# Client-to-Server Events

## `join_room`

Payload:

```text
string
```

Example:

```ts
socket.emit('join_room', `delivery:${deliveryId}`);
```

If the tenant rules allow it, the server joins the socket to the requested room
and tracks the membership. Only `delivery:<id>` and `fleet:<id>` rooms exist; see
[Multi-Tenant Isolation](#multi-tenant-isolation).

---

## `leave_room`

Payload:

```text
string
```

Example:

```ts
socket.emit('leave_room', `delivery:${deliveryId}`);
```

The socket leaves the room and membership tracking is updated.

---

## `driver_location_update`

Used by an authenticated driver to submit a live GPS update.

Payload:

```ts
interface DriverLocationUpdatePayload {
  deliveryId: string;
  lat: number;
  lng: number;
  capturedAt?: number;
}
```

Example:

```ts
socket.emit('driver_location_update', {
  deliveryId,
  lat: 6.5244,
  lng: 3.3792,
  capturedAt: Date.now(),
});
```

The handler requires:

```text
socket.data.userId
```

If the socket is unauthenticated, the server responds with:

```json
{
  "success": false,
  "error": "Authentication required"
}
```

---

## `location_sync`

Used after a driver reconnects to submit location points buffered while offline.

Payload:

```ts
interface LocationSyncPayload {
  updates: OfflineLocationPoint[];
}

interface OfflineLocationPoint {
  capturedAt: number;
  lat: number;
  lng: number;
  deliveryId?: string;
}
```

Example:

```ts
socket.emit('location_sync', {
  updates: [
    {
      capturedAt: 1727690000000,
      lat: 6.5244,
      lng: 3.3792,
      deliveryId,
    },
    {
      capturedAt: 1727690005000,
      lat: 6.5250,
      lng: 3.3800,
      deliveryId,
    },
  ],
});
```

The server delegates processing to `syncService.processBatch()`.

The configured batch limit is:

```text
SYNC_BATCH_SIZE_LIMIT
```

Default:

```text
500
```

The synchronization service processes the batch and returns per-item results.

---

## `pong`

Payload:

```ts
interface PongPayload {
  timestamp: number;
  latency?: number;
}
```

Example:

```ts
socket.emit('pong', {
  timestamp: Date.now(),
});
```

The socket service uses the event for application-level health tracking.

---

## `auth_refresh`

Used to replace the JWT during an existing connection.

Payload:

```ts
interface AuthRefreshPayload {
  token: string;
}
```

Example:

```ts
socket.emit('auth_refresh', {
  token: `Bearer ${newJwt}`,
});
```

The server verifies the token and retrieves the associated user.

Invalid or inactive users receive:

```json
{
  "success": false,
  "error": "Invalid or inactive token"
}
```

A successful refresh produces:

```json
{
  "success": true
}
```

---

## `refresh_token`

Legacy token refresh event.

Payload:

```ts
interface RefreshTokenPayload {
  token: string;
}
```

The connection handler accepts either:

```text
Bearer <jwt>
```

or the raw JWT.

Invalid tokens cause:

```text
auth_expired
disconnect
```

---

## `message_ack`

Acknowledges a queued server-to-client message.

Payload:

```text
messageId: string
```

Example:

```ts
socket.emit('message_ack', messageId);
```

The server verifies the socket has a `userId` and removes the corresponding queued message.

---

## `replay_request`

Sent after reconnecting to recover the delivery events missed while offline. See
[Reconnect Replay](#reconnect-replay) for the full protocol.

Payload:

```ts
interface ReplayRequestPayload {
  deliveryId: string;
  cursor?: string; // last cursor received for this delivery; omit to replay from the start
  limit?: number;  // page size, clamped to SOCKET_REPLAY_MAX_BATCH
}
```

The socket must be authenticated and must have re-joined `delivery:<deliveryId>`.

The server responds with exactly one `replay_batch` or `replay_error`.

---

# Server-to-Client Events

## `location:update`

Broadcast to subscribers of a delivery room.

Payload:

```ts
interface LocationBroadcastPayload {
  deliveryId: string;
  driverId: string;
  lat: number;
  lng: number;
  capturedAt: number;
  receivedAt: string;
}
```

Example:

```json
{
  "deliveryId": "66f123456789abcdef123456",
  "driverId": "66f987654321abcdef654321",
  "lat": 6.5244,
  "lng": 3.3792,
  "capturedAt": 1727690000000,
  "receivedAt": "2026-09-30T10:30:00.000Z"
}
```

Clients should listen with:

```ts
socket.on('location:update', (payload) => {
  console.log(payload);
});
```

Only clients in the relevant delivery room receive the delivery location broadcast.

---

## `location_update_ack`

Returned to the driver after a live location update.

Payload:

```ts
interface LocationUpdateAck {
  success: boolean;
  locationId?: string;
  error?: string;
  isDuplicate?: boolean;
  isStale?: boolean;
}
```

Example success:

```json
{
  "success": true,
  "locationId": "66fa..."
}
```

Duplicate:

```json
{
  "success": false,
  "isDuplicate": true
}
```

Stale:

```json
{
  "success": false,
  "isStale": true
}
```

---

## `location_sync_ack`

Returned after offline synchronization.

Payload:

```ts
interface LocationSyncAck {
  processedAt: string;
  received: number;
  saved: number;
  duplicates: number;
  failed: number;
  results: SyncItemResult[];
}
```

Each result is:

```ts
interface SyncItemResult {
  capturedAt: number;
  status: 'saved' | 'duplicate' | 'invalid' | 'error';
  reason?: string;
}
```

---

## `delivery_status_updated`

Pushed to the delivery's tenant whenever its status changes: participants in
`delivery:<deliveryId>` and operators in the owning fleet's `fleet:<fleetId>`
stream. Each frame is filtered per recipient (see
[Multi-Tenant Isolation](#multi-tenant-isolation)).

Payload:

```ts
interface DeliveryStatusUpdatedPayload {
  contractId?: string;
  deliveryId: string;
  status: string;
  event?: string;      // milestone name
  seq?: number;        // 1-based, gapless, per delivery
  occurredAt?: string;
  cursor?: string;     // opaque resume point for replay_request
}
```

There are two sources:

- **Recorded milestones** (status transitions made by the API) carry `event`,
  `seq`, `occurredAt` and `cursor`. They are part of the replayable log, so
  clients should persist the latest `cursor` per delivery.
- **Chain-confirmed status pushes** from the escrow indexer carry only
  `contractId`, `deliveryId` and `status`. They are not written to the
  milestone log, so they have no `seq` or `cursor` and cannot be recovered with
  `replay_request`. Apply them as they arrive. Don't use them to advance a
  replay cursor or for `seq`-based de-duplication.

---

## `replay_batch`

One page of missed events, oldest first. Each event has the same shape as
`delivery_status_updated` (without `contractId`) and carries its own `cursor`.

```ts
interface ReplayBatchPayload {
  deliveryId: string;
  events: DeliveryStatusUpdatedPayload[];
  nextCursor: string; // send this in the next replay_request
  hasMore: boolean;   // false once the client is caught up
}
```

---

## `replay_error`

Emitted instead of `replay_batch` when a request is refused. No events are sent.

```ts
interface ReplayErrorPayload {
  deliveryId?: string;
  code: ReplayErrorCode;
  message: string;
}
```

| Code | Meaning | Client action |
|---|---|---|
| `UNAUTHENTICATED` | Socket has no authenticated user | Reconnect with a valid JWT |
| `INVALID_REQUEST` | Missing/invalid `deliveryId` or `limit` | Fix the request |
| `NOT_SUBSCRIBED` | Socket has not joined `delivery:<id>` | `join_room` first |
| `CURSOR_MALFORMED` | Cursor is not a cursor | Resync |
| `CURSOR_INVALID_SIGNATURE` | Cursor was tampered with or forged | Resync |
| `CURSOR_SCOPE_MISMATCH` | Cursor belongs to another delivery | Use that delivery's cursor |
| `CURSOR_EXPIRED` | Cursor is older than `SOCKET_REPLAY_CURSOR_TTL_MS` | Resync |
| `CURSOR_AHEAD_OF_LOG` | Cursor points past the newest event | Resync |
| `HISTORY_GAP` | Missed events are no longer available | Resync |
| `INTERNAL` | Transient server failure | Retry the same request |

"Resync" means reloading the full log from `GET /api/v1/deliveries/:id/events`.

---

## `rate_limit_error`

Sent when a connection exceeds one of its budgets. See [Rate Limits](#rate-limits).

```ts
interface RateLimitErrorPayload {
  code: 'TOPIC_LIMIT_EXCEEDED' | 'MESSAGE_RATE_EXCEEDED' | 'BACKLOG_EXCEEDED';
  message: string;
  limit: number;
  event?: string;        // refused client event, or dropped server event
  room?: string;         // refused subscription (topic limit)
  retryAfterMs?: number; // when a message would next be accepted (message rate)
}
```

---

## `auth_expired`

Sent when periodic JWT validation determines that the socket's token is no longer valid.

Payload:

```ts
interface AuthExpiredPayload {
  message: string;
  gracePeriodMs: number;
}
```

Example:

```json
{
  "message": "Your session has expired. Please refresh your token.",
  "gracePeriodMs": 30000
}
```

---

## `auth_refresh_ack`

Acknowledges an `auth_refresh` request.

Payload:

```ts
interface AuthRefreshAckPayload {
  success: boolean;
  error?: string;
}
```

---

## `ping`

Application-level server heartbeat payload:

```ts
interface PingPayload {
  timestamp: number;
}
```

Socket.IO also provides its transport-level heartbeat independently.

---

# Token Expiry and Grace Period

The server periodically validates authenticated socket tokens.

Configuration:

```text
SOCKET_TOKEN_CHECK_INTERVAL_MS
SOCKET_TOKEN_GRACE_PERIOD_MS
```

Default values:

```text
SOCKET_TOKEN_CHECK_INTERVAL_MS = 60000
SOCKET_TOKEN_GRACE_PERIOD_MS = 30000
```

Flow:

```text
Connected
   |
   v
Periodic JWT validation
   |
   +---- valid ----> continue
   |
   +---- invalid/expired
              |
              v
        emit auth_expired
              |
              v
       start grace timer
              |
       +------+------+
       |             |
       v             v
auth_refresh     grace expires
       |             |
       v             v
clear timer       disconnect
continue
```

A successful `auth_refresh` clears the grace timer.

---

# Offline Synchronization

The offline flow is:

```text
Driver loses connectivity
        |
        v
Client buffers GPS points
        |
        v
Connection restored
        |
        v
location_sync
        |
        v
syncService.processBatch()
        |
        +---- saved
        +---- duplicate
        +---- invalid
        +---- error
        |
        v
location_sync_ack
```

The configured maximum batch size is:

```text
SYNC_BATCH_SIZE_LIMIT
```

Default:

```text
500
```

Location synchronization returns a per-item result so mobile clients can reconcile saved, duplicate, invalid, and failed points.

---

# Message Queue and ACK Semantics

`src/sockets/messageQueue.ts` stores queued messages per user.

A queued message contains:

```ts
interface QueuedSocketMessage<T = unknown> {
  id: string;
  userId: string;
  event: string;
  payload: T;
  queuedAt: number;
  updatedAt: number;
  ackRequired: boolean;
  retries: number;
  ackTimeoutMs: number;
}
```

Default ACK timeout:

```text
SOCKET_MESSAGE_ACK_TIMEOUT_MS
```

Default:

```text
15000 ms
```

A queued message is removed when the client acknowledges it with a non-null/non-undefined acknowledgement.

---

# Admin Live Channel

Implementation: `src/sockets/adminChannel.ts` (relay) and
`src/services/indexerTelemetryService.ts` (metric updates).

Admins can watch indexer health live instead of polling the monitor
endpoints:

```ts
socket.emit('join_room', 'admin:indexer');
socket.on('indexer_lag', (frame) => {});
socket.on('indexer_processed', (frame) => {});
socket.on('indexer_error', (frame) => {});
```

## Access

- **Role check at join.** Each join re-reads the user's role and status from
  the database. Only active `admin` accounts are admitted, so an admin who was
  demoted or suspended is refused right away.
- **Audit.** Every join attempt with a known user is written to the audit log
  (`socket.admin_channel.access`, with `outcome` `granted` or `denied`). If the
  audit entry for a grant cannot be written, the join is refused.
- **Refusals.** A refused join emits `chat_error` (`event: 'join_room'`) and
  logs a warning.
- **Per-frame check.** Each frame re-checks the recipient's connect-time admin
  context. A socket that got into the room any other way receives nothing and
  is removed.
- **Limits.** The room counts toward the topic budget, and frames respect the
  per-connection backlog cap.

## Cadence

The channel has no timer. The event poller and the lag monitor publish to the
telemetry hub when a metric actually changes, and each change becomes one frame:

| Frame | Published when |
|---|---|
| `indexer_lag` (`source: 'poller'`) | A poll cycle reads the network head. The lag is how far the checkpoint trailed it. |
| `indexer_lag` (`source: 'monitor'`) | The periodic lag check compares the DB checkpoint with the RPC head |
| `indexer_processed` | A poll cycle that fetched events completes |
| `indexer_error` | A poll cycle fails, a handler fails, ingestion is paused (ABI mismatch), or a lag check fails |

A newly joined admin immediately receives the latest `indexer_lag` and
`indexer_processed` frames, if any have been published.

## Payloads

Every frame carries a versioned envelope. `version` changes only on a breaking
payload change. `seq` increases by one per frame on the channel, so a gap means
frames were dropped.

```ts
interface AdminFrameEnvelope {
  version: 1;
  seq: number;
  network: string;
  observedAt: string; // when the metric changed
}

interface IndexerLagFrame extends AdminFrameEnvelope {
  source: 'poller' | 'monitor';
  processedLedger: number;
  networkLedger: number;
  lagLedgers: number;
  thresholdLedgers: number; // INDEXER_LAG_ALERT_THRESHOLD
  breached: boolean;
}

interface IndexerProcessedFrame extends AdminFrameEnvelope {
  fromLedger: number;
  toLedger: number; // checkpoint after the cycle
  fetched: number;
  processed: number;
  duplicates: number;
  failed: number;
  totals: { processed: Record<string, number>; failed: Record<string, number> };
}

interface IndexerErrorFrame extends AdminFrameEnvelope {
  kind: 'cycle_failed' | 'handler_failed' | 'ingestion_paused' | 'lag_check_failed';
  message: string; // truncated to 500 characters
  eventType?: string;
  ledger?: number;
  transactionHash?: string;
  ingestionErrorsTotal: number;
}
```

The `totals` and `ingestionErrorsTotal` fields use the same counters as the
`indexer_*` Prometheus metrics on `/metrics`.

---

# Rate Limits

Implementation: `src/sockets/rateLimit.ts`.

Each connection has three budgets. All of them are set in the environment and
validated at startup.

| Limit | Setting (default) | Enforced | On violation |
|---|---|---|---|
| Topics | `SOCKET_MAX_TOPICS_PER_CONNECTION` (50) | `join_room`, and fleet streams joined automatically at connect | The join is refused |
| Message rate | `SOCKET_MAX_MESSAGES_PER_SECOND` (20) with burst `SOCKET_MESSAGE_BURST` (40) | Every client→server packet, before any handler runs | The packet is dropped, and no handler or ack runs |
| Backlog | `SOCKET_MAX_BACKLOG` (1000) | Each tenant-filtered event frame (`delivery_status_updated`, `handoff_event`, chat) | The frame is dropped for that connection |

- **Topics** counts the `delivery:`/`fleet:` rooms a connection has joined.
  Joining a room the connection is already in costs nothing, and leaving a room
  frees its slot.
- **Message rate** is a token bucket. It refills at the sustained rate and holds
  at most the burst. Heartbeat `pong` messages are never metered.
- **Backlog** is the number of frames queued for the connection but not yet
  written to its transport. Delivery events dropped this way can be recovered
  with `replay_request`.

Every violation is logged and counted. The client receives a typed
`rate_limit_error` for every refused subscription. For message-rate and backlog
violations, it receives one error when a violation streak starts, rather than
one per dropped message, so a flooding client cannot amplify its own traffic.

Aggregate counts are reported in the `rateLimits` field of
`GET /api/v1/socket-metrics`:

```json
{
  "rateLimits": {
    "violations": { "TOPIC_LIMIT_EXCEEDED": 0, "MESSAGE_RATE_EXCEEDED": 3, "BACKLOG_EXCEEDED": 0 },
    "exemptionsGranted": 1
  }
}
```

## Service-account exemptions

User ids listed in `SOCKET_RATE_LIMIT_EXEMPT_USER_IDS` (comma-separated) are
exempt from all three budgets. The exemption only takes effect after the
connection's tenant context has been resolved from the database, so the
account must exist and be active. Being an admin does not by itself exempt a
user. Each exemption is logged and counted in `exemptionsGranted`.

---

# Reconnect Replay

Delivery milestones are stored in an append-only log with a gapless `seq` per
delivery. Each live `delivery_status_updated` raised for a recorded milestone
carries a signed `cursor` marking the position of that event in the log. After a
disconnect, a client sends its last cursor to receive exactly the milestones it
missed, in order, with no duplicates and no gaps. Chain-confirmed status pushes
from the indexer are outside this log and are not replayed (see
[`delivery_status_updated`](#delivery_status_updated)).

```text
Connection restored
        |
        v
join_room delivery:<id>          (start buffering live events)
        |
        v
replay_request { cursor }
        |
        v
replay_batch ---- hasMore=true ---> replay_request { cursor: nextCursor }
        |
   hasMore=false
        |
        v
apply buffered live events with seq > last replayed seq
```

Rejoin the room before replaying. Otherwise, events published during catch-up
are lost. Live events that arrive while replay is still paging may appear in a
later page too, so drop any buffered event whose `seq` you have already applied.

Cursors are HMAC-signed and bound to a single delivery. They expire after
`SOCKET_REPLAY_CURSOR_TTL_MS` (default 24h). Every `replay_batch` returns a
fresh `nextCursor`, even an empty one.

Pages contain at most `SOCKET_REPLAY_MAX_BATCH` events (default 100).

---

# Client Location Streaming Example

```ts
import { io } from 'socket.io-client';

const socket = io(API_URL, {
  auth: {
    token: `Bearer ${jwt}`,
  },
});

socket.on('connect', () => {
  socket.emit('join_room', `delivery:${deliveryId}`);
});

socket.emit('driver_location_update', {
  deliveryId,
  lat: 6.5244,
  lng: 3.3792,
  capturedAt: Date.now(),
});

socket.on('location_update_ack', (ack) => {
  if (!ack.success) {
    console.error('Location update failed:', ack.error);
  }
});

socket.on('location:update', (location) => {
  console.log('Driver location:', location);
});

socket.on('auth_expired', (payload) => {
  refreshJwt().then((newToken) => {
    socket.emit('auth_refresh', {
      token: `Bearer ${newToken}`,
    });
  });
});

socket.on('auth_refresh_ack', (ack) => {
  if (!ack.success) {
    console.error('Socket token refresh failed:', ack.error);
  }
});
```

---

# On-Chain Contract Event Feed

Soroban contract events decoded by the indexer are streamed in real time using versioned, Zod-validated payloads (`src/sockets/eventContracts.ts`).

### Event Names

- `contract_event` — initial emission when a decoded contract event is ingested
- `contract_event_updated` — emitted when an event's confirmation count or verdict (`pending` → `confirmed`) changes

### Scoping & Rooms

- Delivery-scoped events are emitted to `delivery:<deliveryId>` and `admin:events`.
- Global/non-delivery events are emitted to `admin:events`.
- Joining `delivery:<deliveryId>` requires the authenticated user to be a delivery participant (`sender`, `recipient`, `userId`), assigned driver (`driverId`), fleet member/owner, or `admin`.
- Joining `admin:events` requires `role === 'admin'`.

### `contract_event` Payload (v1)

```ts
{
  version: 1,
  eventId: string,        // stable hash for client deduplication
  family: 'escrow' | 'delivery' | 'dispute' | 'reputation',
  eventName: string,      // e.g. 'escrow_funded', 'delivery_status_updated', 'dispute_opened', 'reputation_increased'
  deliveryId?: string,
  fleetId?: string,
  driverAddress?: string,
  occurredAt: string,     // ISO-8601 timestamp
  proof: {
    ledger: number,
    txHash: string,
    contractId?: string,
    timestamp?: number,
  },
  confirmation: {
    confirmations: number,
    requiredConfirmations: number,
    verdict: 'pending' | 'confirmed',
  },
  payload: Record<string, unknown>,
}
```

### `contract_event_updated` Payload (v1)

```ts
{
  version: 1,
  eventId: string,
  family: 'escrow' | 'delivery' | 'dispute' | 'reputation',
  eventName: string,
  deliveryId?: string,
  proof: { ledger: number, txHash: string, contractId?: string, timestamp?: number },
  confirmation: {
    confirmations: number,
    requiredConfirmations: number,
    verdict: 'pending' | 'confirmed',
  },
  updatedAt: string,
}
```

---

# Source of Truth

```text
src/sockets/connectionHandler.ts
src/sockets/deliveryRooms.ts
src/sockets/eventContracts.ts
src/sockets/socket.types.ts
src/sockets/locationHandler.ts
src/sockets/syncHandler.ts
src/sockets/socket.service.ts
src/sockets/sync.service.ts
src/sockets/multiTenancy.ts
src/sockets/adminChannel.ts
src/services/indexerTelemetryService.ts
src/sockets/rateLimit.ts
src/sockets/replayHandler.ts
src/sockets/replay.service.ts
src/utils/replayCursor.ts
src/sockets/messageQueue.ts
src/services/eventFeedService.ts
src/config/env.ts
```
