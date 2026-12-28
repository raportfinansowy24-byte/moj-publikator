# RF24 publishing architecture decision

- Status: accepted direction, implementation baseline is `main`
- Date: 2026-12-18
- Scope: publisher repository only

## Decision

RF24 publishes approved Shorts through its native provider adapters:
- YouTube Data API (private-only upload)
- TikTok Content Posting API (Direct Post restricted to `SELF_ONLY`)
- Instagram Graph API (Reels container workflow)

Postiz is not an approved runtime dependency, publication target, fallback, or operational requirement. Do not reintroduce Postiz configuration, adapters, endpoints, tests, credentials, or deployment steps.

This decision does not authorize enabling publication, registering webhooks, scheduling sync, applying production migrations, or deploying production changes.

## Verified repository facts

- The current `main` branch contains native YouTube, TikTok, and Instagram publisher modules and native runtime routes.
- The current `main` branch contains mocked end-to-end coverage for the native HTTP handler. The recorded test commit states that no live provider calls were made.
- The PR #29 branch adds a Postiz adapter, Postiz API routes, Postiz-specific tests, and Postiz configuration/documentation. It must not be merged as-is.
- PR #29 also contains independent intake/approval improvements. Those changes require selective extraction and review; rejecting Postiz does not mean discarding the useful intake work.
- Production publisher configuration inventory still includes legacy `POSTIZ_API_URL` and `POSTIZ_AUTO_PUBLISH` names. Their presence is not proof of an active Postiz integration. No production variable was changed as part of this decision.

## Required engineering sequence

1. Preserve the native adapters and their existing safety gates on `main`.
2. Selectively port and review PR #29's intake changes without importing `src/postiz.ts`, Postiz routes, Postiz tests, or Postiz environment variables.
3. Keep generator code and configuration untouched. The generator's unauthenticated assembly read endpoints remain a security blocker; do not enable intake against them until a separately approved protected transfer path is verified.
4. Verify schema/migration compatibility against an isolated database. Production Supabase is not an approved test target while connectivity/schema state is unresolved.
5. Run unit tests, Bun build, Docker build, and mocked native-provider E2E tests. Tests must not call provider APIs or publish media.
6. Review production variable names and remove stale Postiz variables only through an explicitly approved Railway configuration change.
7. Keep all native publication switches false until the owner separately approves controlled live verification.

## Release gates

- Human approval bound to the exact MP4 and metadata checksums.
- Separate account/platform consent where required by the existing implementation.
- Server-side credentials only.
- Durable idempotency records and bounded reconciliation; ambiguous side effects must not be blindly retried.
- Private YouTube upload and TikTok `SELF_ONLY` defaults.
- No scheduler, automatic sync, webhook registration, migration, production deployment, or public post without separate approval.

## PR #29 disposition

PR #29 is not mergeable as submitted because it reintroduces the explicitly rejected Postiz path. Its intake, validation, metadata matching, Telegram race-condition, and QA-report fixes should be extracted into a clean branch based on `main`, then independently tested. Do not close the PR until the useful changes have been accounted for.
