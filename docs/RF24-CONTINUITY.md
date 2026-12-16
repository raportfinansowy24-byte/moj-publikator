# RF24 Shorts — durable project handoff

Last updated: 2026-12-16 (UTC)

GitHub is the durable project record. Re-verify live repository, CI and Railway state before acting.

## Goal and non-negotiable boundaries

Build a separate intake, validation, approval, archive and publishing system for finished Shorts promoting https://raport-finansowy24.pl.

- Do not modify or rebuild the Railway video generator.
- Import finished MP4 files and existing metadata; never regenerate either.
- Validate media, metadata, checksums and duplicates.
- Require explicit Telegram content approval and separate per-platform consent.
- Persist statuses, errors, provider IDs and audit events.
- Use idempotency, authenticated webhooks, bounded reconciliation and server-side secrets.
- Do not apply Supabase migrations, enable schedules, or perform live public publishing without separate explicit owner approval.

## Repository and merged work

Publisher repository: https://github.com/raportfinansowy24-byte/moj-publikator

The original integration PR #4 was closed after its changes were split into smaller, independently tested PRs.

Merged PRs:
- #9 — bounded provider HTTP transport and trusted upload URL validation.
- #10 — archive and provider-state schema, idempotency identity and AES-256-GCM session encryption.
- #11 — helper-only TikTok and Instagram API adapters.
- #13 — approval bound to exact MP4 and metadata checksums.
- #14 — helper-only YouTube private-only resumable adapter.
- #15 — native YouTube runtime publish and reconciliation endpoints.
- #16 — optional Google Drive archive, deduplication and bounded retry.
- #17 — separate Telegram consent per platform and configured account label.
- #18 — durable TikTok publisher helper and encrypted upload session.
- #20 — durable Instagram Reels helper and FINISHED-before-publish gate.
- #21 — native TikTok and Instagram runtime endpoints, Supabase signed media URL and reconciliation.
- #22 — removed legacy Postiz publisher code, endpoints, tests, docs and environment variables.
- #23 — updated architecture/continuity documentation and CI workflows.
- #24 — mocked end-to-end coverage across YouTube, TikTok and Instagram.
- #25 — isolated PostgreSQL 16 migration validation and provider-scoped integration uniqueness.

## Current implementation

- Intake: finished MP4 and exact existing social metadata; validation and duplicate checks.
- Approval: Telegram approval stores SHA-256 for MP4 and metadata; edits after approval invalidate the gate.
- Platform consent: separate Telegram consent for YouTube, TikTok and Instagram, tied to the same approver and configured account label.
- YouTube: private-only resumable upload, durable idempotency row, encrypted session URI, manual reconciliation endpoint.
- TikTok: creator-info query, explicit consent, SELF_ONLY Direct Post, chunk upload, encrypted upload URL, status check and bounded manual resume from provider-confirmed offset.
- Instagram: private Supabase MP4 exposed to Meta only through a one-hour signed URL; durable container ID; media_publish only after FINISHED and a persisted pre-publish marker.
- Google Drive: archives original MP4 and existing JSON metadata sidecar; deduplicates by identity/checksum; disabled by default; max three manual retries.
- Postiz: removed from application code. Two obsolete Railway variables (POSTIZ_API_URL, POSTIZ_AUTO_PUBLISH) were still present at last read, but no longer referenced by the application.
- All native publishing flags default to false. No schedule or automated publishing is enabled.

## Outstanding release blockers

- GitHub issue #26 tracks the unauthenticated generator export endpoints. The generator was audited read-only and not modified.
- GitHub issue #27 tracks missing server-side credentials and Telegram approver identity configuration. The publisher service currently lacks SUPABASE_SERVICE_ROLE_KEY, GENERATOR_SUPABASE_SERVICE_ROLE_KEY, AGENT_API_KEY, TELEGRAM_APPROVER_USER_ID and TELEGRAM_WEBHOOK_SECRET. Provider OAuth credentials are also absent.

1. Supabase migrations are committed and passed ephemeral PostgreSQL 16 CI, but remain unapplied to user Supabase projects. Publisher tables/bucket were absent at last live database verification; re-check before any migration.
2. No verified end-to-end transfer from generator to publisher. All 11 previously observed completed jobs matched one existing metadata record, but production transfer has not been verified.
3. Generator export endpoints GET /api/assembly/job/:jobId and GET /api/assembly/files/:jobId/:filename previously appeared to lack auth middleware. This remains a security blocker for production sync. Do not modify generator without separate explicit approval.
4. Provider tests are mock-based. Real OAuth/account scopes and private test posts still require controlled verification and separate approval.
5. Manus general coding task API bridge is not available in the current connector catalogue; do not claim Manus is executing code.
6. Mocked E2E tests across the three platforms pass. Real isolated Supabase project validation, provider-account tests and monitoring alerts remain to be completed.

## Railway context

Publisher service:
- Project: Bankier Stock Studio (af6ea28f-d6bb-4dac-b382-44f89d79602d)
- Environment: production (6cda09b2-a743-43dd-9eeb-6f8e6283c0c5)
- Service: moj publikator (973c31d9-cf74-44de-90d1-c2a6581424e3)
- Repo: raportfinansowy24-byte/moj-publikator, branch main
- Domain: moj-publikator-production.up.railway.app
- Latest deployment: 6e18b018-d98e-4de5-b8e9-7af557cc2699, SUCCESS, commit 38c0a864b861ccacddf80c952103248d8920e4f8.
- Observability dashboard: https://railway.com/project/af6ea28f-d6bb-4dac-b382-44f89d79602d/observability?environmentId=6cda09b2-a743-43dd-9eeb-6f8e6283c0c5. CPU, memory %, HTTP 5xx and error-log blocks added. Alert monitors could not be created because Railway returned a Pro-only feature restriction; service tracing remains disabled to avoid an unapproved redeploy.
- No publisher volume.
- Obsolete variable names still observed: POSTIZ_API_URL, POSTIZ_AUTO_PUBLISH; no values are stored here.

Generator service (strict read-only boundary):
- Project: Bankier Stock Studio
- Service: Remix-Bankier-Flow-Studio-do-Pixabay (c1c68eac-5c4d-4559-9817-9c2c4bd386ea)
- Repo: raportfinansowy24-byte/Remix-Bankier-Flow-Studio-do-Pixabay, branch main
- Last known deployment: c16818e7-d671-449b-befd-2c2fb0d98210, SUCCESS
- Volume: /app/data, bankier-flow-video-data, 500 MB.
- Never edit this service or its repository as part of publisher work.

## Operating model

Git is the source of truth. Use isolated branches and small PRs. Verify actual commits, CI, tests and artifacts. Keep owner approval gates for destructive actions, production deploys/migrations, schedules, paid services and public publishing.

## Next actions

1. Provision server-side secrets and Telegram approver identity in Railway, without sharing secret values in chat or Git.
2. Resolve generator export endpoint authentication before production intake; do not modify generator until separately approved.
3. Validate migrations against a real isolated Supabase project; do not apply to production without explicit approval.
4. Verify platform OAuth scopes and account labels, then run private-only tests only after explicit approval.
5. Remove obsolete POSTIZ_API_URL and POSTIZ_AUTO_PUBLISH variables from Railway if a safe deletion path becomes available; application code no longer reads them.
6. Add alert monitors if the Railway workspace gains Pro monitor access; the dashboard is already configured.
7. Keep schedules and automatic publishing disabled.

## Recovery rule

Resume from this file and the repository. Never store API keys, OAuth tokens, refresh tokens, passwords or other secrets in this file, Git commits, issues or chat.