# RF24 Shorts — durable project handoff

Last updated: 2026-12-16 (UTC)

This file is the continuity record for the RF24 Shorts publisher work. GitHub is the durable project record; ChatGPT conversation memory and external task pages are not substitutes for this file.

## Goal and non-negotiable boundaries

Build a separate intake, validation, approval, archive, and publishing system for finished Shorts promoting https://raport-finansowy24.pl.

- Do not modify or rebuild the Railway video generator.
- Import finished MP4 files and their existing metadata; do not regenerate either.
- Validate media, metadata, checksums, and duplicates.
- Require explicit owner approval before any public publication.
- Persist statuses, errors, provider IDs, and audit events.
- Use idempotency, authenticated webhooks, bounded retries, and server-side secrets.
- Do not enable schedules, production publishing, production migrations, or production deploys without separate explicit owner approval.

## Repositories and current GitHub work

Publisher repository: https://github.com/raportfinansowy24-byte/moj-publikator

Tracking issue: https://github.com/raportfinansowy24-byte/moj-publikator/issues/3  
PR: https://github.com/raportfinansowy24-byte/moj-publikator/pull/4  
Working branch: `feat/native-publishing-drive-archive`  
Last recorded PR head: see live PR #4 HEAD SHA; update this handoff only after the next verified checkpoint.  
PR state at last check: open Draft; do not merge until implementation and review are complete.

## Implemented on the PR branch (not yet production)

- Server-side Google Drive adapter using OAuth refresh token and Drive v3.
- Optional Drive archive flow, disabled by default via `GOOGLE_DRIVE_ARCHIVE_ENABLED=false`.
- Archive deduplication by job identity/checksum, stored Drive file IDs, bounded retry (maximum three attempts), and persisted status/error information.
- Authenticated manual archive retry endpoint with MP4 signature and SHA-256 verification.
- Approval bound to exact media and metadata checksums; publication gate rejects changed assets/metadata after approval.
- Tests for approval checksum binding.
- Native publishing contract and orchestrator workflow contract documentation.
- GitHub Actions test workflow added; current-HEAD result still unverified.

Earlier CI was green for code commit `8219f999ab42a1c00362672f2f07768191710264`. A GitHub Actions workflow (`.github/workflows/ci.yml`) now runs `npm test` on Node 22 for PRs and pushes to feature branches. No workflow run has yet been returned for the latest HEAD `a79c8703bf6727f9027273f466484a878ce30591`; CI is therefore unverified for the current candidate.

## Not implemented / release blockers

- Native YouTube, TikTok, and Instagram publishing adapters are not implemented; runtime publication still uses Postiz.
- Manus API task bridge/orchestrator is not implemented or verified.
- Postiz implementation still exists in the codebase; replacement is incomplete.
- Google Drive archive is wired into intake but remains disabled by default; archive ledger migration is still unapplied.
- Publisher Supabase migration `20261212010000_create_shorts_publisher.sql` and archive migration `20261213010000_create_shorts_archives.sql` were not applied at last verification.
- Publisher tables `shorts_assets`, `shorts_events`, `shorts_publications` and bucket `rf24-shorts` were absent at last verification.
- Generator Supabase had 11 completed jobs and 4 failed; 20 of 63 pipeline runs had valid `plan.socialMeta`. No verified production transfer to publisher.
- Generator export endpoints `GET /api/assembly/job/:jobId` and `GET /api/assembly/files/:jobId/:filename` appeared unauthenticated. This is a security blocker. Do not activate production sync and do not modify generator without separate explicit approval.
- No production schedule or public publishing is authorized.

## Railway context (last verified 2026-12-13)

Publisher service:
- Project: Bankier Stock Studio (`af6ea28f-d6bb-4dac-b382-44f89d79602d`)
- Environment: production (`6cda09b2-a743-43dd-9eeb-6f8e6283c0c5`)
- Service: moj publikator (`973c31d9-cf74-44de-90d1-c2a6581424e3`)
- Repo: `raportfinansowy24-byte/moj-publikator`, branch `main`
- Domain: `moj-publikator-production.up.railway.app`
- Last known deployment: `ddfa7cb1-c589-4993-b92f-ddb419c34c33`, SUCCESS
- No publisher volume.
- Variable names previously observed: `GENERATOR_BASE_URL`, `GENERATOR_METADATA_MATCH_WINDOW_MS`, `GENERATOR_SUPABASE_URL`, `POSTIZ_API_URL`, `POSTIZ_AUTO_PUBLISH`, `SHORTS_PUBLICATION_ARMED`, `SHORTS_STORAGE_BUCKET`, `SUPABASE_URL`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. Values are intentionally not recorded here.

Generator service (read-only boundary):
- Project: Bankier Stock Studio
- Service: Remix-Bankier-Flow-Studio-do-Pixabay (`c1c68eac-5c4d-4559-9817-9c2c4bd386ea`)
- Repo: `raportfinansowy24-byte/Remix-Bankier-Flow-Studio-do-Pixabay`, branch `main`
- Last known deployment: `c16818e7-d671-449b-befd-2c2fb0d98210`, SUCCESS
- Volume: `/app/data`, `bankier-flow-video-data`, 500 MB.
- **Do not edit this service or its repository as part of publisher work.**

## Manus integration verification task

A Manus task was created using the connected account `Railway Bankier Flow Studio`:
- Task ID: `cjJXYYDxN9BTSirsMdRaK2`
- URL: https://manus.im/app/cjJXYYDxN9BTSirsMdRaK2
- Purpose: verify Manus API/task capabilities, GitHub repository permissions, branch/commit/PR ability, and callback/webhook options.
- Last observed status: RUNNING (2026-12-13).
- The available ChatGPT Manus connector currently exposes slide, website, mobile-app, video, and research task starters. No general coding task create/send-message/status API is available in the current tool catalogue. The previously recorded RUNNING status has not been independently re-verified in this session; do not treat it as current evidence.

## Architecture / operating model

The intended collaboration model is:
1. ChatGPT: analysis, task specification, acceptance criteria, review of diffs/logs/test evidence.
2. Manus: implementation executor, once coding/API access is verified.
3. Deterministic orchestrator: task registry, artifact store, Git adapter, Manus adapter, policy gate, audit log, idempotent webhook intake.

Git is the source of truth. Use isolated branches and PRs. Verify actual commits, CI, tests, and artifacts; a Manus success message alone is not evidence. Keep owner approval gates for architecture changes, destructive actions, production deploys/migrations, schedules, paid services, and public publishing.

## Next actions

1. Check Manus task result and verify its claims against actual GitHub/Manus permissions.
2. Recheck PR #4 HEAD and CI, review current diff and update stale PR description.
3. Complete native platform adapters and secure intake design without touching generator.
4. Resolve generator export authentication via a separately approved generator change or a verified compensating control.
5. Review and test migrations; do not apply to production without explicit approval.
6. Run end-to-end tests in a safe isolated environment.
7. Keep PR Draft until evidence and security gates pass.

## Recovery rule

If the conversation is lost, resume from this file, issue #3, PR #4, and the linked Manus task. Re-verify live repository/CI/Railway state before acting because the status snapshot above can become stale. Never store API keys, OAuth tokens, refresh tokens, passwords, or other secrets in this file, Git commits, issues, or chat.
