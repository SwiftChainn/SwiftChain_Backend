# SwiftChain Backend — Roadmap & Milestones

> **Verified against the local codebase** (as of 2026-12-10):
> **303 backend issues filed** across the `scripts/initialize` batches
> (`create-backend-issues.py` = 60, `create-backend01-issues.py` = 50,
> `create-backend-issues02.py` = 70, `create-backend-issues03.py` = 21,
> `create-backend-issues04.py` = 102).
>
> ⚠️ **Important:** Not every filed issue is fully solved. Issues *have been
> created* for the work below, but implementation is partial in several Phase 3
> areas. This document marks each item as **✅ implemented** / **🚧 partial** /
> **📝 filed only (not started)**.

## Current Milestone Progress

**Phase 1 and Phase 2 are COMPLETE** (implemented, tested, and covered by closed
issues in the remote repo). The active work is **Phase 3: Smart Contract
Integration** — 102 issues filed across 4 milestones, with the underlying
infrastructure (Soroban RPC, event poller, indexer handlers, escrow service)
already in place but the on-chain verification, contract-linked QR handoff, and
WebSocket event-feed layers still **partially or not yet implemented**.

## Completed Milestones

### Phase 1: MVP (Project Setup, Auth, Delivery, Real-time Tracking) — ✅ COMPLETE
_Source batch: `create-backend-issues.py` (issues #1–#27)._

- [x] Node.js/Express + TypeScript project bootstrap, ESLint/Prettier/Husky
- [x] MongoDB/Mongoose connection with pooling; env validation via Zod
- [x] Global error handling, custom error classes, request/app logging (Pino/Winston)
- [x] CORS + Helmet security headers; rate limiting; Zod request validation
- [x] User schema, register/login, JWT issuance, auth middleware, wallet-link API
- [x] Delivery schema, create/fetch/fetch-one, driver assignment, status updates,
      soft delete + archived status, QR handoff generation, distance/ETA endpoint
- [x] Socket.IO server with JWT auth, driver location broadcast, health checks,
      disconnect cleanup, offline sync/catch-up

### Phase 2: Escrow, Blockchain Indexer, Logistics Expansion & Hardening — ✅ COMPLETE
_Source batches: `create-backend-issues.py` (issues #28–#60), `create-backend01-issues.py` (50), `create-backend-issues02.py` (70), `create-backend-issues03.py` (21)._

- [x] Stellar SDK + Soroban RPC client with retries/backoff, circuit breaker,
      and multi-endpoint failover (`failoverSorobanRpcClient`)
- [x] EventLog schema, Soroban event poller (`eventPoller.ts`) with ledger
      checkpoints, batching, dedup, indexer-lag alerting
- [x] Indexer handlers for `escrow_funded/released/refunded`, `delivery_*`,
      `dispute_*`, `reputation_*` events; XDR parser + unit tests
- [x] Escrow schema/service, fund/sync/release API (with Redlock distributed
      locking + idempotency), expiry monitor cron, admin flagged-escrow endpoints
- [x] Dispute schema/flow: open dispute, evidence upload, resolution, DLQ for
      failed releases
- [x] Fleet management: schema, create, driver invitations, metrics
- [x] Driver profile & reputation: tiers, leaderboard, ratings, earnings ledger,
      penalty system
- [x] Delivery pooling algorithm, dynamic delivery-fee engine, multi-currency
      asset validation (XLM/USDC/native), driver proximity assignment
- [x] Webhook dispatch system (HMAC, retries, backoff, versioning), push
      notifications (FCM), bulk CSV upload, profile-picture upload (local/S3)
- [x] Robustness: repository pattern, DI container (Awilix), unified
      auth/validation middlewares, audit log, refresh tokens + HttpOnly cookies,
      2FA, idempotency keys, graceful shutdown, PII masking, UTC normalization
- [x] Docs: 70+ documentation issues (batch 02/03) — architecture, auth/security,
      escrow/webhook/socket/Stellar references, runbooks, schema, deployment, CI/CD
- [x] Testing: unit + integration + E2E (incl. Soroban standalone, indexer
      chaos/recovery, socket load), mutation testing (Stryker), coverage gates

## In-Progress Milestones

### Phase 3: Smart Contract Integration — 🚧 IN PROGRESS (102 issues filed)
_Source batch: `create-backend-issues04.py` (Milestones 1–4)._

**Milestone 1 — Soroban Smart Contract Interaction (26 issues)**
- [x] Soroban network abstraction layer (mainnet/testnet/standalone) — **partial** (RPC failover exists; registry/network switch still open)
- [x] Contract ABI/interface version negotiation (`contractAbiService.ts`) — **implemented**
- [x] Soroban event poller, batch ingestion, configurable poll interval — **implemented**
- [x] Event-hash deduplication, event correlation, structured indexer logs — **implemented**
- [x] RPC multi-endpoint failover with health-based selection — **implemented**
- [x] Escrow transaction builder (fund/release/refund) — **partial**
- [ ] Contract address registry, contract state reader, fee/gas estimation helpers
- [ ] Event cold-storage archiving beyond EventLog retention
- [ ] Admin contract deploy/initialize endpoint (feature-flagged)
- [ ] Testing: E2E standalone lifecycle suite, chaos, XDR fuzz, 50k+ soak, restart recovery, re-delivery idempotency, revert integrity — **partial** (some E2E tests exist)

**Milestone 2 — On-chain Escrow Verification (25 issues)**
- [ ] Escrow verification endpoint with on-chain proof payload — **📝 filed only** (current API only has fund/sync/release/status, no proof endpoint)
- [ ] Off-chain/on-chain escrow reconciliation job — **📝 filed only**
- [ ] Signed escrow status attestation (digest + signature) — **📝 filed only**
- [ ] Escrow activity timeline API, bulk verification, proof export (JSON/PDF), public proof page
- [ ] Multi-asset escrow verification (native + issued assets)
- [ ] Dispute escalation with on-chain evidence hash reference
- [ ] Socket + push notifications on on-chain escrow events; merchant webhooks
- [ ] Testing: reconciliation, drift detection, RPC-lag behavior, funding-window lapse → cancel → refund

**Milestone 3 — Delivery Proof Verification / QR Handoff (26 issues)**
- [x] QR handoff token (v1 HMAC: `qrToken.ts`) — **implemented**
- [ ] Contract-linked QR handoff token (v2: contract address, network prefix) — **📝 filed only**
- [ ] On-chain handoff verification on recipient scan — **📝 filed only**
- [ ] Backend-orchestrated on-chain completion submission on successful handoff — **📝 filed only**
- [ ] Link proof-of-delivery uploads to contract attestation (photo hash on-chain) — **📝 filed only**
- [ ] QR lifecycle states (issued/verified/expired/reused), anti-replay nonce, expiry policy
- [ ] Delivery completion gating on verified on-chain proof
- [ ] Handoff verification status API, audit trail, health metrics for admins
- [ ] Testing: E2E QR scan → attestation → release, replay/stale-token rejection, concurrency/load

**Milestone 4 — Blockchain Event Listeners / WebSocket Feeds (25 issues)**
- [x] Socket.IO delivery-status events carrying `contractId` — **implemented (off-chain milestones)**
- [ ] Live Soroban contract-event feed over WebSocket — **📝 filed only**
- [ ] Per-delivery socket rooms for on-chain event fan-out — **📝 filed only**
- [ ] Topic-based subscribe/unsubscribe, cursor-based replay, snapshot + live replay
- [ ] Backpressure handling, slow-consumer budgets, graceful drain, per-topic lag metrics
- [ ] Fleet-scoped multi-tenant isolation, fine-grained auth scopes for subscription tokens
- [ ] Testing: payload conformance, reconnect replay, 10k concurrent consumers, RPC-outage recovery, dedup across WS/webhook

## Pending Milestones (no issues filed yet)

### Phase 4: Cross-Border Settlement & Decentralized Reputation — 📝 NOT STARTED
- [ ] Stellar DEX / settlement integration: driver payout preference, swap routing
      (mirrors `SwiftChain-SmartContract` Phase 3 `settlement_contract`)
- [ ] Multi-currency escrow funding (currently the lock ABI only supports XLM)
- [ ] Decentralized reputation system (driver/customer ratings stored on-chain)
- [ ] Advanced fleet analytics & admin dashboards (ROI, vehicle health, driver performance)
- [ ] Mobile PWA support for low-connectivity drivers (service workers, offline-first API)
- [ ] Horizontal scaling: Redis pub/sub for multi-instance Socket.IO, state archival restore

### Phase 5: Production Launch & Security — 📝 NOT STARTED
- [ ] Comprehensive security audit of backend + smart-contract integration
- [ ] Mainnet deployment; sync with production frontend and deployed contracts
- [ ] Admin keys secured via multisig; production `.env` secret management in CI/CD
- [ ] Malware-scan PR gate (implemented in CI — `.github/workflows/pr-malware-scan.yml`) — **✅ done, already added**
- [ ] Load/soak verification at production scale; incident runbooks & on-call

## Future Scaling Considerations
- **Indexer Throughput:** the Node.js indexer must keep up with the Soroban event
  stream at scale (batching, checkpointing, and lag alerting exist; soak tests
  still pending from Phase 3 Milestone 1).
- **WebSocket Fan-out:** per-delivery rooms and topic subscriptions are needed
  before live on-chain event feeds can scale to many concurrent consumers.
- **State Archival:** Soroban archives old state; an off-chain restore/archive
  strategy for historical disputes is still open (Phase 3 Milestone 1).
- **Multi-Currency:** escrow lock is XLM-only today; asset-agnostic funding is a
  Phase 4 prerequisite for cross-border settlement.
- **Horizontal Scaling:** Redis pub/sub is required for multiple Socket.IO
  instances; current socket layer is single-instance.

## Recommended Implementation Order
1. **Finish Phase 3 Milestone 1** (registry, state reader, archiving, admin deploy) —
   the verification layers below depend on these primitives.
2. **Implement Milestone 2 (escrow verification + reconciliation + attestation)**
   — this is the highest-value, frontend-visible capability.
3. **Implement Milestone 3 (contract-linked QR v2 + on-chain handoff + completion
   gating)** — the QR v1 HMAC path already works; upgrade it to the contract link.
4. **Implement Milestone 4 (WebSocket on-chain event feeds)** — depends on
   Milestone 1 polling robustness and per-delivery room design.
5. **File Phase 4 issue set** (DEX settlement, multi-currency escrow,
   decentralized reputation, fleet analytics, PWA).
6. **E2E cross-contract integration tests** across escrow, delivery, dispute, and
   settlement contracts in one environment.
7. **Testnet beta → security audit → mainnet** (Phase 5).

## Production-Readiness Checklist
- [ ] On-chain escrow verification + reconciliation endpoints live and tested
- [ ] Contract-linked QR handoff with anti-replay and lifecycle states
- [ ] WebSocket on-chain event feeds with replay and backpressure
- [ ] Smart-contract integration audited (backend + contracts)
- [ ] Admin keys via multisig; production `.env` secured in CI/CD
- [ ] Malware-scan PR gate + CODEOWNERS on dangerous paths (`.vscode/`,
      `.devcontainer/`, `package.json` lifecycle scripts, binaries)
- [ ] Indexer soak-tested at high throughput; lag alerting verified
- [ ] Multi-instance Socket.IO via Redis pub/sub
- [ ] Incident runbooks and on-call rotation documented
