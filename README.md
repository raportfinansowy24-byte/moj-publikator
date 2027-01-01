# RaportFinansowy24 Social Listening API

Secure Bun API bridge for the Social Listening agent and Supabase. The service now also contains a separate Shorts intake, approval and guarded publication pipeline. It does not generate or modify videos.

## Existing Social Listening endpoints

- `GET /health`
- `GET /v1/opportunities`
- `GET /v1/stats`
- `POST /v1/opportunities`
- `POST /v1/runs`

Existing `/v1` routes require `x-agent-api-key`.

## Shorts publisher endpoints

- `GET /v1/shorts/status` — authenticated configuration-presence check; secret values are never returned.
- `POST /v1/shorts/sync` — manually checks completed jobs in the existing generator database, matches existing social metadata, downloads the finished MP4, validates it and sends it for Telegram approval when configured.
- `POST /v1/telegram/webhook` — Telegram approve/reject callback.
- `GET /v1/telegram/status` — read-only bot and webhook status.
- `POST /v1/telegram/register` — explicitly registers the webhook when called; it is not called automatically.
- `POST /v1/shorts/:id/request-approval` — retry Telegram delivery for an asset still in `received` state.

There is no scheduler or background polling loop. `/v1/shorts/sync` is manual until scheduling is separately approved.

## Existing generator integration

The publisher reads, but never changes, the existing generator's Supabase records:

- `public.short_jobs` — completed job, output filename, relative output URL, duration and size.
- `public.short_pipeline_runs` — existing script title and `plan.socialMeta` for YouTube Shorts, TikTok and Instagram Reels.

The generator currently does not populate `short_jobs.short_metadata` or `short_pipeline_runs.job_id`. To preserve the existing metadata without modifying the generator, the publisher matches the timestamp embedded in `stock_script-<timestamp>-<suffix>` and `run_flow_<timestamp>_<suffix>`. The default match window is 5 seconds. A match is accepted only when exactly one eligible run exists in that window. Missing or ambiguous metadata is recorded as `metadata_missing`; no metadata is generated or guessed.

For a matched job, the publisher verifies `GET /api/assembly/job/:jobId`, then downloads the exact path `/api/assembly/files/:jobId/:filename`. It checks the expected job/filename path, HTTP content type, MP4 `ftyp` signature and file size. The source assembly metadata and QA report are retained with the asset record. The generator volume is mounted at `/app/data`; its assembly cleanup function removes old job directories when invoked, so sync should run soon after a completed render. No generator code or configuration is changed. The generator's job-status and file-download GET routes currently have no authentication middleware in the inspected server; this publisher calls them only from its backend, but the source routes remain publicly reachable. Treat this as a deployment security blocker to review before enabling production sync. Resolving it inside the generator would require a separately approved generator change; this PR does not make that change.

## Security and publication controls

- The generator database credential is held only in `GENERATOR_SUPABASE_SERVICE_ROLE_KEY`. The code uses it only for read requests to the generator's Supabase REST API.
- Publisher state and video files use the existing Social Listening Supabase project and a private `rf24-shorts` Storage bucket.
- Telegram webhook requires `TELEGRAM_WEBHOOK_SECRET`; approval is bound to both `TELEGRAM_CHAT_ID` and `TELEGRAM_APPROVER_USER_ID`.
- Telegram approval and per-platform consent are separate decisions. Consent never triggers publication. Each native platform requires its own authenticated endpoint call and two safety switches, both false by default.
- No secrets are committed or returned by status endpoints.

## Database migration

Review `supabase/migrations/20261212010000_create_shorts_publisher.sql`. It adds private Shorts asset, event and publication tables plus a private Storage bucket. It does not modify existing Social Listening tables or the generator database. The migration is committed for review only and is not applied automatically.

## Environment

Creator ↔ Publisher connection (Creator = `Remix-Bankier-Flow-Studio-do-Pixabay`):

- `CREATOR_BASE_URL` — public base URL of the creator (e.g. `https://<creator>.up.railway.app`), or its `railway.internal` URL when both services share a Railway private network. No trailing slash needed.
- `CREATOR_PUBLISHER_KEY` — must match `PUBLISHER_API_KEY` set on the creator (Railway Variables / AI Studio Secrets). Sent as `Authorization: Bearer <key>`.

With both variables set, the publisher exposes the authenticated bridge (all behind the existing `x-agent-api-key` gate):

- `GET /v1/shorts/creator/status` — creator publisher status (public on the creator side)
- `GET /v1/shorts/creator?includePublished=1` — list finished shorts ready to publish
- `GET /v1/shorts/creator/:jobId/download` — streams the exact MP4 from the creator
- `POST /v1/shorts/creator/:jobId/ack` — `{ platform, publishedUrl, notes }` acknowledgement back to the creator

Fail-closed: without `CREATOR_BASE_URL`/`CREATOR_PUBLISHER_KEY` the bridge returns `503 CREATOR_NOT_CONFIGURED` instead of guessing a host. This complements the existing Supabase-based sync (`/v1/shorts/sync`); it does not replace it.


## Checks

- Runtime: Bun (`bun run start`)
- Unit tests: Node.js 22+ (`npm test`)
- No deploy, migration, webhook registration, scheduler or public post is performed by this repository change.


## Native TikTok and Instagram adapters

- TikTok and Instagram have consent-gated native runtime endpoints with durable provider state and bounded reconciliation.


## Native YouTube adapter

The native runtime performs private-only resumable uploads using the existing YouTube social metadata. It persists a write-ahead idempotency record, encrypts resumable session URIs with AES-256-GCM, and refuses to replay an existing or ambiguous attempt.


## Native YouTube runtime endpoints

- `POST /v1/shorts/:id/publish-youtube-native` requires the existing Telegram approval to match the exact MP4 and metadata checksums, server authentication, `NATIVE_YOUTUBE_AUTO_PUBLISH=true`, and `SHORTS_PUBLICATION_ARMED=true`. It always uploads as private.
- `POST /v1/shorts/:id/reconcile-youtube-native` checks the existing resumable session without blindly re-uploading media. It is authenticated and limited to ten reconciliation checks.
- Both endpoints require the provider-state Supabase migration to be applied in a separately reviewed environment and `PUBLICATION_SESSION_ENCRYPTION_KEY` to be configured server-side.


## Google Drive archive

The publisher can archive the original imported MP4 and the exact existing metadata JSON sidecar to a configured Drive folder. The archive is disabled by default (`GOOGLE_DRIVE_ARCHIVE_ENABLED=false`). It records Drive file IDs and SHA-256 in `shorts_archives`, deduplicates by job ID and checksum, and allows at most three authenticated manual retries. Archive errors do not block Telegram approval. OAuth credentials remain server-side.


## Per-platform consent

Telegram content approval and platform publishing consent are separate decisions. After approving a Shorts asset, the authorized approver receives separate consent actions for YouTube (private), TikTok (private), and Instagram. Each consent is stored in `shorts_assets.platform_consents` with timestamp and Telegram user ID; it does not trigger publication. Native YouTube runtime requires its own platform consent in addition to the unchanged approval checks and both server-side safety switches. The `20261217010000_add_platform_consents.sql` migration is committed for review only and has not been applied.


## Durable TikTok publication helper

The TikTok publisher creates a write-ahead idempotency record before the API call, fetches fresh creator info, requires the platform-specific Telegram consent, and restricts Direct Post to `SELF_ONLY`. It encrypts the signed upload URL and stores the TikTok publish ID before sending MP4 chunks. It does not replay existing attempts. The status reader is bounded; resumable uploads are only resumed from provider-confirmed aligned byte offsets. Runtime route wiring and automated reconciliation remain separate work.


## Durable Instagram Reels publisher helper

The Instagram publisher writes a durable idempotency record before creating a Reels container, stores the returned container ID before further provider operations, and only calls `media_publish` after a fresh status read confirms `FINISHED`. It requires the separate Telegram platform consent and a short-lived public HTTPS video URL on a server allowlisted host. It does not create another container for an existing ambiguous attempt. Runtime wiring and signed-URL creation remain separate work.


## Native TikTok runtime endpoints

- `POST /v1/shorts/:id/publish-tiktok-native` requires unchanged Telegram approval, separate platform consent bound to the configured creator username, server authentication, `NATIVE_TIKTOK_AUTO_PUBLISH=true`, and `SHORTS_PUBLICATION_ARMED=true`. It always uses `SELF_ONLY`.
- `POST /v1/shorts/:id/reconcile-tiktok-native` performs one bounded status check and may resume only from the provider-reported uploaded byte offset. It never starts a second publish operation and is limited to ten manual reconciliation calls.
- Both endpoints require the provider-state migration and server-side TikTok credentials. Account label shown in Telegram comes from `TIKTOK_CREATOR_USERNAME`.


## Native Instagram runtime endpoints

- `POST /v1/shorts/:id/publish-instagram-native` requires unchanged Telegram approval, separate consent for the configured Instagram account, server authentication, `NATIVE_INSTAGRAM_AUTO_PUBLISH=true`, and `SHORTS_PUBLICATION_ARMED=true`.
- The publisher creates a one-hour signed URL for the private Supabase MP4. The Supabase hostname must be included in `INSTAGRAM_MEDIA_HOSTS`; Meta fetches the media from that URL.
- A durable container ID is stored before status checks. `media_publish` is called only after `FINISHED` and only after `provider_publish_started_at` is durably set.
- `POST /v1/shorts/:id/reconcile-instagram-native` rechecks a pending container and may publish once if it has reached `FINISHED`; it never repeats an operation whose publish-start marker already exists.
- The migration adding `provider_publish_started_at` is committed for review only and remains unapplied.


## Native publishing architecture

The only supported publication destinations are the native YouTube Data API, TikTok Content Posting API and Instagram Graph API adapters already present in this repository. See [the native publishing contract](docs/native-publishing-contract.md) and [the continuity handoff](docs/RF24-CONTINUITY.md).

The intake pipeline imports completed MP4 files and existing social metadata only. It validates metadata matches, export paths, MP4 signatures, size and checksums; duplicates are idempotently rejected. Missing or ambiguous metadata is recorded as `metadata_missing` and is never regenerated. Telegram approval does not publish. Each native provider requires its own separate consent and independent server-side safety gates. Scheduler, webhook registration, production migrations, production deployment and live publication remain disabled pending separate owner approval.

## Publishing architecture decision

The approved publication path is the native YouTube, TikTok and Instagram adapters documented below. Postiz is not an approved dependency or fallback. See [the architecture decision and release gates](docs/decisions/2026-12-18-native-publishing-no-postiz.md). Do not enable scheduling, automatic sync, webhook registration, production migrations, production deployment or live publishing without separate owner approval.
