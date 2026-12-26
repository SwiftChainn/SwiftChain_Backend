# SwiftChain Backend — Immediate Context Handoff

> This file captures the current state of the SwiftChain Backend for quick
> context restoration on the next working session.

## What Was Recently Being Worked On
- **Phase 3 issue batch (`create-backend-issues04.py`, 102 issues)** was created
  in `scripts/initialize/` — 4 milestones (Soroban interaction, on-chain escrow
  verification, QR handoff/proof, WebSocket event feeds). **Filed, not yet
  implemented.**
- **Malware-scan CI layer** added:
  - `.github/workflows/pr-malware-scan.yml` — `pull_request_target` workflow with
    two checks: *Resolve trusted PR context* and *Scan untrusted PR changes*
  - `scripts/malware-scan.sh` — signature scanner (droppers, lifecycle hooks,
    .vscode auto-tasks, devcontainer hooks, download-and-exec, obfuscation,
    exfiltration, workflow tampering)
  - `.github/CODEOWNERS` — review required on `.vscode/`, `.devcontainer/`,
    `package.json` lifecycle scripts, binaries/fonts, workflows
- **Merge-conflict resolution** completed earlier on indexer, escrow, dispute,
  auth middleware, routes, and tests (all resolved; pnpm-lock regenerated).
- **Documentation build-out** (batch 02/03): architecture, auth/security,
  escrow/webhook/socket/Stellar references, runbooks, schema, deployment, CI/CD,
  testing, troubleshooting, security policy, data retention.

## Unfinished Tasks
- **Phase 3 implementation** (all 102 filed issues) — see `.contextSwiftBackend/ROADMAP.md`
  for exact ✅/🚧/📝 status. Highest value first:
  1. Milestone 2: on-chain escrow **verification endpoint + reconciliation +
     attestation** (currently only fund/sync/release/status exist)
  2. Milestone 3: **contract-linked QR v2** (v1 HMAC works; no contract link),
     on-chain handoff verification, completion gating
  3. Milestone 4: **WebSocket on-chain event feed** (socket layer exists for
     off-chain milestones only)
- **QR v2 content spec + backward compatibility** (v1 HMAC ↔ v2 contract-linked).
- **Multi-currency escrow**: lock ABI is XLM-only (`currencyService.ts`).
- **Phase 4** (DEX settlement, decentralized reputation, fleet analytics, PWA,
  Redis pub/sub multi-instance sockets) — no issues filed yet.
- **Phase 5** (audit, mainnet, multisig, secret management) — no issues filed yet.

## Blockers
- None currently. Phase 3 implementation depends on:
  - Deployed contracts (dev/testnet) for on-chain verification E2E
  - Soroban RPC reachability from the backend environment

## Next Immediate Steps
1. Review `.contextSwiftBackend/ROADMAP.md` (freshly created).
2. File additional Phase 3 issues if needed (user-driven; generated in chat first).
3. Start Milestone 2 implementation (escrow verification endpoint) — it is the
   highest-value, frontend-visible capability and unblocks QR-handoff work.
4. Continue hardening: malware-scan required status check in branch rules.

## Files Likely Needing Modification Next
- `src/controllers/escrow.controller.ts` / `src/routes/escrow.routes.ts` — add verification endpoint
- `src/services/escrow.service.ts` — verification + reconciliation logic
- `src/utils/qrToken.ts` — v2 contract-linked token format
- `src/services/handoffController.ts` (controller) / delivery service — on-chain handoff
- `src/sockets/` — per-delivery rooms, on-chain event feed
- `.github/workflows/` — required status checks config

## Important Warnings Before Continuing Development
- **Strict Layered Architecture:** Controller → Service → Repository → Model.
  Use the DI container for wiring; no direct service-to-service imports.
- **No Inline Mock Objects / Hardcoded Values** in integration paths.
- **API versioning** under `/api/v1/`.
- **Never run untrusted PR code in CI** (`pull_request_target` discipline).
- **Do not reintroduce duplicate middlewares/controllers** — use the canonical
  `authenticate.ts`, `requireRole.ts`, `validate.ts` and the single
  `delivery.controller.ts` / `escrow.service.ts`.
- **Do not add files to `scripts/initialize/`** without the user's request —
  issue scripts there are for issue creation only.
