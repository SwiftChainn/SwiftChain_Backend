# SwiftChain Backend — Technical Architecture

## System Boundaries
SwiftChain operates as a three-tier platform:
1. **Frontend (SwiftChain_Frontend):** Next.js App Router — UI, client-side state, wallet (Freighter) signing.
2. **Backend (This Repository):** Node.js/Express monolith — business logic, off-chain state (MongoDB), JWT auth, WebSockets, and the bridge to Stellar/Soroban.
3. **Blockchain (SwiftChain_SmartContract):** Stellar Soroban contracts (Escrow, Delivery, Dispute, Identity/Reputation, Fleet, Settlement) with state read via Soroban RPC.

The Backend is the single source of truth for off-chain data and the only
component that talks to the blockchain (except Freighter signing envelopes that
are returned to the backend for broadcast).

## Layer Architecture
Strict dependency direction: transport → controller → service → repository → model.
Database access only through the repository layer; no service imports another
service's internals directly (all wiring via the Awilix DI container).

```
┌─────────────────────────────────────────────────────────────────┐
│                    SwiftChain Backend                           │
│  ┌──────────────┐   ┌──────────────┐   ┌──────────────────┐    │
│  │  HTTP/REST   │   │  Socket.IO   │   │  Background Jobs │    │
│  │  (Express)   │   │  (WS/Poll)   │   │  (node-cron)     │    │
│  └──────┬───────┘   └──────┬───────┘   └────────┬─────────┘    │
│  ┌──────▼───────────────────▼────────────────────▼─────────┐  │
│  │              Controllers / Socket Handlers               │  │
│  └──────────────────────────┬───────────────────────────────┘  │
│  ┌──────────────────────────▼──────────────────────────────┐  │
│  │                     Services Layer                      │  │
│  └──────────────────────────┬──────────────────────────────┘  │
│  ┌──────────────────────────▼──────────────────────────────┐  │
│  │                  Repositories Layer                     │  │
│  └──────────────────────────┬──────────────────────────────┘  │
│  ┌──────────────────────────▼──────────────────────────────┐  │
│  │            MongoDB via Mongoose Models                  │  │
│  └─────────────────────────────────────────────────────────┘  │
│  ┌─────────────────────────────────────────────────────────┐  │
│  │  External: Stellar/Soroban RPC │ Redis │ S3/Cloudinary  │  │
│  │           FCM/Push │ Google Maps │ Webhooks             │  │
│  └─────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
```

## Key Modules

### Auth & Security
- `src/middleware/authenticate.ts` — canonical JWT verification middleware
  (the duplicate `auth.ts` / `authMiddleware.ts` were consolidated into it)
- `src/middleware/requireRole.ts` — RBAC (admin, fleet, driver, user)
- `src/middleware/requireFeature.ts` — feature-flag gating
- `src/middleware/validate.ts` — Zod request validation
- `src/middlewares/rateLimiter.ts` — rate limiting; `src/middlewares/idempotency.ts` — idempotency keys
- Auth model: JWT + refresh tokens (HttpOnly cookies) + 2FA, PII masking

### Blockchain / Indexer
- `src/services/providers/sorobanRpcClient.ts` + `failoverSorobanRpcClient.ts` —
  RPC client with retry/backoff and multi-endpoint failover
- `src/services/eventPoller.ts` — continuous Soroban event ingestion: reads
  `IndexerStatus` checkpoint, pages `getEvents`, persists to `EventLog`
  (deduped on `{transactionHash, eventType}`), dispatches to handlers,
  advances checkpoint; failure does not block the checkpoint
- `src/indexer/` — event handlers: `escrowHandlers`, `deliveryHandlers`,
  `disputeHandlers`, `reputationHandlers`
- `src/utils/xdrParser.ts` — XDR decoding + unit tests
- `src/utils/eventHash.ts` — event hashing for dedup; `src/utils/indexerLog.ts`
- `src/services/contractAbiService.ts` — ABI/interface version negotiation
- `src/services/escrowTransactionBuilder.ts` — XDR transaction building for escrow

### Escrow / Dispute
- `src/models/Escrow.ts`, `src/services/escrow.service.ts`,
  `src/controllers/escrow.controller.ts` — fund/sync/release with Redlock +
  idempotency; `src/services/escrowMonitorService.ts` — expiry flagging
- `src/services/disputeService.ts` + `src/controllers/disputeController.ts`
- `src/services/escrowIndexerService.ts` — terminal guards + idempotent sync

### Real-time (Socket.IO)
- `src/sockets/` — `connectionHandler`, `locationHandler`, `syncHandler`,
  `messageQueue` (offline queue), `socket.service.ts`, `socket.types.ts`
- Rooms: delivery-scoped chat + location broadcast; on-chain event feeds are
  a Phase 3 Milestone 4 work item (not yet implemented)

### Deliveries / Fleet / Reputation
- `src/controllers/delivery.controller.ts` (canonical; legacy duplicates removed),
  `src/services/delivery.service.ts`
- `src/services/fleetService.ts`, `driverService.ts`, `driverRatingService.ts`,
  `driverEarningsService.ts`, `poolingService.ts`, `pricingService.ts`,
  `routingService.ts` (Google Maps + Haversine fallback), `assignmentService.ts`
- `src/services/proofOfDeliveryService.ts` — PoD upload/retrieval
- `src/services/currencyService.ts` — asset validation (XLM, USDC, native token)
  — **escrow lock ABI is currently XLM-only**

### Admin / Observability
- `src/services/adminService.ts`, `adminContractService.ts`,
  `adminDriverSearchService.ts`, `dashboardService.ts`, `auditService.ts`
- `src/services/metricsService.ts` + `prometheusMetricsService.ts` — Prometheus
  `/metrics`; `src/services/healthService.ts`
- `src/services/eventLogService.ts` + retry job; `src/services/webhookService.ts` + retry job
- `src/services/notificationService.ts` (FCM), `src/services/storage.service.ts` (local/S3)
- `src/services/eventArchiveService.ts`, `eventCorrelationService.ts`

### Dependency Injection
- `src/di/container.ts` (Awilix), `src/di/tokens.ts`, `src/di/index.ts` —
  all singletons bootstrapped at startup and injected into controllers/services

## Request Lifecycle (example: escrow release)
1. Client → `POST /api/v1/escrow/release` with `Idempotency-Key`
2. `requireIdempotencyKey` middleware → `idempotency` middleware (NXP/replay guard)
3. `authenticate` → `requireRole` → controller (`escrowController`)
4. Service (`escrow.service.ts`) acquires Redis Redlock, builds XDR via
   `escrowTransactionBuilder`, submits, records terminal state
5. Repository layer persists; response wrapped via `responseWrapper`
6. Indexer/event side effects (EventLog, webhooks, notifications)

## Deprecated / Legacy (do not extend)
- `src/middlewares/authMiddleware.ts` (pre-consolidation) — kept only for
  compatibility during migration; new code must use `src/middleware/authenticate.ts`
- `src/server.ts.backup` — stale backup file
- Several duplicate route files (e.g. old `deliveries.ts` vs `delivery.routes.ts`)
  that existed before the batch-02 consolidation

## Domain Glossary
- **Escrow** — on-chain lock of funds tied to a delivery; terminal states funded/released/refunded/expired
- **Handoff** — QR-code-based package handover between driver and recipient
- **Indexer** — background service ingesting Soroban events into off-chain EventLog
- **EventLog** — deduped store of processed on-chain events with retry/backoff
- **Fleet** — enterprise operator managing drivers and deliveries
- **PoD (Proof of Delivery)** — uploads/photos asserting delivery completion
