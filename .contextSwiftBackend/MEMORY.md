# SwiftChain Backend — Project Memory

## Project Overview
- **Purpose:** SwiftChain is a Blockchain-Powered Logistics & Escrow Delivery
  Platform. The Backend connects customers, independent drivers, and logistics
  operators; it is the trusted off-chain hub and the bridge to Stellar Soroban.
- **Business/Domain Goal:** Solve lack of trust between senders and drivers,
  lower high fees, improve cross-border settlements, and empower independent
  drivers and SMEs (African markets, cross-border merchants).

## Tech Stack
- **Language/Runtime:** Node.js + Express, TypeScript (strict)
- **Databases:** MongoDB (Mongoose), Redis (cache, Redlock, rate limits)
- **Blockchain:** Stellar Soroban RPC (`@stellar/stellar-sdk`), XDR parsing
- **Real-time:** Socket.IO (location, chat, delivery events)
- **Validation/DI:** Zod, Awilix
- **Logging/Metrics:** Pino/Winston, Prometheus (`/metrics`)
- **Push:** Firebase Cloud Messaging (FCM)
- **Storage:** Local filesystem / S3 (Cloudinary-compatible pattern)
- **Testing:** Jest, Supertest, Stryker (mutation), k6/Artillery (load)
- **CI/CD:** GitHub Actions (lint, typecheck, build, test, coverage, malware scan)

## Repositories Relationship
- **SwiftChain_Frontend** (Next.js): UI; calls backend REST + WebSocket;
  Freighter wallet only signs envelopes returned by the backend.
- **SwiftChain_SmartContract** (Rust/Soroban): on-chain Escrow, Delivery,
  Dispute, Identity/Reputation, Fleet, Settlement contracts.
- **This repo (SwiftChain_Backend):** orchestrates both; single source of truth
  for off-chain state.

## Current Implementation Status
- **Completed:** Phase 1 (MVP: auth, deliveries, sockets, admin) and Phase 2
  (escrow + indexer + dispute + fleet + reputation + hardening + docs + testing).
- **Partially completed (Phase 3):** Soroban RPC failover, event poller with
  checkpoints/dedup, indexer handlers, contract ABI negotiation, QR v1 handoff —
  all present. On-chain escrow **verification**, contract-linked **QR v2**,
  on-chain handoff completion gating, and **WebSocket on-chain event feeds**
  are filed but not implemented.
- **Missing/Not started:** Phase 4 (DEX settlement, multi-currency escrow,
  decentralized reputation, fleet analytics, PWA, Redis pub/sub sockets) and
  Phase 5 (audit, mainnet, multisig, secret management).

## Issue Batches (scripts/initialize)
| File | Count | Focus |
|---|---|---|
| `create-backend-issues.py` | 60 | Phase 1 & 2 build-out (project setup → indexer → escrow → fleet/reputation) |
| `create-backend01-issues.py` | 50 | Robustness: auth hardening, sockets, escrow/dispute, pooling, webhooks, DLQ, docs |
| `create-backend-issues02.py` | 70 | Docs + bug fixes + refactors + testing + enhancements (consolidation) |
| `create-backend-issues03.py` | 21 | Docs (API references, runbooks, security, environment matrix) |
| `create-backend-issues04.py` | 102 | **Phase 3** — 4 milestones (Soroban interaction, escrow verification, QR handoff, WS event feeds) |

## Architecture (in brief)
Strict layering: transport → controller → service → repository → model; Awilix
DI wires all singletons. Socket.IO handles location/chat/milestone events.
Background cron jobs: escrow expiry monitor, auto-assignment, driver rating,
event-log retry, webhook retry. Indexer ingests Soroban events into `EventLog`
with ledger checkpoints and dedup.

## Key Conventions
- API versioned under `/api/v1/`.
- Response envelope via `responseWrapper` (`sendSuccess`/`sendError`).
- Canonical middlewares: `authenticate.ts`, `requireRole.ts`, `validate.ts`,
  `requireFeature.ts` (legacy `authMiddleware.ts` etc. must not be reused).
- Errors: `AppError` + global error handler.
- Tests: `*.test.ts`; coverage gates in CI; Stryker for mutation testing.
- Branches: `feat/`, `enhance/`, `fix/`, `test/`, `docs/`, `refactor/`.

## Known Technical Debt
- Escrow lock ABI is XLM-only (`currencyService.assertLockContractAsset`).
- `src/server.ts.backup` is a stale backup file.
- `eventPoller.ts` is functional but marked as a former stub — keep tests aligned
  with the real polling loop.
- Old duplicate route files existed pre-consolidation; the route-mount smoke test
  guards against regressions.

## Security Notes
- Malware-scan CI (`pull_request_target`) + CODEOWNERS protect against the 2026
  open-source malware campaign (auto-run via trusted workspaces, npm lifecycle
  scripts, dropped font/binary files). Do not weaken these gates.
- Secrets live only in `.env`; never commit. Production secret management is a
  Phase 5 checklist item.
