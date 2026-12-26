#!/usr/bin/env python3

import os
import sys
import json
import time
import ssl
import urllib.request
import urllib.error

# ── Configuration ──────────────────────────────────────────────────────────────
TOKEN   = os.environ.get("GITHUB_TOKEN")
REPO    = "SwiftChainn/SwiftChain_Backend"
API_URL = f"https://api.github.com/repos/{REPO}/issues"

# ── Pre-flight Check ───────────────────────────────────────────────────────────
if not TOKEN:
    print("❌ ERROR: GITHUB_TOKEN environment variable not set.")
    print("   Run: export GITHUB_TOKEN='your-github-token'")
    sys.exit(1)

print("✅ Pre-flight checks passed.")
print(f"📦 Target Repo  : https://github.com/{REPO}")
print(f"🔗 Issues URL   : https://github.com/{REPO}/issues")
print("🚀 Starting issue creation...\n")

ctx = ssl.create_default_context()
ctx.check_hostname = False
ctx.verify_mode    = ssl.CERT_NONE

ISSUE_TEMPLATE = """## 📁 Implementation Directory
`{directory}`

## 🎯 Goal
{goal}

## 📝 Description
{description}

## 📋 Requirements
{requirements}

## 🔧 Technical Scope
- Node.js / Express
- TypeScript
- MongoDB / Mongoose
- Stellar Soroban RPC

## 🌿 Branch
```bash
git checkout -b {branch}
```

## ✅ Acceptance Criteria
- [ ] **Strict Layered Architecture (Non-Negotiable):** Implement using the Controller -> Service -> Model pattern.
- [ ] **Data Source:** Response data must be retrieved from the database. No Inline Mock Objects or Hardcoded Values usage for integration.
- [ ] **Environment:** Contributors must use the requested `.env` credentials to enable implementation with real-life data.
- [ ] **API Versioning:** API Must Be Versioned (e.g., `/api/v1/...`).
- [ ] **Production Ready:** Code must look production-ready (robust error handling, strong typings).
- [ ] **Proof of Work:** Upload a screenshot of work done (i.e., API Response Success via Postman/Browser, or all unit tests passed successfully).
- [ ] **PR Content:** Must include `Closes #[issue_id]` with a work done summary.

## 📌 PR Requirements
- ⚠️ **Assignment required before starting** — comment on this issue to request assignment.
- PR must comply fully with the [CONTRIBUTING.md](../../backend/CONTRIBUTING.md).
- No Inline Mock Objects or Hardcoded Values usage for integration.
"""

def create_issue(title: str, directory: str, goal: str, description: str, requirements: str, branch: str, labels: str) -> None:
    print(f"\n🆕 Creating: {title}")

    body = ISSUE_TEMPLATE.format(
        directory=directory,
        goal=goal,
        description=description,
        requirements=requirements,
        branch=branch
    )

    payload = json.dumps({
        "title":  title,
        "body":   body,
        "labels": [lbl.strip() for lbl in labels.split(",")]
    }).encode("utf-8")

    req = urllib.request.Request(
        url=API_URL,
        data=payload,
        method="POST",
        headers={
            "Authorization": f"Bearer {TOKEN}",
            "Accept":        "application/vnd.github+json",
            "Content-Type":  "application/json",
            "User-Agent":    "SwiftChain-Issue-Creator",
        },
    )

    for attempt in range(1, 4):
        try:
            with urllib.request.urlopen(req, timeout=30, context=ctx) as resp:
                result = json.loads(resp.read().decode("utf-8"))
                print(f"   ✅ SUCCESS → {result.get('html_url')}")
                break
        except urllib.error.HTTPError as exc:
            body_text = exc.read().decode("utf-8", errors="replace")
            print(f"   ❌ FAILED (HTTP {exc.code}): {body_text}")
            break
        except Exception as exc:
            print(f"   ⚠️  Attempt {attempt}/3 failed: {exc}")
            if attempt < 3:
                print("      Retrying in 5 seconds…")
                time.sleep(5)
            else:
                print("   ❌ ERROR: All 3 attempts failed for this issue.")

    time.sleep(1.5)

ISSUES = [
    # ══════════════════════════════════════════════════════════════════════════
    #   MILESTONE 1 — SOROBAN SMART CONTRACT INTERACTION (RELIABILITY & OBSERVABILITY)
    # ══════════════════════════════════════════════════════════════════════════
    {
        "title": "[Enhancement] RPC request concurrency limiter with per-endpoint budgets",
        "directory": "backend/src/services/providers/sorobanRpcClient.ts",
        "goal": "Bound concurrent RPC requests per endpoint so a slow endpoint cannot starve the event poller.",
        "description": """The Soroban RPC layer currently issues requests without limiting how many are in-flight per endpoint. During network slowness or partial outages, a single slow endpoint can accumulate a large backlog of concurrent requests, exhausting sockets and starving the event poller, transaction builder, and verification calls that share the same provider.

This enhancement adds a sliding-window concurrency limiter with a configurable per-endpoint in-flight budget. Requests beyond the budget wait in a bounded queue (with a max wait time) or fail fast with a typed error when the queue is saturated, and each endpoint gets an independent budget so one degraded endpoint cannot consume the global allowance.""",
        "requirements": """- Add a concurrency limiter (e.g., token bucket / semaphore) with per-endpoint max in-flight budgets from validated env config.
- Implement a bounded wait queue with configurable max queue depth and per-request wait timeout; reject with a typed `RpcBusyError` when saturated.
- Expose metrics: queued count, in-flight count, rejected count, and average wait time per endpoint.
- Ensure the event poller treats `RpcBusyError` as a retryable condition (backoff) rather than a fatal error.
- Add unit tests for budget enforcement, queue saturation, wait timeout, and per-endpoint isolation.""",
        "branch": "enhance/rpc-concurrency-limiter",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] Contract method-call telemetry (per-contract latency/error/retry counters)",
        "directory": "backend/src/services/metricsService.ts",
        "goal": "Expose per-contract method performance (latency, errors, retries) as Prometheus metrics.",
        "description": """Operators cannot currently tell which contract method calls are slow, failing, or being retried, because metrics are aggregated at the RPC-client level rather than per contract method. Diagnosing indexer or transaction-builder degradation therefore requires manual log spelunking.

This feature instruments every contract method invocation with Prometheus counters and histograms labeled by contract key and method name: invocation count, latency (p50/p95/p99), error count, and retry count. The metrics are served on the existing `/metrics` endpoint and power ops dashboards.""",
        "requirements": """- Add a thin instrumentation wrapper around the contract invocation path that records method name, contract key, outcome, attempt number, and duration.
- Emit Prometheus metrics: `contract_calls_total{contract,method,result}`, `contract_call_duration_seconds{contract,method}` (histogram), and `contract_call_retries_total{contract,method}`.
- Ensure the indexer, escrow transaction builder, and verification service all route through the instrumented wrapper.
- Keep the wrapper transparent (no behavior change, only telemetry) and cheap (zero allocation in the hot path where feasible).
- Add tests asserting metric emission and label correctness under simulated success/failure/retry.""",
        "branch": "feat/contract-method-telemetry",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Feature] Indexer dry-run mode with event preview console",
        "directory": "backend/src/controllers/adminIndexerController.ts",
        "goal": "Let admins preview what the next poll cycle would ingest without persisting or dispatching.",
        "description": """Before adding a new topic filter or indexer handler, contributors and admins have no safe way to see what events the poller would actually ingest. Running a real poll cycle has side effects (EventLog writes, handler dispatch, checkpoint advance), which makes validation risky.

This feature adds an admin-only dry-run mode: a poll cycle runs end-to-end against Soroban RPC but with persistence and handler dispatch disabled, returning a preview of the events that would be ingested (ledger range, event topics, payload summaries, and count). A CLI variant prints the preview to the console for quick iteration.""",
        "requirements": """- Add a `dryRun` flag to the poller execution path that skips EventLog persistence, handler dispatch, and checkpoint advance.
- Add an admin-only API endpoint `POST /api/v1/admin/indexer/dry-run` accepting an optional ledger-range override and returning the preview payload.
- Add a CLI command (`pnpm indexer:dry-run --from <ledger> --to <ledger>`) that prints a human-readable preview table.
- Cap preview size and paginate large ranges; never advance the checkpoint in dry-run mode.
- Add tests asserting dry-run has zero persistence side effects and returns the expected preview.""",
        "branch": "feat/indexer-dry-run",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Ledger-range boundary safety tests",
        "directory": "backend/tests/unit/services/eventPollerRanges.test.ts",
        "goal": "Prove the poller handles ledger-range extremes without runaway queries or corrupted checkpoints.",
        "description": """The event poller computes ledger ranges each tick. Edge cases such as a range spanning thousands of ledgers, `toLedger < fromLedger`, or a range exceeding the configured per-poll cap can cause runaway RPC requests or incorrect checkpoint advancement if not guarded.

This issue adds unit tests covering these boundary conditions: valid multi-ledger ranges, inverted ranges, the max-ledgers-per-poll cap, empty ranges, and ranges beyond the current network ledger. Each test asserts the poller issues the expected RPC call (or no call) and never advances the checkpoint past the last actually-fetched ledger.""",
        "requirements": """- Mock the RPC client and drive the poller with controlled `fromLedger`/`toLedger` inputs.
- Test: multi-ledger range capped by `INDEXER_BATCH_LEDGERS`; `toLedger < fromLedger` treated as empty; `fromLedger == toLedger` single-ledger; range beyond network head truncated.
- Assert the checkpoint only advances to the last ledger whose events were fully persisted, and that no RPC call is issued for inverted/empty ranges.
- Assert no exception escapes (range errors are normalized, not thrown).
- Wire into `pnpm test:unit` and run with coverage at 80%+ for the range logic.""",
        "branch": "test/ledger-range-boundaries",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Enhancement] Multi-network checkpoint isolation",
        "directory": "backend/src/services/eventLogService.ts",
        "goal": "Keep indexer checkpoints and cached contract state fully isolated per Soroban network.",
        "description": """The `IndexerStatus` checkpoint, poller start ledger, and cached contract addresses are currently stored without a network qualifier. Running the backend against testnet and then mainnet (or vice versa) can cross-contaminate ingestion state: the poller may resume from the wrong ledger, and cached addresses from one network may leak into another.

This enhancement scopes every piece of indexer state by the active Soroban network: the `IndexerStatus` record key, the poller's initial-ledger resolution, and the contract-address cache. Switching networks becomes a clean slate with no shared state.""",
        "requirements": """- Add a `network` discriminator (mainnet/testnet/standalone) to the `IndexerStatus` model and make it part of the unique key.
- Scope the contract-address cache and any per-network derived state by network key.
- On network switch (config change), treat the target network's checkpoint independently; never migrate or reuse a checkpoint across networks.
- Add unit tests proving checkpoints and cached addresses are isolated per network and that switching networks does not disturb the prior network's state.
- Keep existing interfaces backward compatible (network defaulting to the configured active network).""",
        "branch": "enhance/multi-network-checkpoint-isolation",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] Admin indexer backfill CLI",
        "directory": "backend/src/cli/indexer-backfill.ts",
        "goal": "Replay events from an arbitrary ledger range into EventLog for recovery or new-topic onboarding.",
        "description": """There is no supported way to backfill the indexer over a historical ledger window. Recovery after a missed ingestion window (downtime, bug, or network switch) or onboarding a newly added topic filter currently requires manual DB surgery or waiting for live ingestion.

This feature adds a CLI tool that replays events from a configurable ledger range into EventLog, honoring the existing dedup mechanism so replayed events never duplicate already-processed records. It supports optional topic filters, dry-run preview, batch-size controls, and a progress report.""",
        "requirements": """- Add a CLI command `pnpm indexer:backfill --from <ledger> --to <ledger> [--topics a,b,c] [--dry-run] [--batch <n>]`.
- Reuse the poller's fetch and persist path so dedup (unique index on `{transactionHash, eventType}`) applies to replayed events.
- Support paused/partial runs with a resumable backfill checkpoint so an interrupted backfill can resume from where it stopped.
- Print per-batch progress and a final summary (fetched, persisted, skipped-duplicate, failed).
- Add tests for dedup behavior during backfill, resumability, and dry-run having no side effects.""",
        "branch": "feat/indexer-backfill-cli",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Event payload size-guard and truncation tests",
        "directory": "backend/tests/unit/services/eventPayloadGuard.test.ts",
        "goal": "Ensure oversized event payloads are guarded and truncated cleanly without stalling the batch.",
        "description": """A single malformed or oversized Soroban event payload (for example, an abnormally large value field) can bloat the ingested record, stress Mongo, and stall the batch if the persistence path tries to write it verbatim.

This issue adds tests for the payload size guard: oversized payloads are capped with a truncation marker, the truncation is logged with the event hash, and the rest of the batch continues normally. It also verifies that truncation never affects the dedup key so a truncated event still dedups correctly.""",
        "requirements": """- Mock ingestion of an oversized event payload and assert it is truncated to the configured max size with a `truncated: true` marker.
- Assert the event hash (dedup key) is computed before truncation so the record still dedups against untruncated copies.
- Assert the batch continues: subsequent events in the same page are persisted normally.
- Assert truncation is logged with the transaction hash and topic for auditability.
- Wire into `pnpm test:unit` with coverage at 80%+ for the guard module.""",
        "branch": "test/event-payload-size-guard",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] RPC endpoint health-gated failover ordering",
        "directory": "backend/src/services/providers/failoverSorobanRpcClient.ts",
        "goal": "Rank RPC endpoints by live health probes and observed latency instead of a fixed order.",
        "description": """The failover RPC client currently tries endpoints in a fixed, configured order. A healthy but slow primary can mask a faster healthy fallback, and a downed endpoint stays at the front of the list until it fails, adding latency to every degraded cycle.

This feature makes failover ordering health-gated: endpoints are periodically probed, scored by availability and observed latency, and ordered by score before each request cycle. Endpoints that fail health probes are demoted (with cooldown) so requests route to the healthiest available endpoint while still honoring the configured failover list as a tie-breaker.""",
        "requirements": """- Add a periodic health probe per endpoint (cheap call with a short timeout) recording availability and round-trip latency.
- Implement a scoring function that orders endpoints by (healthy, latency) and use it when building the attempt chain for each request.
- Demote endpoints that fail N consecutive probes with a cooldown window; promote them back after recovery.
- Preserve configuration: explicit ordering still acts as a tie-breaker, and all endpoints remain in the rotation.
- Add tests for ordering by health/latency, demotion/promotion cooldowns, and fallback to configuration when probes are inconclusive.""",
        "branch": "feat/rpc-health-gated-failover",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Event schema registry (versioned JSON schemas)",
        "directory": "backend/src/services/eventSchemaRegistry.ts",
        "goal": "Drive event validation, docs, and correlation from one versioned schema registry.",
        "description": """Event payload shapes are currently validated and documented in several ad-hoc places (Zod schemas, Swagger docs, correlation logic), so a shape change in one spot can silently drift from the others.

This enhancement introduces a central, versioned event schema registry: one JSON schema per (contract, event type) with a `version` field. Zod validators, the Swagger path/schema definitions, and the event correlation layer all read from this single source of truth, and payloads carry the schema version they conform to.""",
        "requirements": """- Create a registry module that maps `{contractKey, eventType}` to versioned JSON schemas, with a default version per entry.
- Generate/derive the Zod validators used by the ingestion path from the registry (no duplicated inline schemas).
- Feed the registry into the Swagger schema definitions for event payloads.
- Add a validation helper that resolves the correct schema version for a payload and rejects unknown versions with a typed error.
- Add tests asserting schema resolution, version fallback, and that validator/docs/correlation agree on the same shape.""",
        "branch": "enhance/event-schema-registry",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Handler unit tests with simulated ledger time fixtures",
        "directory": "backend/tests/unit/indexer/handlerLedgerTime.test.ts",
        "goal": "Unit-test indexer handlers for time-sensitive logic with simulated ledger timestamps.",
        "description": """Indexer handlers make decisions based on ledger sequence and ledger close time (expiry windows, TTL references, dispute deadlines). Without controllable time context, these code paths can only be exercised by slow, flaky integration tests against a live node.

This issue adds test fixtures that simulate ledger sequence and close-time context, letting each handler be unit-tested deterministically: expiry boundaries, deadline comparisons, and TTL-reference decisions can be verified at exact ledger/timestamp values.""",
        "requirements": """- Build fixtures that inject a simulated `{ledgerSeq, ledgerCloseTime}` context into handler dispatch.
- Cover time-sensitive branches in escrow/delivery/dispute handlers: expiry not-yet-reached, at-boundary, and past-boundary cases.
- Assert handler decisions are stable for identical inputs across repeated runs (deterministic, no wall-clock dependency).
- Keep fixtures reusable across all handler test files.
- Wire into `pnpm test:unit` with coverage at 80%+ for the affected handler branches.""",
        "branch": "test/handler-ledger-time-fixtures",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Contract invocation history endpoint (admin)",
        "directory": "backend/src/controllers/adminContractController.ts",
        "goal": "Give admins a queryable record of every contract method invocation made by the backend.",
        "description": """The backend invokes many contract methods (escrow fund/release/refund, delivery transitions, reputation updates), but there is no audit trail of those invocations that admins can query. Investigating a failed or suspicious on-chain action requires correlating logs by hand.

This feature adds a lightweight invocation log written on every contract method call (method, contract key, transaction hash, ledger, status, latency, caller context) plus an admin API to list, filter, and page through it. The log complements the existing EventLog (which records on-chain events) by recording the backend's own call attempts.""",
        "requirements": """- Add an `InvocationLog` model capturing method, contract key, tx hash, ledger, status, latency, and caller context per call.
- Instrument the contract invocation wrapper (see contract-method telemetry issue) to write the log entry alongside telemetry.
- Add admin endpoints `GET /api/v1/admin/contract-invocations` with filters (method, contract, status, date range) and pagination.
- Cap log retention via a pruning job consistent with existing data-retention conventions; index by `(contractKey, createdAt)` and `(txHash)`.
- Add tests for log writes, filtering, pagination, and pruning.""",
        "branch": "feat/contract-invocation-history",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Poll-cycle jitter and empty-range backoff",
        "directory": "backend/src/services/eventPoller.ts",
        "goal": "Reduce idle RPC load with randomized poll jitter and exponential backoff on empty ranges.",
        "description": """When the chain is quiet, the poller repeatedly fetches empty ledger ranges on a fixed schedule, generating unnecessary RPC load. When the chain is busy, a fixed interval may also cause thundering-herd behavior against the RPC endpoint.

This enhancement adds randomized jitter to the poll interval (to desynchronize multiple instances and smooth load) and exponential backoff when consecutive polls return empty ranges, with a floor so ingestion latency stays acceptable and a reset once new events arrive.""",
        "requirements": """- Add configurable poll jitter (`INDEXER_POLL_JITTER_MS`) applied to each tick delay.
- Track consecutive empty-range results; after a configurable threshold, back off exponentially up to `INDEXER_MAX_EMPTY_BACKOFF_MS`.
- Reset backoff to the base interval immediately when a non-empty range is fetched.
- Expose the current effective interval and empty-run count in the indexer metrics/health output.
- Add tests for jitter bounds, backoff escalation/reset, and metric reporting.""",
        "branch": "enhance/poll-jitter-backoff",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] RPC benchmark/regression tests",
        "directory": "backend/tests/performance/rpcRegression.test.ts",
        "goal": "Guard RPC-client changes against silent latency regressions.",
        "description": """Refactors to the RPC client (timeouts, retries, failover ordering, concurrency limits) can silently degrade call latency or throughput without breaking correctness tests. There is currently no automated guard for RPC-layer performance.

This issue adds a performance regression suite that benchmarks representative RPC call types (getEvents, getLedgerEntry, getTransaction) against a mocked or standalone RPC target and asserts latency and throughput stay within configured budgets. Failures are reported with the measured percentiles so regressions are visible immediately.""",
        "requirements": """- Benchmark each core RPC call type with N iterations and record p50/p95/p99 latency and throughput.
- Assert measured values stay within configured budgets (tunable per environment to avoid flakiness on slow CI runners).
- Include a deterministic mocked-RPC mode for CI stability and a standalone-network mode for local validation.
- Emit a summary report (table) on completion; fail the suite only when budgets are breached.
- Wire into `pnpm test:performance` (excluded from the default unit run).""",
        "branch": "test/rpc-regression-benchmarks",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Indexer lag SLA alerts with severity escalation",
        "directory": "backend/src/services/indexerAlertService.ts",
        "goal": "Alert on indexer lag with escalating severity as lag grows.",
        "description": """Indexer lag (how far the poller is behind the network head) is currently only observable via metrics. When lag crosses operational thresholds, nothing actively notifies operators, so a stuck poller can go unnoticed until user-facing symptoms appear.

This feature adds configurable lag SLA tiers (warning, critical, pager) with escalating alert actions: structured log → Prometheus alert-rule signal → webhook dispatch → pager channel. Each tier has its own lag threshold and cooldown to prevent alert storms, and alerts self-resolve when lag drops below the tier threshold.""",
        "requirements": """- Add lag-tier config (`INDEXER_LAG_WARN_MS`, `INDEXER_LAG_CRITICAL_MS`, `INDEXER_LAG_PAGER_MS`) with per-tier cooldowns.
- Compute lag each poll cycle and transition alert state per tier; emit structured log events and Prometheus gauge `indexer_lag_alert_level`.
- Dispatch webhook alerts through the existing webhook service for critical/pager tiers, respecting global webhook retry/backoff.
- Self-resolve alerts when lag falls below threshold; log resolution with duration in the tier.
- Add tests for tier transitions, cooldown suppression, escalation, and self-resolution.""",
        "branch": "feat/indexer-lag-alerts",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Event dedup index TTL/pruning policy",
        "directory": "backend/src/services/eventLogService.ts",
        "goal": "Keep the event-hash dedup index bounded over time without weakening replay protection.",
        "description": """The event-hash dedup index grows with every ingested event and never shrinks, consuming Mongo storage indefinitely. However, the dedup protection against late re-delivery must remain effective for events that legitimately reappear.

This enhancement defines a retention/pruning policy for the dedup index: dedup entries older than a configurable window are pruned by a scheduled job, while a bounded recent window stays intact. The policy is consistent with the existing data-retention conventions and is exposed as configuration with metrics on pruned counts.""",
        "requirements": """- Add `EVENT_DEDUP_RETENTION_DAYS` config and a pruning job that removes dedup entries older than the window in batches.
- Preserve the unique index on `{transactionHash, eventType}` so the recent window retains full protection.
- Ensure pruning never conflicts with in-flight ingestion (batch delete with low write impact, no full-collection scans).
- Expose metrics: dedup index size and pruned-entries count; log prune runs with duration.
- Add tests for window-based pruning, boundary behavior, and idempotent re-pruning.""",
        "branch": "enhance/event-dedup-pruning",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Cold-start checkpoint bootstrap tests",
        "directory": "backend/tests/unit/services/pollerColdStart.test.ts",
        "goal": "Verify the poller bootstraps correctly on first run with no existing checkpoint or history.",
        "description": """On a fresh deployment or a new network, the indexer starts with no `IndexerStatus` checkpoint and an empty EventLog. The bootstrap behavior — how the initial ledger is resolved, whether events between genesis and now are handled, and when the first checkpoint is created — is critical and currently untested in isolation.

This issue adds cold-start tests: no checkpoint → initial ledger resolved correctly (from config or network head), first cycle persists events and creates the checkpoint, subsequent cycles resume from it, and no events are skipped or duplicated across the bootstrap boundary.""",
        "requirements": """- Drive the poller with an empty DB and mocked RPC; assert initial-ledger resolution follows the documented rule.
- Assert the first successful cycle creates the `IndexerStatus` record and that a crash before first checkpoint leaves no partial state (atomic checkpoint behavior).
- Assert a warm restart after bootstrap resumes from the persisted checkpoint and ingests exactly the new range.
- Test the network-head fallback path (initial ledger beyond head is clamped).
- Wire into `pnpm test:unit` with coverage at 80%+ for bootstrap logic.""",
        "branch": "test/poller-cold-start",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Event replay-to-DLQ for failed handlers (admin inspection)",
        "directory": "backend/src/services/eventDeadLetterService.ts",
        "goal": "Route handler-failed events to a dead-letter queue for admin inspection and re-queue.",
        "description": """When an indexer handler fails permanently for an event, the retry job exhausts its attempts and the event is dropped with only a log line. Admins cannot inspect the failed payload or re-queue it after the underlying issue is fixed.

This feature adds a dead-letter queue for handler-failed events: after the existing retry policy is exhausted, the event (payload, error, attempts, ledger, topic) is persisted to a DLQ collection, exposed via an admin API for inspection, and re-queueable back into the retry path once fixed.""",
        "requirements": """- Add a `DeadLetterEvent` model capturing event payload, topic, ledger, error, attempt count, and enqueue timestamps.
- Hook the event-retry path so terminal failures route to the DLQ instead of being dropped; dedup on the original event hash.
- Add admin endpoints to list, filter, inspect, re-queue (single/bulk), and delete DLQ entries.
- Add metrics: `event_dlq_total`, `event_dlq_requeued_total`; alert when DLQ depth exceeds a threshold.
- Add tests for DLQ routing, re-queue idempotency, and admin authorization.""",
        "branch": "feat/event-dead-letter-queue",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Structured indexer log correlation IDs across poll cycles",
        "directory": "backend/src/services/indexerLog.ts",
        "goal": "Trace every event through fetch, persist, and dispatch with a shared correlation id.",
        "description": """Indexer logs currently lack a correlation id spanning a single event's lifecycle, so tracing a specific event from RPC fetch through persistence to handler dispatch requires grepping across unrelated log lines.

This enhancement introduces a correlation id generated per poll cycle and propagated to every event processed within it, plus a stable event-level id reused across retry attempts of the same event. Log lines for fetch, persist, dedup, dispatch, and retry all carry the correlation and event ids, making debugging and alert correlation tractable.""",
        "requirements": """- Generate a `correlationId` per poll cycle and thread it through fetch, persist, dedup, and dispatch log calls.
- Derive a stable `eventId` from the event hash (see dedup) and reuse it across retry attempts; include both ids in every relevant log line.
- Keep log shape consistent with the existing structured-logging conventions (same fields, no breaking format changes).
- Add tests asserting log lines for one event share the same correlation and event ids across fetch/persist/dispatch/retry.""",
        "branch": "enhance/indexer-correlation-ids",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Chaos: partial RPC batch failures with mixed success/error pages",
        "directory": "backend/tests/e2e/partialRpcBatchFailure.test.ts",
        "goal": "Verify the poller persists partial progress correctly when a batch returns mixed success and error pages.",
        "description": """During real network degradation, paged RPC responses can interleave successes and failures: page 1 succeeds, page 2 errors, page 3 succeeds, and so on. The poller must persist the events it did receive, record the failure, and advance the checkpoint only to the last fully-persisted ledger without corruption.

This issue adds a chaos E2E test simulating mixed success/error pages and asserting: successfully received events are persisted; the failed page's ledger is retried (not skipped); the checkpoint never advances past the last fully-persisted ledger; and after recovery the poller converges to the same state as an uninterrupted run.""",
        "requirements": """- Drive the poller against a mock RPC that returns interleaved success/error pages according to a scripted schedule.
- Assert persisted events match the successful pages exactly, with no duplicates and no gaps in event order.
- Assert the checkpoint advances only to the last fully-persisted ledger and that retry covers the failed page.
- Assert convergence: continuing to a fully-successful sequence yields the same end state as a clean run.
- Wire into the standalone-network test gate (mock-based) and run green.""",
        "branch": "test/partial-rpc-batch-failure",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Soroban RPC client request timeout budget middleware",
        "directory": "backend/src/services/providers/sorobanRpcClient.ts",
        "goal": "Enforce per-call deadlines and a per-cycle budget so hung RPC calls cannot stall the poller.",
        "description": """A single hung RPC call can stall the event poller indefinitely if the call timeout is too generous or absent. Today the client relies on a single global timeout with no notion of a per-cycle budget, so slow call sequences can accumulate and block ingestion.

This feature adds a timeout-budget middleware to the RPC client: each call gets a per-call deadline, and each poll cycle (or logical batch) gets an overall budget. Exceeding the budget aborts the cycle with a typed error that triggers the existing retry/backoff rather than hanging, and metrics record budget exhaustion.""",
        "requirements": """- Add per-call deadline support (independent of the connection timeout) with typed `RpcTimeoutError`.
- Add a per-cycle budget (`INDEXER_CYCLE_BUDGET_MS`) tracked across the calls in one poll; abort and record when exhausted.
- Ensure budget exhaustion is retryable (backoff) and never advances the checkpoint for the aborted range.
- Expose metrics: `rpc_timeout_total`, `rpc_cycle_budget_exhausted_total`.
- Add tests for deadline enforcement, budget accounting, retry semantics, and metric emission.""",
        "branch": "feat/rpc-timeout-budget",
        "labels": "backend,smart-contract,high"
    },
    # ══════════════════════════════════════════════════════════════════════════
    #   MILESTONE 2 — ON-CHAIN ESCROW VERIFICATION (OBSERVABILITY & SAFEGUARDS)
    # ══════════════════════════════════════════════════════════════════════════
    {
        "title": "[Feature] Escrow reconciliation drift alerts with admin surfacing",
        "directory": "backend/src/services/escrowReconciliationService.ts",
        "goal": "Detect off-chain vs on-chain escrow divergence and surface it to admins immediately.",
        "description": """The escrow reconciliation job compares off-chain escrow records against on-chain contract state, but when a divergence (drift) is detected, the finding is only recorded internally. Admins have no active signal that a specific escrow is out of sync, so drift can persist silently until a user complains.

This feature adds drift alerts: when reconciliation detects divergence beyond a configurable threshold (balance, status, or existence mismatch), an alert record is created, surfaced on the admin dashboard, and dispatched via the webhook service. Alerts track the drift delta and resolve automatically when a subsequent reconciliation confirms alignment.""",
        "requirements": """- Add an `EscrowDriftAlert` model capturing escrow id, drift type (balance/status/missing), delta, on-chain vs off-chain snapshots, and resolution state.
- Emit drift alerts from the reconciliation job when divergence exceeds `RECON_DRIFT_THRESHOLD`; dedup open alerts per escrow.
- Surface open alerts on the admin dashboard endpoint and dispatch critical drift via the webhook service with retry/backoff.
- Auto-resolve alerts when reconciliation confirms alignment; log resolution duration.
- Add metrics (`escrow_drift_open_total`, `escrow_drift_resolved_total`) and tests for detection, dedup, surfacing, and auto-resolution.""",
        "branch": "feat/escrow-drift-alerts",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Escrow verification abuse protection",
        "directory": "backend/src/middleware/verificationRateLimit.ts",
        "goal": "Throttle and cache escrow verification requests to prevent probing and abuse.",
        "description": """Escrow verification endpoints can be called in bursts to probe escrow states, and uncached verification forces expensive RPC lookups per request. There is currently no throttling or short-lived caching on the verification path.

This enhancement adds abuse protection: rate limits per IP and per authenticated account on verification endpoints, a short-lived proof cache (configurable TTL) so identical verification calls are served from cache, and clear typed 429 responses with retry-after headers. Cached proofs are invalidated when the underlying chain state changes (see the reorg-aware invalidation issue).""",
        "requirements": """- Add per-IP and per-account rate limits (`VERIFY_RATE_LIMIT_WINDOW`, `VERIFY_RATE_LIMIT_MAX`) enforced via the rate-limiter middleware pattern.
- Add a short-lived verification proof cache keyed by (escrow id + network + ledger), with configurable TTL, and serve hits from cache.
- Invalidate cached proofs on ledger reorg/state change via the existing reorg detection hook.
- Return typed `429` with `Retry-After` for throttled requests; log abuse events (IP, account) for review.
- Add tests for limit boundaries, cache hits/misses/invalidation, and throttle responses.""",
        "branch": "enhance/verification-abuse-protection",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] Escrow proof retention & purging policy",
        "directory": "backend/src/services/escrowProofService.ts",
        "goal": "Retain escrow proofs and attestations for a configurable window, then purge them safely.",
        "description": """Stored escrow proofs and attestations accumulate indefinitely, conflicting with the platform's data-retention and privacy conventions and consuming storage without bound.

This feature defines a retention and purging policy for escrow proofs: proofs are retained for a configurable window (`ESCROW_PROOF_RETENTION_DAYS`), a scheduled job purges expired proofs in batches, and public proof-page links become invalid after purge (returning a typed 'proof expired' response). The policy is configurable per environment and audited.""",
        "requirements": """- Add retention config and a purge job that deletes proofs older than the window in bounded batches (low write impact, no full scans).
- Update the public proof-page lookup so purged proofs return a typed `proof_expired` response instead of a generic not-found.
- Log purge runs (count, duration) and expose metrics: `escrow_proof_stored_total`, `escrow_proof_purged_total`.
- Ensure purging never removes proofs referenced by open disputes or audits (skip-list logic).
- Add tests for window-based purging, boundary behavior, skip-list protection, and the expired proof response.""",
        "branch": "feat/escrow-proof-retention",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Verification timeout/SLA configuration tests",
        "directory": "backend/tests/unit/services/verificationSla.test.ts",
        "goal": "Verify configurable verification timeouts and SLA deadlines are honored under varied RPC conditions.",
        "description": """Escrow verification must respect configurable timeouts and SLA deadlines: when RPC is healthy the verification completes within the SLA; when RPC is lagging or failing, the verification fails fast with a typed error rather than hanging, and the failure is classified correctly (see the failure-categorization issue).

This issue adds tests driving the verification service under healthy, lagging, failing, and timeout conditions, asserting the SLA is honored in each case and that timeouts produce the documented typed error with correct retry classification.""",
        "requirements": """- Parameterize verification over mock RPC conditions: healthy, slow (above SLA), timeout, and hard-failure.
- Assert successful verification reports latency within the configured SLA budget and that slow RPC triggers the SLA deadline path (typed `VerificationSlaExceeded`).
- Assert timeout and failure paths produce the correct classified error and do not leave partial proof state.
- Test that SLA config values are validated at startup (invalid config fails fast).
- Wire into `pnpm test:unit` with coverage at 80%+ for the verification service.""",
        "branch": "test/verification-sla-config",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Enhancement] Attestation signing key management (rotation)",
        "directory": "backend/src/services/attestationService.ts",
        "goal": "Support attestation signing-key rotation with a dual-key validation window.",
        "description": """Escrow status attestations are signed with a backend key. When that key is rotated, previously issued attestations become unverifiable unless the verifier knows the old key, and there is currently no rotation workflow.

This enhancement adds attestation signing-key management: keys are versioned, rotation is supported with a dual-key window (attestations signed by the old key remain valid for a configurable overlap period), and verification accepts the active and previous key. Rotation is admin-triggered and audited.""",
        "requirements": """- Model versioned signing keys with activation timestamps; store only the active and previous key material (per security conventions).
- Add an admin rotation endpoint that promotes a new key and starts the overlap window; audit the rotation event.
- Verification accepts attestations signed by the active or previous key within the overlap window, then rejects older keys with a typed error.
- Expose key fingerprint metadata in attestation payloads so verifiers can check versioning.
- Add tests for rotation, overlap-window validity, expiry of old keys, and audit logging.""",
        "branch": "enhance/attestation-key-rotation",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] Escrow proof reorg-aware invalidation",
        "directory": "backend/src/services/escrowProofService.ts",
        "goal": "Invalidate cached/stored escrow proofs when the underlying ledger is rolled back.",
        "description": """A ledger reorg (rollback) can change or remove on-chain state that an escrow proof was built against. Today, cached or stored proofs are not invalidated on reorg, so a proof could describe state that no longer exists on-chain.

This feature makes escrow proofs reorg-aware: when a reorg is detected (ledger rollback affecting a proof's ledger sequence), affected proofs are invalidated, cached entries are dropped, and the proof is re-fetched/regenerated on next request. Invalidation is tied to the existing reorg/dedup detection hooks and is fully audited.""",
        "requirements": """- Detect reorgs affecting a proof's ledger (via ledger sequence comparison against the reorg hook); mark proofs `invalidated`.
- On invalidation, purge the proof cache entry and set proof state to `requires_refetch`; next verification regenerates from current chain state.
- Log invalidation with before/after ledger sequence; expose metric `escrow_proof_invalidated_total`.
- Ensure invalidation is idempotent and does not race concurrent verification requests (per-escrow lock).
- Add tests for reorg-triggered invalidation, refetch correctness, and concurrency safety.""",
        "branch": "feat/escrow-proof-reorg-invalidation",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Multi-network escrow proof linking tests",
        "directory": "backend/tests/unit/services/escrowProofNetwork.test.ts",
        "goal": "Prove escrow proofs are correctly scoped and separated per Soroban network.",
        "description": """The same escrow identifier can exist on testnet and mainnet with different states. Proofs must be linked and verified against the correct network, with no cross-network leakage or confusion when a proof is generated on one network and verified in another context.

This issue adds tests verifying: proofs are generated with the correct network context, verification resolves the right network's contract state, and proof payloads carry a network field that prevents cross-network mislinking.""",
        "requirements": """- Generate proofs for the same escrow id on mocked testnet and mainnet state and assert the payloads differ correctly (network field, contract state).
- Assert verification resolves state from the proof's own network context, never the ambient default.
- Assert cross-network attempts (verifying a testnet-scoped proof against mainnet state) are rejected with a typed mismatch error.
- Test network switch behavior: proofs retain their original network scope and are not re-resolved against the new network.
- Wire into `pnpm test:unit` with coverage at 80%+ for the proof service.""",
        "branch": "test/escrow-proof-multi-network",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Escrow verification failure categorization + retry classification",
        "directory": "backend/src/services/escrowVerificationService.ts",
        "goal": "Classify verification failures and assign each a retry policy for better debuggability.",
        "description": """When escrow verification fails, the error is generic, so operators cannot tell whether the cause was a network issue, stale ledger, contract mismatch, or missing escrow — and there is no guidance on whether retrying would help.

This feature classifies verification failures into typed categories (network, stale-ledger, contract-mismatch, not-found, timeout) and assigns each a retry policy: retryable categories get automatic retry with backoff, while terminal categories (not-found, contract-mismatch) fail fast with a clear error. Categories are logged and exposed via metrics for dashboards.""",
        "requirements": """- Define a verification-failure taxonomy with typed error classes and a classification function from the raw failure.
- Implement per-category retry policies (retryable vs terminal) integrated with the verification flow.
- Surface the category and retry status in API responses and structured logs; add metrics per category.
- Add admin visibility: recent verification failures grouped by category on the dashboard.
- Add tests for classification accuracy across injected failure modes and retry-policy adherence.""",
        "branch": "feat/verification-failure-taxonomy",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Verification webhook events (verified/drift/expired)",
        "directory": "backend/src/services/escrowWebhookEvents.ts",
        "goal": "Emit webhook events for escrow verification outcomes so merchants and fleets can react programmatically.",
        "description": """Escrow verification outcomes (verified, drift detected, expired) are only observable via the API. Merchants and fleet operators who integrate programmatically cannot subscribe to these outcomes, so they must poll the verification endpoint.

This enhancement emits webhook events for verification outcomes through the existing webhook service: `escrow.verified`, `escrow.drift_detected`, `escrow.proof_expired`. Each event carries the escrow id, outcome, and relevant proof/drift metadata, respects per-subscriber scoping, and flows through the existing retry/backoff and delivery-attempt logging.""",
        "requirements": """- Emit typed webhook events on verification outcomes through the webhook service with the existing HMAC signing and retry semantics.
- Include escrow id, network, outcome, and outcome-specific payload (proof reference, drift delta, expiry) in each event.
- Respect subscriber scoping so only subscribers for the relevant escrow/fleet receive the event.
- Add metrics for emitted verification events; document the event schemas in the webhook docs.
- Add tests for emission, payload shape, scoping, and delivery failure handling.""",
        "branch": "enhance/verification-webhook-events",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Reconciliation scheduling observability tests",
        "directory": "backend/tests/unit/services/reconciliationSchedule.test.ts",
        "goal": "Verify reconciliation scheduling is observable, non-overlapping, and drift detection is correct.",
        "description": """The reconciliation cron must never run concurrently (overlap), must expose execution timing for observability, and must detect drift correctly under concurrent or repeated runs. None of these properties are currently tested.

This issue adds tests for scheduling observability: overlap guards prevent concurrent runs, execution lag/duration metrics are emitted, drift detection is deterministic and correct for the same inputs, and rescheduling after a crash resumes cleanly.""",
        "requirements": """- Test the overlap guard: a run that starts while another is active is skipped (or queued per policy) and logged.
- Assert execution duration and lag metrics are emitted for each run and visible in the metrics endpoint.
- Drive drift detection with fixed on-chain/off-chain fixtures and assert deterministic drift classification and delta computation.
- Test crash-resume: an interrupted run leaves no partial state and the next scheduled run executes normally.
- Wire into `pnpm test:unit` with coverage at 80%+ for scheduling logic.""",
        "branch": "test/reconciliation-schedule-observability",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Escrow verification SLA metrics",
        "directory": "backend/src/services/metricsService.ts",
        "goal": "Expose verification latency, cache hit ratio, success rate, and drift rate per network.",
        "description": """There are no Prometheus metrics specific to escrow verification, so operators cannot monitor verification health (latency, cache effectiveness, success rate) or drift rate per network on dashboards.

This feature adds verification metrics: `escrow_verify_duration_seconds{network}` (histogram), `escrow_verify_cache_hit_total{network}`, `escrow_verify_result_total{network,result}` (verified/drift/failed), and `escrow_drift_rate{network}`. Metrics are emitted from the verification service and reconciled with the existing metrics infrastructure.""",
        "requirements": """- Instrument the verification path with labeled metrics (network, result) for latency, cache hits, outcomes, and drift rate.
- Ensure metrics are reset/handled correctly across network switches (network label dimension).
- Emit drift rate as a gauge computed from recent reconciliation windows.
- Document the metrics in the ops docs; add tests asserting emission and label correctness under simulated flows.
- Wire into the existing `/metrics` endpoint without duplicating instrumentation.""",
        "branch": "feat/verification-sla-metrics",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Public proof page expiry + rate limiting",
        "directory": "backend/src/controllers/publicProofController.ts",
        "goal": "Add expiry windows and rate limiting to the public proof-page endpoint.",
        "description": """The public escrow proof page is useful for audits but, without expiry and rate limiting, a long-lived or heavily-scraped link exposes proof data indefinitely and can be abused.

This enhancement adds: configurable expiry windows for public proof links (proof pages return a typed `link_expired` response after the window), and rate limiting on the public endpoint to prevent scraping (per-IP limits with retry-after). Expiry metadata is embedded in the link/QR so consumers know the window.""",
        "requirements": """- Add expiry window config for public proof links; validate expiry on page load and return a typed expired response with the original expiry timestamp.
- Embed expiry metadata in generated links/QR payloads (signed, tamper-evident per existing conventions).
- Apply per-IP rate limiting to the public endpoint with `Retry-After` on throttle.
- Log expiry/rate-limit events; expose metrics for public proof page views and throttled requests.
- Add tests for expiry validation, tamper detection, and rate-limit behavior.""",
        "branch": "enhance/public-proof-expiry-rate-limit",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] On-chain escrow schema version tracking in DB",
        "directory": "backend/src/models/Escrow.ts",
        "goal": "Record the on-chain schema/ABI version each escrow record was verified against.",
        "description": """Escrow records do not store which on-chain schema/ABI version they were verified against. When the contract interface evolves, the backend cannot tell which records were verified under an older ABI, making migration-aware verification and version-mismatch detection impossible.

This feature adds schema-version tracking to escrow records: each verification stamps the record with the contract ABI version (from the contract ABI service), records are queryable by schema version, and verification detects version mismatch between the record's stamp and the active ABI, flagging records that need re-verification after a migration.""",
        "requirements": """- Add `schemaVersion` (and `abiVersion`) fields to the escrow model, stamped at verification time from the contract ABI service.
- Add admin/API support to query escrows by schema version and to list records flagged for re-verification.
- On ABI version change, mark affected records `needs_reverify` via a migration-aware check during reconciliation.
- Expose metrics: escrows per schema version, needs-reverify count.
- Add tests for stamping, version-mismatch detection, and re-verify flagging.""",
        "branch": "feat/escrow-schema-version-tracking",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Escrow verification against archived (TTL-expired) contract state",
        "directory": "backend/tests/unit/services/escrowArchivedState.test.ts",
        "goal": "Define and test the expected fallback when escrow contract state has been archived on Soroban.",
        "description": """Soroban archives state whose TTL expires. When an escrow's contract state is archived, verification cannot read the current state normally, and the current code has no defined behavior for this case — it would surface a confusing generic error.

This issue defines the documented fallback behavior (a typed `escrow_archived` response with the last-known off-chain snapshot and a clear explanation, plus a flag that the record needs archival-restore handling) and adds tests covering archived, partially-archived, and restored states.""",
        "requirements": """- Define the archived-state fallback: verification returns a typed `escrow_archived` result carrying the last-known off-chain snapshot and an `archivedAt` marker.
- Distinguish archived (no live state) from not-found (never existed) with separate typed errors.
- Test partially-archived state (some fields readable) and restored state (state available again after TTL extension) transitions.
- Log archived-state hits and expose metrics; document the behavior in the verification docs.
- Wire into `pnpm test:unit` with coverage at 80%+ for the fallback path.""",
        "branch": "test/escrow-archived-state",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Escrow proof export with embedded QR + verification URL (PDF)",
        "directory": "backend/src/services/escrowProofExportService.ts",
        "goal": "Generate PDF escrow proof exports with an embedded QR linking to the public proof page.",
        "description": """Proof exports are JSON-only today, which is not suitable for paper audits or non-technical stakeholders. A PDF export with the proof content and a scannable QR linking back to the public verification page would fill that gap.

This feature adds a PDF export service: given an escrow id, it renders a PDF containing the proof summary, verification status, timestamps, and an embedded QR code that encodes the public proof-page URL (with expiry metadata per the public-proof issue). Export generation is authenticated, audited, and rate-limited.""",
        "requirements": """- Add a PDF export service rendering the proof summary (escrow id, status, amounts, ledger, timestamps) with an embedded QR of the public proof URL.
- Ensure the QR payload matches the public-proof link format (including signed expiry metadata).
- Add an authenticated endpoint `GET /api/v1/escrows/:id/proof/export` (PDF) with audit logging and rate limiting.
- Handle export failures and invalid/missing proofs with typed errors; test the QR payload decodes to the correct URL.
- Add tests for generation, QR encoding, auth, and error paths.""",
        "branch": "feat/escrow-proof-pdf-export",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Verification audit log export/retention integration",
        "directory": "backend/src/services/escrowVerificationAuditService.ts",
        "goal": "Expose the verification audit log via admin export and align retention with platform policy.",
        "description": """The escrow verification audit log is written but not exportable, and its retention is undefined. Admins cannot pull a compliance-friendly record of who verified what, and the log can grow without bound.

This enhancement adds: an admin export endpoint for verification audit records (CSV/JSON, filtered by date/escrow/account), and a retention policy consistent with the platform's data-retention conventions (configurable window, batch pruning, metrics). Exports are themselves audited.""",
        "requirements": """- Add an admin export endpoint for verification audit records with filters (escrow, account, date range) and pagination.
- Implement a retention window for audit records with batch pruning and metrics (`verification_audit_exported_total`, `verification_audit_pruned_total`).
- Ensure exported data respects PII-masking conventions (no raw secret material).
- Audit export actions (who exported, when, filters) in the audit service.
- Add tests for export filtering, retention pruning, PII masking, and audit of exports.""",
        "branch": "enhance/verification-audit-export",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Idempotency of verification requests across retries",
        "directory": "backend/tests/integration/verificationIdempotency.test.ts",
        "goal": "Prove repeated verification calls return identical results and create no duplicate audit entries.",
        "description": """Verification requests can be retried (client retries, middleware retries, or duplicate webhooks). Each call must return an identical result for the same escrow state and must not create duplicate audit entries or duplicate proof records.

This issue adds integration tests replaying the same verification request (identical payload, same escrow, unchanged chain state) and asserting: identical responses, exactly one audit entry per unique verification, no duplicate proof records, and correct handling when chain state changes between retries.""",
        "requirements": """- Replay the same verification request N times with fixed state and assert identical response bodies (modulo timestamps).
- Assert exactly one audit entry per unique verification (idempotent keyed on escrow + request hash).
- Assert no duplicate proof records are created across retries.
- Test state-change-between-retries: a retry after chain change returns the updated result and records a new (distinct) audit entry.
- Wire into `pnpm test:integration` and run green.""",
        "branch": "test/verification-idempotency",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Enhancement] Reconciliation job overlap guard (prevent concurrent runs)",
        "directory": "backend/src/services/escrowReconciliationService.ts",
        "goal": "Prevent concurrent reconciliation runs via a distributed lock with safe skip semantics.",
        "description": """The escrow reconciliation cron can be triggered manually while the scheduled run is active (or drift across instances), causing two runs to reconcile concurrently and double-write or double-alert. There is currently no overlap guard.

This enhancement adds a distributed lock (Redlock, consistent with the escrow release path) so only one reconciliation run is active at a time; concurrent trigger attempts are skipped with a log and metric. The lock has a configurable TTL, is released on completion or failure, and handles stale-lock recovery. Low-risk correctness improvement with no schema changes.""",
        "requirements": """- Acquire a Redlock key (`escrow:recon:lock`) before running; release in all exit paths (completion, error).
- Configure lock TTL and stale-lock recovery (TTL shorter than the longest legitimate run, with renewal for long runs).
- Skip and log concurrent trigger attempts; emit metric `reconciliation_skipped_overlap_total`.
- Ensure the guard is shared across instances (Redis-backed, not in-process).
- Add tests for lock acquisition, overlap skip, stale-lock recovery, and release on failure.""",
        "branch": "enhance/reconciliation-overlap-guard",
        "labels": "backend,enhancement,smart-contract,medium"
    },
    {
        "title": "[Feature] Escrow verification result delta API",
        "directory": "backend/src/controllers/escrowController.ts",
        "goal": "Return a structured diff between off-chain recorded state and on-chain verified state.",
        "description": """When off-chain and on-chain escrow state disagree, support and admins need to see exactly what differs. Today they must manually compare the DB record against the verification payload.

This feature adds a delta API: `GET /api/v1/escrows/:id/verify/delta` compares the off-chain escrow record against on-chain verified state and returns a structured delta (per-field: status, amount, locked-by, timestamps) with unchanged fields omitted, plus a computed `aligned: true/false` verdict. The delta is cached briefly and reuses the existing verification path.""",
        "requirements": """- Compute a field-by-field delta between the escrow DB record and the on-chain verified state; omit unchanged fields.
- Return `{ aligned, deltas: [{field, offChain, onChain}] }` with a typed response contract.
- Reuse the verification service (respecting its SLA/timeout and failure taxonomy) and cache the delta briefly.
- Add admin visibility: recent deltas surfaced with drift alerts (see drift-alerts issue).
- Add tests for aligned, drifted, and error cases plus cache behavior.""",
        "branch": "feat/escrow-delta-api",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Cache invalidation tests on chain reorg or contract state change",
        "directory": "backend/tests/unit/services/escrowProofCache.test.ts",
        "goal": "Prove cached escrow proofs are invalidated correctly on reorg or contract state change.",
        "description": """The verification proof cache must never serve stale proofs after a ledger reorg or a contract state change. Invalidation logic exists (see the reorg-aware invalidation issue) but is not covered by targeted tests.

This issue adds cache invalidation tests: proof cached at ledger L; reorg rolls back past L → cache entry dropped and next verification refetches; contract state changes within the cache TTL → entry invalidated; concurrent read/refetch during invalidation → no torn responses; TTL expiry → natural refetch.""",
        "requirements": """- Test reorg invalidation: cached entry at ledger L, reorg detected past L, entry purged, next verification refetches and returns current state.
- Test state-change invalidation: state change within TTL invalidates the entry and triggers refetch.
- Test TTL expiry: entry expires naturally and verification refetches without error.
- Test concurrency: simultaneous verification and invalidation for the same escrow never yields a stale or torn response.
- Wire into `pnpm test:unit` with coverage at 80%+ for cache invalidation logic.""",
        "branch": "test/escrow-proof-cache-invalidation",
        "labels": "backend,testing,smart-contract,high"
    },
    # ══════════════════════════════════════════════════════════════════════════
    #   MILESTONE 3 — DELIVERY PROOF VERIFICATION / QR HANDOFF (SAFEGUARDS)
    # ══════════════════════════════════════════════════════════════════════════
    {
        "title": "[Feature] Handoff token revocation blacklist",
        "directory": "backend/src/services/handoffTokenService.ts",
        "goal": "Allow admins to revoke a handoff token before expiry via a hashed blacklist.",
        "description": """Once a handoff token is generated it stays valid until expiry, even if it was issued in error, leaked, or tied to a cancelled delivery. There is currently no way to invalidate a specific token before its natural expiry.

This feature adds a revocation blacklist: admins can revoke a token (by token id or delivery), revocations are stored as hashed entries (consistent with the platform's hashing conventions so raw tokens are never stored), and every verification checks the blacklist before accepting a token. Revocation is audited and reversible only by re-issuing a new token.""",
        "requirements": """- Add a `RevokedHandoffToken` model storing a hash of the revoked token plus revocation metadata (reason, admin, timestamp).
- Add admin endpoints to revoke a token by id/delivery and to list revocations; audit every revocation action.
- Hash tokens before storing revocations (never store raw tokens); verification computes the hash and checks the blacklist first.
- Return a typed `token_revoked` error on blacklisted tokens; log the attempt with the delivery id.
- Add tests for revocation, blacklist lookup, hashing, audit logging, and verified-token unaffected paths.""",
        "branch": "feat/handoff-token-revocation",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Handoff token generation rate limiting",
        "directory": "backend/src/middleware/handoffRateLimit.ts",
        "goal": "Limit handoff token generation to prevent flooding and brute-forcing.",
        "description": """Handoff token generation endpoints have no rate limiting, so a compromised or abusive account can generate tokens in bulk, and an attacker can brute-force weak tokens by generating and testing many values.

This enhancement adds configurable rate limits on token generation per delivery and per account (max tokens per window, max generations per delivery), with typed 429 responses and retry-after headers. Limits are per-account and per-delivery, respect admin exemptions, and are logged for review.""",
        "requirements": """- Add rate-limit config for token generation per account and per delivery (`HANDOFF_TOKEN_RATE_LIMIT_MAX`, window).
- Enforce limits at the generation endpoint with typed 429 + `Retry-After`; log violations (account, delivery, IP).
- Support admin exemptions for whitelisted service accounts; expose violation metrics.
- Ensure limits apply per-delivery so one delivery's cap cannot be bypassed by rotating accounts.
- Add tests for limit boundaries, per-delivery caps, exemptions, and throttle responses.""",
        "branch": "enhance/handoff-token-rate-limit",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] Offline handoff flow with deferred on-chain attestation",
        "directory": "backend/src/services/offlineHandoffService.ts",
        "goal": "Allow handoff proof capture when offline and queue the on-chain attestation for later.",
        "description": """Recipients at the drop-off location can be offline (no internet), so the on-chain handoff attestation cannot be submitted at scan time. Today the handoff flow assumes connectivity and would fail for offline recipients.

This feature adds an offline handoff flow: when the client signals offline mode, the scan/proof is captured and recorded off-chain immediately, and the on-chain attestation submission is enqueued to a deferred-attestation queue. When the backend regains connectivity (or the queue job runs), the queued attestation is submitted with the existing retry/backoff and dedup semantics, and the delivery status transitions only after attestation succeeds.""",
        "requirements": """- Add an offline-handoff capture path: record proof + a `pending_attestation` flag on the delivery without requiring RPC.
- Add a deferred-attestation queue (reusing the event-retry/DLQ patterns) that submits on-chain attestations with retry/backoff and idempotency.
- Deliveries remain in `awaiting_attestation` until the attestation succeeds; expose that state in delivery status responses.
- Support an admin/ops endpoint to inspect and manually trigger pending attestations.
- Add tests for offline capture, queue processing, idempotent submission, and status transition after attestation.""",
        "branch": "feat/offline-handoff-flow",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Offline scan → deferred attestation → status transition E2E",
        "directory": "backend/tests/e2e/offlineHandoffE2E.test.ts",
        "goal": "End-to-end verification of the offline handoff path including queue retry and dedup.",
        "description": """The offline handoff flow (capture offline → enqueue attestation → submit later → transition status) must be proven end-to-end: the queue must retry with backoff on failure, dedup must prevent double submission, and the delivery status must transition exactly once after attestation succeeds.

This issue adds an E2E test simulating the full offline path: an offline scan is captured, the attestation job runs against a mocked/flaky RPC (failing then succeeding), and the delivery reaches the correct final state with no duplicate transitions.""",
        "requirements": """- Simulate offline capture, queue the attestation, and run the job against RPC that fails once then succeeds.
- Assert retry/backoff scheduling, idempotent submission (no duplicate on-chain calls), and dedup across retries.
- Assert the delivery status transitions exactly once, from `awaiting_attestation` to the attested state.
- Assert a terminal failure (after max attempts) routes the delivery to a flagged error state for admin review, not a silent drop.
- Wire into the standalone-network test gate and run green.""",
        "branch": "test/offline-handoff-e2e",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Recipient identity binding in handoff attestation",
        "directory": "backend/src/services/handoffAttestationService.ts",
        "goal": "Bind the verifying recipient's identity into the handoff attestation for stronger proof.",
        "description": """Handoff attestations record that a scan occurred but not *who* performed it. For dispute resolution and auditability, the proof should include the verifying recipient's identity (wallet/account or verified user id) so it is clear who accepted the package.

This feature binds recipient identity into the attestation: the scan records the recipient's authenticated identity (or wallet address when authenticated via wallet), the attestation payload includes a recipient field, and the identity is surfaced on the public proof page and audit trail. Guest/unauthenticated scans are marked `unverified_identity`.""",
        "requirements": """- Capture the recipient's identity at scan time: authenticated user id and/or wallet address; mark guests `unverified_identity`.
- Include the recipient identity in the attestation payload and on-chain submission metadata.
- Surface the recipient on the proof page and audit trail; respect PII-masking for display.
- Reject identity spoofing (identity must come from the authenticated session, not client input).
- Add tests for identity capture, attestation payload, display, and spoof rejection.""",
        "branch": "feat/handoff-recipient-binding",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Handoff geofence validation",
        "directory": "backend/src/services/handoffGeofenceService.ts",
        "goal": "Validate the handoff scan location against the delivery drop-off coordinates.",
        "description": """A handoff scan can be performed from anywhere; there is no check that it happened near the delivery's drop-off location, which weakens proof integrity (a driver could mark handoff without being at the destination).

This enhancement adds geofence validation: the scan's location (from the authenticated device payload) is compared against the delivery's drop-off coordinates with a configurable radius; scans outside the radius are rejected with a typed error (or flagged, per configuration). The radius is configurable per fleet, and missing coordinates are handled with a documented fallback policy.""",
        "requirements": """- Add geofence config (radius, enable/disable per fleet, fallback policy when coordinates are missing).
- Validate scan location vs drop-off coordinates at verification time; reject outside-radius scans with a typed `out_of_geofence` error.
- Support a flag-only mode that records the geofence violation without blocking the scan (configurable).
- Use the existing routing/geo utilities for distance computation; handle missing scan coordinates per the fallback policy.
- Add tests for inside/outside/boundary cases, missing coordinates, and flag-only mode.""",
        "branch": "enhance/handoff-geofence",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] Bulk handoff token family (multi-package single-scan handoff)",
        "directory": "backend/src/services/handoffTokenFamilyService.ts",
        "goal": "Let one verified scan attest multiple linked packages for the same recipient.",
        "description": """A recipient may receive several packages in one visit, but today each package requires its own handoff token and scan. This is friction for multi-package drop-offs and creates inconsistent proof for packages delivered together.

This feature introduces a handoff token family: a single parent token binds multiple package/delivery tokens, one verified scan attests all linked packages, and each package transitions together with a shared attestation reference. Family membership is validated at generation (same recipient/drop-off) and enforced at verification.""",
        "requirements": """- Add a token-family model: parent token + linked delivery tokens, all sharing recipient and drop-off context.
- Add family-aware generation and verification: one scan attests all linked deliveries with a shared attestation id.
- Enforce family constraints (same recipient/drop-off, bounded family size) at generation and verification.
- Surface family attestation on each delivery's proof page with a shared reference.
- Add tests for family generation, single-scan attestation, constraint enforcement, and per-delivery proof rendering.""",
        "branch": "feat/handoff-token-family",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Handoff attestation retry queue tests",
        "directory": "backend/tests/unit/services/handoffAttestationQueue.test.ts",
        "goal": "Verify the attestation retry queue: backoff, idempotency, terminal failure, and DLQ routing.",
        "description": """The deferred/retry attestation queue must behave correctly under failure: retry with backoff, submit idempotently, and route terminal failures to the DLQ for admin review (consistent with the event-retry patterns). None of these behaviors are currently unit-tested in isolation.

This issue adds queue behavior tests: scheduled retries with backoff, no duplicate submissions on retry, terminal-failure DLQ routing, and clean recovery when the queue is processed after a restart.""",
        "requirements": """- Test backoff scheduling: failed attempts are retried at the configured intervals, not immediately.
- Test idempotent submission: a retried attestation is not submitted twice on-chain (dedup guard honored).
- Test terminal failure (max attempts) routes to the DLQ with error context preserved.
- Test restart recovery: a half-processed queue resumes without losing or duplicating entries.
- Run `pnpm test:coverage` on the queue module at 80%+.""",
        "branch": "test/handoff-attestation-queue",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] PoD upload EXIF stripping + metadata sanitization",
        "directory": "backend/src/services/proofOfDeliveryService.ts",
        "goal": "Strip EXIF/GPS and metadata from proof-of-delivery uploads before storage.",
        "description": """Proof-of-delivery photos often contain EXIF metadata including GPS coordinates and device information, which is stored as-is today. This leaks location and device data beyond what the platform intends to expose, raising privacy and safety concerns.

This feature sanitizes PoD uploads: before storage, EXIF and other metadata are stripped from images (via a sanitization library), dimensions are validated, and a sanitized copy is stored in place of the original. The feature works with the existing MIME allow-list and storage service, and is applied to new uploads (with a documented migration path for existing files if required).""",
        "requirements": """- Integrate an image-metadata sanitization step into the PoD upload path that strips EXIF/GPS before persistence.
- Preserve image quality/size expectations (re-encode if needed) and validate dimensions post-strip; fail typed errors on corrupt images.
- Store only the sanitized file; log sanitization events (fields removed) without logging sensitive values.
- Expose a config flag to enable/disable stripping; document the behavior in the PoD docs.
- Add tests for EXIF removal, corrupt-image handling, dimension validation, and config toggling.""",
        "branch": "feat/pod-exif-stripping",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Handoff status webhook events (issued/verified/expired/revoked)",
        "directory": "backend/src/services/handoffWebhookEvents.ts",
        "goal": "Emit webhook events for every handoff lifecycle state for programmatic visibility.",
        "description": """Handoff lifecycle transitions (issued, verified, expired, revoked) are only observable via API polling. Merchants and fleets that integrate programmatically need event-driven visibility into handoffs.

This enhancement emits webhook events for handoff states through the existing webhook service: `handoff.issued`, `handoff.verified`, `handoff.expired`, `handoff.revoked`. Each event carries delivery id, token id (hashed), state, and relevant metadata, respects subscriber scoping, and flows through the existing retry/backoff and delivery-attempt logging.""",
        "requirements": """- Emit typed webhook events on each handoff state transition through the webhook service with HMAC signing and retry semantics.
- Include delivery id, hashed token id, state, timestamps, and outcome-specific metadata in each event.
- Respect subscriber scoping so only subscribers for the relevant delivery/fleet receive the event.
- Document the event schemas in the webhook docs; add metrics for emitted handoff events.
- Add tests for emission on each transition, payload shape, scoping, and delivery failure handling.""",
        "branch": "enhance/handoff-webhook-events",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Handoff token brute-force and rate-limit behavior tests",
        "directory": "backend/tests/unit/services/handoffBruteForce.test.ts",
        "goal": "Verify brute-force attempts are throttled and anti-replay holds under simulated attacks.",
        "description": """Handoff verification must resist brute-force probing of tokens and replay attempts. Rate limits and anti-replay guards exist, but their behavior under simulated attack is untested.

This issue adds tests simulating brute-force and replay attacks: repeated invalid-scan attempts trigger rate limiting (typed 429), blacklisted/revoked tokens are rejected, reused tokens are rejected by anti-replay, and legitimate scans remain unaffected when the limits are not exceeded.""",
        "requirements": """- Simulate N invalid scans beyond the limit and assert rate-limit enforcement (429 + retry-after) and logging.
- Simulate brute-force attempts across accounts/IPs and assert per-account/per-IP isolation of limits.
- Assert anti-replay rejects reused tokens and revoked/blacklisted tokens are rejected with typed errors.
- Assert legitimate scans within limits succeed with no added latency spikes.
- Run `pnpm test:coverage` on the verification module at 80%+.""",
        "branch": "test/handoff-brute-force",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] QR signing key rotation with dual-key validation window",
        "directory": "backend/src/services/qrSigningService.ts",
        "goal": "Rotate the QR signing key without breaking tokens issued under the previous key.",
        "description": """QR handoff tokens are signed with a backend key. When the key is rotated (leak, policy, or schedule), existing valid tokens signed with the old key would be rejected, breaking in-flight handoffs.

This feature adds QR signing-key rotation with a dual-key validation window: keys are versioned, rotation is admin-triggered with a configurable overlap window where tokens signed by the old key remain valid, and verification accepts the active and previous key during the window before enforcing the new key. Rotation is audited and token payloads carry a key-version hint.""",
        "requirements": """- Model versioned QR signing keys with activation timestamps; store only active/previous key material per security conventions.
- Add an admin rotation endpoint starting the overlap window; audit rotation events.
- Verification accepts tokens signed by active or previous key within the overlap window; older keys are rejected with a typed error.
- Include a key-version hint in token payloads so verification can choose the right key without probing all.
- Add tests for rotation, overlap validity, expiry of old keys, and audit logging.""",
        "branch": "feat/qr-signing-key-rotation",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Handoff verification latency SLA metrics",
        "directory": "backend/src/services/metricsService.ts",
        "goal": "Track handoff verification latency and success rate for operational visibility.",
        "description": """There are no metrics for handoff verification performance, so regressions in scan-to-verified latency or success rate go unnoticed until users complain.

This enhancement adds handoff verification metrics: `handoff_verify_duration_seconds` (histogram p50/p95/p99), `handoff_verify_result_total{result}` (verified/rejected/expired/revoked/rate-limited), and `handoff_verify_success_rate` gauge. Metrics are emitted from the verification service and documented for ops dashboards.""",
        "requirements": """- Instrument the handoff verification path with latency histograms and result counters (verified/rejected/expired/revoked/rate-limited).
- Emit a success-rate gauge computed over a rolling window; keep label cardinality bounded.
- Document the metrics in the ops docs; add tests asserting emission and label correctness under simulated outcomes.
- Ensure metrics are consistent across the socket and REST verification paths if both exist.
- Wire into the existing `/metrics` endpoint without duplicating instrumentation.""",
        "branch": "enhance/handoff-sla-metrics",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] PoD content-type + magic-bytes deep validation",
        "directory": "backend/src/services/proofOfDeliveryService.ts",
        "goal": "Validate PoD uploads by magic bytes and dimensions so renamed executables cannot pass as images.",
        "description": """The PoD upload path currently relies on the declared MIME/content type. A malicious actor can rename a non-image file (e.g., an executable) with an image extension and upload it as a proof, bypassing the allow-list and storing dangerous content.

This feature adds deep validation: uploaded files are inspected for actual magic bytes (file signatures), validated against allowed image types, and checked for valid dimensions (via the image parser) before storage. Files that fail magic-byte or dimension checks are rejected with a typed error and logged as a security event.""",
        "requirements": """- Add magic-byte sniffing for allowed image types (JPEG/PNG/WebP at minimum) and reject mismatches (extension vs content) with a typed error.
- Validate image decodability and dimensions; reject corrupt or zero-dimension files.
- Integrate into the upload path before storage and log security-relevant rejections with hashes.
- Add config for allowed types and max dimensions; keep the existing MIME allow-list as a first gate.
- Add tests for renamed executables, corrupt files, valid images, and config behavior.""",
        "branch": "feat/pod-magic-bytes-validation",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Geofence handoff validation tests",
        "directory": "backend/tests/unit/services/handoffGeofence.test.ts",
        "goal": "Verify geofence validation accepts/rejects scans correctly around the boundary.",
        "description": """Geofence validation (see the geofence enhancement issue) must be proven correct: scans inside the radius accepted, outside rejected, and boundary/edge cases (missing coordinates, disabled config, fleet overrides) handled per the documented policy.

This issue adds geofence tests: exact-boundary distance computation, inside/outside acceptance and rejection, missing scan coordinates fallback, per-fleet radius overrides, and flag-only mode behavior.""",
        "requirements": """- Test distance computation at the exact radius boundary (floating-point tolerance defined).
- Test inside-radius acceptance, outside-radius rejection with typed `out_of_geofence` error.
- Test missing scan coordinates per the configured fallback policy (reject or flag-only).
- Test per-fleet radius overrides and disabled-config passthrough.
- Run `pnpm test:coverage` on the geofence module at 80%+.""",
        "branch": "test/handoff-geofence",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Enhancement] QR generation audit trail",
        "directory": "backend/src/services/qrAuditService.ts",
        "goal": "Record who generated each handoff token, for which delivery, and when.",
        "description": """There is no record of who generated a handoff token. Investigating token abuse, leaked tokens, or disputed handoffs requires guessing provenance from logs.

This enhancement records a QR-generation audit trail: every generation writes who (account), what (delivery id), when, and the generation context (IP, endpoint, reason) to the audit service, without storing the raw token. Audit entries are queryable by admin, retained per platform policy, and exported per the audit conventions.""",
        "requirements": """- Write an audit entry on every token generation: account, delivery id, timestamps, context (IP, endpoint, reason) — never the raw token.
- Add admin query support for generation audit by account/delivery/date with pagination.
- Align retention with the existing audit-service conventions; expose export via the audit export tooling.
- Log anomalous generation patterns (e.g., generation bursts) as security events.
- Add tests for audit writes, query filters, retention, and raw-token exclusion.""",
        "branch": "enhance/qr-generation-audit",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Feature] Completion-gating fallback grace period on contract downtime",
        "directory": "backend/src/services/deliveryCompletionService.ts",
        "goal": "Apply a configurable grace period when the contract is unreachable at completion time.",
        "description": """Delivery completion gating requires an on-chain attestation, but when the contract/RPC is down at completion time, the delivery is stuck with no defined fallback, blocking the driver and recipient operationally.

This feature adds a completion-gating fallback: when the contract is unreachable, a configurable grace period allows the delivery to be marked complete with a `pending_attestation` flag, and a backfill job submits the attestation when the contract recovers. The grace period is configurable, admin-overridable, and its use is prominently surfaced and audited.""",
        "requirements": """- Add grace-period config (`DELIVERY_COMPLETE_GRACE_MS`) and a downtime-detection check at completion time.
- During an outage, allow completion with a `pending_attestation` flag; backfill the attestation via the deferred-queue when the contract recovers.
- Ensure no double-completion: once attested, the completion state is terminal; pending state is visible in delivery responses.
- Audit and surface grace-period completions on the admin dashboard with a distinct status.
- Add tests for outage completion, grace expiry, backfill, and double-completion prevention.""",
        "branch": "feat/completion-grace-period",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Testing] Fallback grace-period behavior tests during simulated outage",
        "directory": "backend/tests/e2e/completionGracePeriod.test.ts",
        "goal": "Verify completion-gating fallback under simulated contract downtime.",
        "description": """The completion-grace-period fallback (see the grace-period feature issue) must be proven end-to-end: during a simulated contract outage the delivery completes within the grace window with a pending flag, the backfill job submits the attestation after recovery, and no double-completion occurs.

This issue adds an E2E test simulating the outage → grace completion → recovery → backfill → attested sequence.""",
        "requirements": """- Simulate contract/RPC outage at completion time and assert the delivery completes with `pending_attestation` within the grace window.
- Simulate recovery and assert the backfill job submits the attestation and transitions the delivery to attested (terminal).
- Assert no double-completion (a second completion attempt is rejected/idempotent).
- Assert grace-expiry path: if the grace window lapses with no outage resolution, the delivery reverts to the failed-pending state with admin visibility.
- Wire into the standalone-network test gate and run green.""",
        "branch": "test/completion-grace-period",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Handoff verification public analytics",
        "directory": "backend/src/services/handoffAnalyticsService.ts",
        "goal": "Expose handoff funnel metrics (generated → scanned → verified → completed) for admins.",
        "description": """There is no aggregate visibility into the handoff funnel — how many tokens were generated, scanned, verified, or led to completion — so the team cannot measure handoff health or spot drop-off stages (e.g., many generated but few verified).

This feature adds handoff analytics: aggregated funnel metrics over configurable time windows (generated, scanned, verified, completed, expired, revoked counts; conversion rates), exposed via an admin analytics endpoint and dashboard-compatible payloads. Metrics are computed from the existing audit/event data with no raw token exposure.""",
        "requirements": """- Compute funnel metrics over configurable windows (day/week/month): generated, scanned, verified, completed, expired, revoked counts and conversion rates.
- Add an admin analytics endpoint returning the funnel with date buckets and trend data.
- Derive metrics from the audit trail and event logs (no raw token storage); keep computation efficient (aggregation, not per-token scans).
- Document metric definitions; add tests for aggregation correctness, windowing, and empty-window behavior.""",
        "branch": "feat/handoff-public-analytics",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Handoff token family limits and per-delivery generation caps",
        "directory": "backend/src/services/handoffTokenFamilyService.ts",
        "goal": "Enforce configurable caps on token families and per-delivery generation counts.",
        "description": """Token families and per-delivery generation are unbounded, allowing token spam (many families or many tokens for one delivery) that burdens verification and muddies the audit trail.

This enhancement adds configurable caps: a max family size (linked deliveries per family) and a max total generations per delivery. Exceeding a cap returns a clear typed error. Low-risk policy guardrail with no schema changes, fully configurable per environment.""",
        "requirements": """- Add config for max family size and max generations per delivery (`HANDOFF_MAX_FAMILY_SIZE`, `HANDOFF_MAX_GENERATIONS_PER_DELIVERY`).
- Enforce caps at family creation and token generation; return typed errors with the violated cap and current count.
- Log cap violations as security events; expose violation metrics.
- Ensure caps interact correctly with the existing rate limits (both apply independently).
- Add tests for cap enforcement, boundary values, clear errors, and config behavior.""",
        "branch": "enhance/handoff-family-caps",
        "labels": "backend,enhancement,smart-contract,medium"
    },
    # ══════════════════════════════════════════════════════════════════════════
    #   MILESTONE 4 — BLOCKCHAIN EVENT LISTENERS / WEBSOCKET FEEDS (SCALING)
    # ══════════════════════════════════════════════════════════════════════════
    {
        "title": "[Feature] Event feed history archive query API",
        "directory": "backend/src/controllers/eventArchiveController.ts",
        "goal": "Query historical on-chain events from the archive by topic/delivery/contract.",
        "description": """The live WebSocket feed only exposes current events; past events (after the cursor window) are only in the EventLog archive with no dedicated query API. Consumers that need history — audits, dashboards, reconciliation — must scrape EventLog directly.

This feature adds an event archive query API: `GET /api/v1/events` with filters (topic, contract, delivery, ledger range, date range) and pagination, returning archived on-chain events in the same typed contract used by the live feed (including version and correlation ids). The API is paginated, rate-limited, and documented alongside the feed.""",
        "requirements": """- Add a REST endpoint to query archived events with filters (topic, contract, delivery, ledger range, date range) and cursor-based pagination.
- Return events in the typed feed contract (same schema/versioning as live frames) with archive metadata (archivedAt, source batch).
- Rate-limit and page the endpoint to protect the archive; support compact field selection for large results.
- Document the API in the socket/event docs; add metrics for archive query latency and volume.
- Add tests for filters, pagination, typed contract conformance, and rate limiting.""",
        "branch": "feat/event-archive-api",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Socket reconnection with JWT refresh token rotation",
        "directory": "backend/src/sockets/socketAuth.ts",
        "goal": "Rotate access tokens during socket reconnection so long-lived feeds survive expiry.",
        "description": """Long-lived WebSocket feeds use access tokens that expire; on expiry the connection drops and the client must re-authenticate from scratch, losing feed state and cursors.

This enhancement adds socket reconnection with refresh-token rotation: on access-token expiry, the client exchanges a valid refresh token for a new access token (and rotated refresh token) within the socket handshake, preserving the connection's subscription state and cursor. Rotation follows the existing refresh-token security conventions (HttpOnly cookies or secure storage).""",
        "requirements": """- Add a socket-level re-auth flow: on `access_token_expired`, the client presents a refresh token and receives a rotated access token + refresh token.
- Preserve subscription state and cursor across re-auth (no replay of the full stream unless requested).
- Enforce refresh-token rotation semantics (old refresh token invalidated on use) and revocation on logout.
- Log rotation events and expose metrics (`socket_reauth_total`, `socket_reauth_failed_total`).
- Add tests for successful rotation, expiry handling, replay preservation, and failed-rotation teardown.""",
        "branch": "enhance/socket-jwt-rotation",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Event feed stress test with mixed event-type payloads",
        "directory": "backend/load-tests/socket-event-mixed.js",
        "goal": "Prove the feed handles mixed event types under load without payload corruption or ordering violations.",
        "description": """Load tests so far push a single event type; real traffic mixes escrow, delivery, dispute, and reputation events concurrently. Mixed-type stress can expose payload-contract violations or ordering issues invisible in single-type tests.

This issue adds a stress test pushing mixed event families to many concurrent consumers, asserting: no payload corruption (each frame validates against its typed contract), no per-topic ordering violations, bounded latency/memory, and correct room isolation.""",
        "requirements": """- Push a mixed stream (escrow/delivery/dispute/reputation) at sustained volume to many concurrent consumers.
- Assert every frame validates against its event-type contract (conformance check per frame).
- Assert per-topic ordering holds (per-event-family sequence monotonic per room) under load.
- Assert bounded latency (p95 within budget) and memory; no dropped frames.
- Provide a CI-friendly reduced variant (e.g., 1k consumers, shorter window).""",
        "branch": "test/event-feed-mixed-stress",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Consumer acknowledgment (ack/nack) protocol",
        "directory": "backend/src/sockets/consumerAck.ts",
        "goal": "Add optional ack/nack so the server knows a feed event was received and can redeliver on nack.",
        "description": """The feed is fire-and-forget: the server has no way to know a consumer actually received a frame, so an event lost in transit is never redelivered. For critical events (escrow releases, dispute outcomes), consumers need delivery guarantees.

This feature adds an optional ack/nack protocol: consumers in ack mode send `ack` (received) or `nack` (failed, redeliver) per event id; unacked events within a window are redelivered per a configurable policy, and repeated nacks route the event to the consumer DLQ (see the WS DLQ issue). The protocol is opt-in and off by default to preserve low-latency fire-and-forget for non-critical streams.""",
        "requirements": """- Add opt-in ack/nack per connection/topic: server tracks in-flight event ids awaiting ack, with a configurable unacked window.
- Redeliver unacked/nacked events per policy (bounded retries); route repeated nacks to the consumer DLQ.
- Keep the default fire-and-forget path unchanged and at zero overhead when ack mode is off.
- Add metrics: in-flight acks, nack rate, redelivery count, DLQ-routed count.
- Add tests for ack/nack flows, redelivery policy, DLQ routing, and default-path passthrough.""",
        "branch": "feat/consumer-ack-protocol",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Redis pub/sub fan-out for multi-instance socket servers",
        "directory": "backend/src/sockets/redisFanout.ts",
        "goal": "Broadcast on-chain events consistently across multiple Socket.IO instances via Redis pub/sub.",
        "description": """The socket layer is single-instance today. When scaled to multiple Socket.IO instances (a Phase 4 scaling concern), a client connected to instance A would miss events published by instance B unless fan-out is centralized.

This enhancement adds Redis pub/sub fan-out: the event feed publishes each on-chain event to a Redis channel, every socket instance subscribes and broadcasts to its own clients, and room membership is shared so a delivery room is consistent across instances. Deduplication and ordering are preserved per instance.""",
        "requirements": """- Publish feed events to a Redis pub/sub channel from the ingestion/feed layer; each instance subscribes and fans out locally.
- Maintain cross-instance room membership (Redis-backed room registry) so rooms work consistently across instances.
- Preserve per-topic ordering and dedup per instance; handle subscriber lag and reconnect with replay.
- Add config to enable/disable fan-out and metrics: publish/subscribe counts, cross-instance delivery rate.
- Add tests for multi-instance fan-out (two instances, same room, exactly-once delivery) and failure recovery.""",
        "branch": "enhance/redis-fanout-multi-instance",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Multi-instance fan-out tests",
        "directory": "backend/tests/integration/sockets/redisFanout.test.ts",
        "goal": "Verify two socket instances deliver events to all clients in the same room exactly once.",
        "description": """Redis fan-out must be proven correct across instances: when an event is published, clients connected to *different* instances but in the *same* room must each receive it exactly once, in order, with no cross-room leakage.

This issue adds integration tests running two socket instances against a shared Redis: publish events, connect clients across both instances in the same room and in different rooms, and assert exactly-once in-order delivery per client and correct isolation.""",
        "requirements": """- Boot two socket instances sharing Redis; connect clients in the same room on both instances and in a different room.
- Publish events and assert every same-room client receives each event exactly once, in order, regardless of instance.
- Assert cross-room isolation (clients in other rooms receive nothing) and no duplicate delivery across instances.
- Test instance failure/recovery: a downed instance reconnects and resumes fan-out without duplicates.
- Wire into `pnpm test:integration` (Redis available) and run green.""",
        "branch": "test/multi-instance-fanout",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Per-topic strict ordering guarantees (sequence numbers)",
        "directory": "backend/src/services/eventFeedService.ts",
        "goal": "Assign per-topic sequence numbers so consumers can detect gaps and verify strict ordering.",
        "description": """Consumers cannot currently detect a missed feed event: if a frame is lost, there is no way to know. Strict ordering needs a contract that lets consumers verify completeness.

This feature assigns per-topic monotonic sequence numbers to streamed events (and to archive records), embedded in each frame. Consumers can detect gaps (missing sequence) and request replay (via the cursor-replay mechanism) or reconnection. Sequence numbers are stable across redeliveries of the same event.""",
        "requirements": """- Assign per-topic monotonic `seq` numbers to feed frames and archive records; embed in the typed frame contract.
- Keep `seq` stable across redeliveries of the same event (derived from ledger + event index or a persisted counter).
- Support gap detection documentation: consumers compare expected vs received seq; expose replay-on-gap guidance.
- Backfill `seq` for existing archive records (migration) without breaking the feed.
- Add tests for sequence monotonicity, gap detection, and stability across redelivery.""",
        "branch": "feat/event-sequence-numbers",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Event feed compression (optional binary/protobuf encoding)",
        "directory": "backend/src/sockets/feedCodec.ts",
        "goal": "Offer a compact binary encoding for high-throughput consumers while keeping JSON default.",
        "description": """High-throughput consumers (fleet dashboards, analytics pipelines) push large JSON payloads over the socket, consuming bandwidth. A compact encoding would cut bandwidth meaningfully, but every consumer must still decode safely.

This enhancement adds an optional binary/protobuf encoding: on connection, the client negotiates JSON or binary; binary frames use a versioned protobuf schema derived from the event contracts, and the server validates frame conformance identically in both modes. JSON remains the default; binary is opt-in.""",
        "requirements": """- Add a content-negotiation step on connect (JSON default, binary opt-in) with a typed capability handshake.
- Define a protobuf/binary schema per event family (generated from the typed contracts); encode/decode with validation on both sides.
- Ensure the same contract conformance tests pass in both encodings; log and reject non-conforming binary frames.
- Add metrics: bytes sent per encoding, encode/decode error counts.
- Add tests for negotiation, round-trip fidelity, conformance parity, and malformed-frame rejection.""",
        "branch": "enhance/event-feed-compression",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Ordering + dedup conformance tests under reconnect storms",
        "directory": "backend/tests/integration/sockets/reconnectStorm.test.ts",
        "goal": "Simulate mass reconnects and assert no loss, no duplicates, and correct ordering across the boundary.",
        "description": """Under a reconnect storm (many clients dropping and reconnecting), the feed must deliver each event exactly once in order across the reconnect boundary. Cursor replay and dedup must hold under concurrency.

This issue adds integration tests simulating mass reconnect: clients disconnect/reconnect at randomized points while the feed streams, then final state is compared against a never-disconnected baseline — no loss, no duplicates, correct ordering, and correct cursor replay.""",
        "requirements": """- Simulate many clients reconnecting at randomized offsets while events stream; track per-client received sets.
- Assert each client's received set equals the baseline exactly (no loss, no duplicates) in order.
- Assert cursor replay across the reconnect boundary is gapless (no event missed or doubled at the boundary).
- Assert server stability: reconnect storms do not crash or degrade other consumers (bounded latency/memory).
- Wire into `pnpm test:integration` and run green.""",
        "branch": "test/reconnect-storm",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Frontend WS client reference library + typed hooks docs",
        "directory": "backend/src/clients/eventFeedClient.ts",
        "goal": "Provide a typed reference client and documented hooks so consumers integrate the feed consistently.",
        "description": """There is no official client library or documented integration pattern for the on-chain event feed, so each consumer reinvents connection, cursor, and subscription handling, increasing bug risk and drift.

This feature adds a typed reference client library: a small TS client exposing connect (with re-auth and cursor), subscribe/unsubscribe, ack mode, and typed event handlers, plus documented React hooks patterns (subscribe by topic, snapshot+live, reconnect handling) and a usage guide in the socket docs.""",
        "requirements": """- Publish a typed reference client (`eventFeedClient.ts`) covering connect, re-auth, cursor replay, subscribe/unsubscribe, ack mode, and typed handlers.
- Document React hooks usage patterns (topic subscription, snapshot+live, reconnect) in the socket docs with runnable examples.
- Ensure the client is tested against the server contracts (conformance) and versioned with the feed schema.
- Add metrics/telemetry hooks for consumer-side observability (connection health, lag).
- Add tests for the client's state machine: connect, re-auth, reconnect, unsubscribe, and error paths.""",
        "branch": "feat/event-feed-client-library",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Event feed latency/health dashboard metrics",
        "directory": "backend/src/services/metricsService.ts",
        "goal": "Expose feed latency, active consumers per topic, and delivery failure rates for dashboards.",
        "description": """There is no consolidated set of feed health metrics: operators cannot see end-to-end feed latency (event → broadcast), active consumers per topic, or delivery failure rates on a single dashboard.

This enhancement adds feed health metrics: `event_feed_broadcast_latency_seconds` (event ingested → frame broadcast), `event_feed_active_consumers{topic}`, `event_feed_delivery_failures_total{topic}`, and `event_feed_connection_duration_seconds`. Metrics are documented and wired into the admin live channel where relevant.""",
        "requirements": """- Instrument broadcast latency (ingest → broadcast), active consumers per topic, delivery failures, and connection durations.
- Keep label cardinality bounded (topic, not per-delivery, unless required); document each metric.
- Emit via the existing `/metrics` endpoint and expose the key ones on the admin live channel.
- Add tests asserting metric emission and value correctness under simulated load and failures.
- Wire into dashboards docs with example PromQL queries.""",
        "branch": "enhance/event-feed-health-metrics",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Ledger reorg handling tests",
        "directory": "backend/tests/unit/sockets/reorgHandling.test.ts",
        "goal": "Verify streamed events respond correctly to ledger rollback (replayed/compacted events).",
        "description": """A ledger reorg can replay or compact events, and the feed must not mislead consumers with stale broadcasts. Current reorg handling is untested, so consumers can act on events that no longer reflect chain truth.

This issue adds reorg-handling tests: when a reorg is detected, affected streamed events are flagged/replayed according to the documented policy, consumers receive a reorg notification with corrected state, and no terminal event is broadcast without the correct post-reorg confirmation.""",
        "requirements": """- Simulate a reorg affecting previously streamed events and assert the feed emits a reorg notification with affected event ids and corrected state.
- Assert replayed/corrected events follow the confirmation-count policy (see confirmation metadata issue) and never present stale state as final.
- Assert dedup handles re-broadcast after reorg (no duplicate terminal processing downstream).
- Test the no-reorg path (events stream normally with no spurious notifications).
- Wire into `pnpm test:unit` with coverage at 80%+ for reorg logic.""",
        "branch": "test/ledger-reorg-handling",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Dead-letter queue for undeliverable WS events (admin retry)",
        "directory": "backend/src/sockets/wsDeadLetterService.ts",
        "goal": "Route events that exhaust socket delivery attempts to a WS DLQ with admin retry.",
        "description": """Events that exhaust delivery attempts to a consumer (max retries reached, connection permanently lost) are currently dropped silently. Admins cannot inspect or retry them.

This feature adds a WebSocket dead-letter queue: undeliverable events (with consumer, topic, payload, error, attempt count) are persisted to a WS DLQ, exposed via an admin API for inspection, and re-queueable to the consumer's pending delivery (or the archive) once resolved. This mirrors the existing webhook/event-log DLQ patterns and integrates with the ack-protocol's repeated-nack routing.""",
        "requirements": """- Add a `WsDeadLetterEvent` model capturing topic, consumer, payload, error, attempts, and timestamps.
- Route terminal delivery failures (and repeated nacks) to the WS DLQ; dedup on event id + consumer.
- Add admin endpoints to list, filter, inspect, re-queue (single/bulk), and delete WS DLQ entries.
- Add metrics: `ws_dlq_total`, `ws_dlq_requeued_total`; alert on DLQ depth thresholds.
- Add tests for DLQ routing, re-queue idempotency, repeated-nack integration, and admin authorization.""",
        "branch": "feat/ws-dead-letter-queue",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Socket auth scope revocation on user ban/suspend",
        "directory": "backend/src/sockets/socketAuth.ts",
        "goal": "Revoke active feed subscriptions immediately when a user is banned or suspended.",
        "description": """When a user is banned or suspended, their access tokens are invalidated for REST, but an already-connected socket feed continues delivering events until the connection drops or the token expires — a security gap.

This enhancement revokes socket access on ban/suspend: the auth service triggers a revocation that force-disconnects the user's active socket connections and blacklists their subscription scope (Redis deny-list), so no further feed events are delivered and reconnects with old credentials fail.""",
        "requirements": """- Integrate ban/suspend events into the socket auth path: revoke connections and deny-list subscription scopes.
- Force-disconnect affected sockets with a typed `revoked` reason; reject reconnects with the old scope.
- Coordinate across instances via Redis deny-list so revocation is effective on all socket instances.
- Log revocation events and expose metrics (`socket_revoked_total` by reason).
- Add tests for ban-triggered disconnect, reconnect rejection, and multi-instance revocation.""",
        "branch": "enhance/socket-ban-revocation",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Auth scope revocation tests",
        "directory": "backend/tests/integration/sockets/scopeRevocation.test.ts",
        "goal": "Verify a banned user loses feed access mid-stream and cannot resubscribe with the old token.",
        "description": """Scope revocation (see the ban-revocation enhancement) must be proven: a banned user's active feed stops immediately, they cannot reconnect or resubscribe with the old token, and other users are unaffected.

This issue adds integration tests: a user is banned mid-stream → frames stop; reconnect with the old token fails; resubscribe with a stale scope is rejected; other users in the same room continue normally.""",
        "requirements": """- Connect a user, stream events, ban them mid-stream, and assert feed frames stop immediately (typed `revoked` disconnect).
- Assert reconnect with the old token fails and resubscribe with a stale scope is rejected.
- Assert other users in the same room/room memberships are unaffected.
- Test ban-lift: after unban, the user can reconnect and resubscribe with fresh credentials.
- Wire into `pnpm test:integration` and run green.""",
        "branch": "test/scope-revocation",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Event feed paginated query API for replays (REST fallback)",
        "directory": "backend/src/controllers/eventReplayController.ts",
        "goal": "Provide a paginated REST fallback for clients that cannot hold a WebSocket.",
        "description": """Some consumers (server-side jobs, restricted networks) cannot maintain a WebSocket and need the same on-chain events via REST with replay semantics.

This feature adds a paginated REST replay API: `GET /api/v1/events/replay` with the same cursor semantics as the socket feed (cursor → next page of events in order), plus optional topic/contract filters. Replay pages share the typed event contract and sequence numbers, so a consumer can switch between socket and REST without semantic drift.""",
        "requirements": """- Add a paginated replay endpoint sharing cursor semantics with the socket feed (opaque cursor, in-order pages).
- Support topic/contract filters and page-size limits; validate cursors (reject stale/forged) per the feed conventions.
- Reuse the archive query backend so socket replay and REST replay return identical event contracts.
- Rate-limit the endpoint; document it in the socket/event docs alongside the archive API.
- Add tests for pagination, cursor validation, filter behavior, and contract conformance.""",
        "branch": "feat/event-replay-rest-api",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Event stream compaction thresholds",
        "directory": "backend/src/services/eventFeedService.ts",
        "goal": "Configure coalescing of redundant intermediate status events without losing final state.",
        "description": """Redundant intermediate status events (multiple `in_progress` heartbeats) are streamed verbatim, consuming bandwidth. Compaction exists but thresholds are not configurable, so operators cannot tune the trade-off between volume and freshness.

This enhancement makes compaction configurable: per-family compaction windows (`EVENT_COMPACTION_WINDOW_MS` per event family), enable/disable flags, and a policy that coalesces redundant stateful events while never dropping terminal events or non-compactable transitions. Coalesced frames carry a `compacted` marker and the latest state.""",
        "requirements": """- Make compaction configurable per event family: window, enable/disable, and max coalesced events per window.
- Enforce the invariant that terminal events (delivered/released/refunded) and non-compactable transitions are never coalesced away.
- Emit `compacted` markers on coalesced frames with the latest state; keep ordering of non-compactable events intact.
- Add metrics: compaction rate per family, events coalesced, terminal events preserved.
- Add tests for config-driven compaction, terminal-event preservation, and marker correctness.""",
        "branch": "enhance/event-compaction-thresholds",
        "labels": "backend,enhancement,smart-contract,high"
    },
    {
        "title": "[Testing] Compaction correctness tests",
        "directory": "backend/tests/unit/services/eventCompaction.test.ts",
        "goal": "Prove compaction never drops terminal events and preserves last-known state for replay.",
        "description": """Compaction must be proven safe: terminal events are never dropped, coalesced frames preserve the last-known state, and replaying clients reconstruct correct final state from the compacted stream.

This issue adds compaction correctness tests: a burst of redundant status events compacts into one latest-state frame; a terminal event in the burst is never lost; a mixed burst (stateful + transitions) preserves both compaction and transition ordering; and a replaying client reconstructs the same final state from the compacted stream as from the uncompacted stream.""",
        "requirements": """- Test redundant-burst compaction: N identical status frames become one `compacted` frame with the latest state.
- Test terminal-event preservation: a terminal event amid a redundant burst is emitted (not coalesced) and appears exactly once.
- Test mixed bursts: stateful events compact while transitions remain in order.
- Test replay equivalence: final reconstructed state from a compacted stream equals the uncompacted baseline.
- Run `pnpm test:coverage` on the compaction module at 80%+.""",
        "branch": "test/compaction-correctness",
        "labels": "backend,testing,smart-contract,high"
    },
    {
        "title": "[Feature] Admin event feed inspector",
        "directory": "backend/src/sockets/adminFeedInspector.ts",
        "goal": "Give admins a live view of any topic/contract feed showing recent broadcasts and consumer health.",
        "description": """Admins cannot inspect what is actually streaming on the event feed: recent broadcasts, active consumers, delivery health, and per-topic lag are not visible in one place, making feed incidents hard to diagnose.

This feature adds an admin event feed inspector: an admin-only view (socket channel + REST snapshot) showing recent broadcast events per topic, active consumers, per-topic lag, and delivery failure counts in real time. It reuses the metrics and admin-live-channel infrastructure and is read-only.""",
        "requirements": """- Add an admin-only inspector channel and REST snapshot endpoint showing recent broadcasts, active consumers, per-topic lag, and delivery failures.
- Reuse existing metrics and admin-live-channel data; keep the inspector read-only (no broadcast control).
- Support filtering by topic/contract and a rolling window; respect admin role and audit access.
- Add metrics for inspector usage; document the inspector in the ops docs.
- Add tests for authorization, payload contents, filtering, and read-only enforcement.""",
        "branch": "feat/admin-feed-inspector",
        "labels": "backend,smart-contract,high"
    },
    {
        "title": "[Enhancement] Event feed graceful degradation mode",
        "directory": "backend/src/services/eventFeedService.ts",
        "goal": "Broadcast cached last-known on-chain statuses (marked stale) when RPC is down.",
        "description": """When Soroban RPC is down, the feed goes silent: consumers receive nothing and cannot distinguish 'no events' from 'pipeline down', which stalls their workflows with no signal.

This enhancement adds a graceful degradation mode: when RPC is unavailable beyond a threshold, the feed broadcasts cached last-known on-chain statuses for subscribed topics, explicitly marked `stale` with the last-known ledger/time, so consumers stay informed. When RPC recovers, live frames resume and stale markers clear. The mode is configurable and rate-limited to avoid broadcasting stale data indefinitely.""",
        "requirements": """- Detect RPC-down beyond a threshold and switch the feed to degradation mode; broadcast cached last-known statuses marked `stale`.
- Include `lastKnownLedger` and `staleSince` in degraded frames; resume live frames (clearing stale markers) on RPC recovery.
- Make the mode configurable (enable/disable, staleness window, broadcast cadence) with per-topic rate limits.
- Emit degradation-mode enter/exit events and metrics (`event_feed_degraded_total`, `event_feed_stale_frames_total`).
- Add tests for mode transitions, stale-marker correctness, recovery, and config behavior.""",
        "branch": "enhance/event-feed-graceful-degradation",
        "labels": "backend,enhancement,smart-contract,high"
    },
]

print("\n════════════════════════════════════════════════════")
print("  📋 GENERATING SWIFTCHAIN BACKEND ISSUES (PHASE 3 — SMART CONTRACT INTEGRATION — BATCH 05)")
print("════════════════════════════════════════════════════")

for issue in ISSUES:
    create_issue(
        title=issue["title"],
        directory=issue["directory"],
        goal=issue["goal"],
        description=issue["description"],
        requirements=issue["requirements"],
        branch=issue["branch"],
        labels=issue["labels"]
    )

print("\n\n════════════════════════════════════════════════════")
print(f"  🎉  All {len(ISSUES)} Issues Creation Attempted!")
print(f"  📌  Repo  : https://github.com/{REPO}/issues")
print("  ✅  Review your issues and assign contributors.")
print("════════════════════════════════════════════════════")
