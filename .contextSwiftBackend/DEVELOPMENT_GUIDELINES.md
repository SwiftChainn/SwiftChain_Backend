# SwiftChain Backend — Development Guidelines

## 🤖 AI Engineering Rules
**CRITICAL:** Future AI agents operating in this codebase MUST adhere to these
rules to maintain architectural integrity.

1. **Strict Layered Architecture (Non-Negotiable):** Implement using the
   **Controller → Service → Repository → Model** pattern. Controllers never
   touch the database directly; services contain business logic; repositories
   abstract Mongoose calls; models define schemas.
2. **Never Import Services Directly Between Layers:** All wiring goes through the
   Awilix DI container (`src/di/`). Do not bypass it with ad-hoc imports of
   singletons.
3. **No Inline Mock Objects / Hardcoded Values:** Response data must come from
   the database or real external integrations. No hardcoded fixtures for
   integration endpoints.
4. **Use the Canonical Middlewares:** Use `src/middleware/authenticate.ts`
   (JWT), `src/middleware/requireRole.ts` (RBAC), `src/middleware/validate.ts`
   (Zod), `src/middleware/requireFeature.ts` (flags). Do NOT reintroduce
   duplicates (`authMiddleware.ts` etc. are legacy).
5. **API Versioning:** All endpoints are versioned under `/api/v1/...`.
6. **Never Run Untrusted Code in CI:** With `pull_request_target` workflows the
   PR author's code must never execute; scan diffs from a trusted base checkout
   (see `.github/workflows/pr-malware-scan.yml` and `scripts/malware-scan.sh`).
7. **Environment:** Use the requested `.env` credentials for real-data
   integration; never commit secrets.

## 🧑‍💻 Coding Standards

### TypeScript
- **Strict Typing:** Avoid `any`. Define explicit interfaces/types; no
  `as unknown as` casts (batch-02 refactor removed those — keep it that way).
- **Typed DTOs:** Map database documents to typed DTOs at the boundary; never
  leak raw Mongo documents into API responses.
- **Prefer union types over enums** for statuses where serialization matters.

### Express / Services
- Controllers: thin — parse/validate request, call service, wrap response with
  `src/utils/responseWrapper.ts` (`sendSuccess`/`sendError`).
- Services: async, throw `AppError` (from `src/utils/AppError.ts`) with proper
  HTTP status codes; no raw `throw new Error` for client-facing paths.
- Validation: Zod schemas in `src/validators/` per domain; mount via
  `validate` middleware.
- Errors: rely on the global error handler (`src/middleware/errorHandler.ts`).

### Database
- Models in `src/models/` with Mongoose; indexes defined for high-frequency
  queries; soft-delete and PII masking conventions followed.
- Access via `src/repositories/` (Repository Pattern); no inline
  `Model.findOne(...)` in controllers.

### Tests
- Unit tests adjacent to code in `__tests__/` or `tests/`; integration tests in
  `tests/integration/`; E2E in `tests/e2e/`.
- Follow existing naming (`*.test.ts`). Coverage thresholds enforced in CI;
  mutation testing via Stryker (`stryker.conf.json`).
- Helpers: `tests/unit/helpers/InMemoryRedis.ts` for Redis-dependent tests.

## 🏗️ File Organization
- **Routes:** `src/routes/*.routes.ts` (or `*.ts` legacy), mounted centrally in
  `src/routes/index.ts`. Do NOT leave orphaned route files unmounted — the
  route-mount smoke test will fail.
- **Controllers:** `src/controllers/*Controller.ts` (canonical names).
- **Services:** `src/services/*.ts`; providers under `src/services/providers/`;
  push under `src/services/push/`.
- **Models:** `src/models/*.ts`; repositories under `src/repositories/`.
- **Indexer handlers:** `src/indexer/*.ts`.
- **Sockets:** `src/sockets/*.ts`.
- **Docs (API):** Swagger paths/schemas in `src/docs/paths.ts`, `schemas.ts`,
  `swagger.ts`; operational docs in `backend/docs/` and `docs/`.

## 🔧 Technical Scope (for new features)
- Node.js / Express, TypeScript (strict)
- MongoDB / Mongoose (via Repository layer)
- Redis (caching, Redlock distributed locking, rate limits)
- Stellar Soroban RPC (`@stellar/stellar-sdk`)
- Socket.IO (real-time), Zod (validation), Awilix (DI), Pino/Winston (logging)
- Jest (unit/integration), Stryker (mutation), k6/Artillery (load)

## 🌿 Branch Naming
- Feature: `feat/<slug>`
- Enhancement: `enhance/<slug>`
- Bug fix: `fix/<slug>`
- Testing: `test/<slug>`
- Docs: `docs/<slug>`
- Refactor: `refactor/<slug>`

## ✅ PR Requirements
- PR must include `Closes #[issue_id]` + work-done summary.
- Must pass CI: lint, typecheck, build, tests, coverage gates.
- Must not touch files covered by CODEOWNERS (`.vscode/`, `.devcontainer/`,
  `package.json` lifecycle scripts, binaries, workflows) without owner review.
- Malware scan must pass on every PR (see `.github/workflows/pr-malware-scan.yml`).
- Proof of work: attach API response screenshot (Postman/browser) or passing
  test output.
