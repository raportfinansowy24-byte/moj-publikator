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
- `POST /v1/shorts/sync` — manually checks completed jobs in the existing generator database, matches existing social metadata, downloads and validates the finished MP4, optionally archives it to Google Drive when explicitly enabled, then sends it for Telegram approval when configured.
- `POST /v1/telegram/webhook` — Telegram approve/reject callback.
- `GET /v1/telegram/status` — read-only bot and webhook status.
- `POST /v1/telegram/register` — explicitly registers the webhook when called; it is not called automatically.
- `GET /v1/postiz/status` — read-only Postiz connection and integration check; no post or upload is created.
- `POST /v1/shorts/:id/request-approval` — retry Telegram delivery for an asset still in `received` state.
- `POST /v1/shorts/:id/publish` — legacy Postiz server-to-server publish action; only approved assets pass, and both legacy publication safety switches must be enabled.
- `POST /v1/shorts/:id/publish-youtube-native` — native YouTube private-only publish action;
- `POST /v1/shorts/:id/reconcile-youtube-native` — authenticated, bounded, read-only status check for an ambiguous YouTube resumable upload; it never resends media bytes. requires an unchanged Telegram approval, `NATIVE_YOUTUBE_AUTO_PUBLISH=true`, `SHORTS_PUBLICATION_ARMED=true`, YouTube OAuth, `YOUTUBE_INTEGRATION_ID`, the provider-state migration, and a 32-byte `PUBLICATION_SESSION_ENCRYPTION_KEY`.
- `POST /v1/shorts/:id/retry-publication` — legacy Postiz-only retry route. Native YouTube attempts are deliberately not replayed; ambiguous outcomes require reconciliation.
- `POST /v1/shorts/:id/retry-archive` — authenticated retry for a failed Google Drive archive; maximum three attempts, with stored MP4 checksum revalidated before upload.

There is no scheduler or background polling loop. `/v1/shorts/sync` is manual until scheduling is separately approved.

## Existing generator integration

The publisher reads, but never changes, the existing generator's Supabase records:

- `public.short_jobs` — completed job, output filename, relative output URL, duration and size.
- `public.short_pipeline_runs` — existing script title and `plan.socialMeta` for YouTube Shorts, TikTok and Instagram Reels.

The generator currently does not populate `short_jobs.short_metadata` or `short_pipeline_runs.job_id`. To preserve the existing metadata without modifying the generator, the publisher matches the timestamp embedded in `stock_script-<timestamp>-<suffix>` and `run_flow_<timestamp>_<suffix>`. The default match window is 5 seconds. A match is accepted only when exactly one eligible run exists in that window. Missing or ambiguous metadata is recorded as `metadata_missing`; no metadata is generated or guessed.

For a matched job, the publisher verifies `GET /api/assembly/job/:jobId`, then downloads the exact path `/api/assembly/files/:jobId/:filename`. It checks the expected job/filename path, HTTP content type, MP4 `ftyp` signature and file size. The source assembly metadata and QA report are retained with the asset record. The generator volume is mounted at `/app/data`; its assembly cleanup function removes old job directories when invoked, so sync should run soon after a completed render. No generator code or configuration is changed. The generator's job-status and file-download GET routes currently have no authentication middleware in the inspected server; this publisher calls them only from its backend, but the source routes remain publicly reachable. Treat this as a deployment security blocker to review before enabling production sync. Resolving it inside the generator would require a separately approved generator change; this PR does not make that change.

## Google Drive archive adapter

The server-side adapter in `src/googleDrive.ts` archives the original MP4 and a JSON sidecar containing the existing metadata. It uses a dedicated Google OAuth refresh token and a configured Drive folder; AI Studio's connected Drive session is not implicitly shared with Railway. Configure `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REFRESH_TOKEN` and `GOOGLE_DRIVE_FOLDER_ID` as Railway server variables. The adapter checks `appProperties.rf24JobId` separately for the MP4 and metadata sidecar, records a SHA-256 checksum in the MP4 and sidecar metadata, rejects ambiguous duplicates or checksum conflicts, and repairs an interrupted upload by creating a missing sidecar on retry. It is invoked during asset intake only when `GOOGLE_DRIVE_ARCHIVE_ENABLED=true`; the default is false. Per-asset status, attempt count, Drive file IDs, folder ID and checksum are recorded in `shorts_archives`. Archive failure does not block Telegram approval. Failed archives can be retried through the authenticated retry endpoint, up to three total attempts. The required migration is review-only and must be applied before enabling the feature.

## Security and publication controls

- The generator database credential is held only in `GENERATOR_SUPABASE_SERVICE_ROLE_KEY`. The code uses it only for read requests to the generator's Supabase REST API.
- Publisher state and video files use the existing Social Listening Supabase project and a private `rf24-shorts` Storage bucket.
- Telegram webhook requires `TELEGRAM_WEBHOOK_SECRET`; approval is bound to both `TELEGRAM_CHAT_ID` and `TELEGRAM_APPROVER_USER_ID`.
- Legacy Postiz publishing requires both `POSTIZ_AUTO_PUBLISH=true` and `SHORTS_PUBLICATION_ARMED=true`. Both default to false. Native YouTube uses the separate `NATIVE_YOUTUBE_AUTO_PUBLISH=true` switch plus the same arming flag; both are false by default.
- Telegram approval only records `approved`; it never publishes automatically. A separate explicit `POST /v1/shorts/:id/publish` call is required, and both switches must be on. A test approval click alone therefore cannot create a public post.
- Native YouTube creates its durable idempotency row before provider calls, persists the resumable session URI only as AES-256-GCM ciphertext before uploading video bytes, and records the provider video ID only after YouTube confirms a private upload. Existing attempts, including ambiguous ones, are never replayed automatically. The native endpoint remains disabled unless both independent switches are enabled.
- A Postiz post-creation request with an uncertain result is marked `needs_reconciliation`; it is never retried automatically. One manual retry is allowed only for a confirmed failure before post creation, with an unchanged integration set and a hard limit of two attempts total.
- No secrets are committed or returned by status endpoints.

## Database migration

Review `supabase/migrations/20261212010000_create_shorts_publisher.sql`. It adds private Shorts asset, event and publication tables plus a private Storage bucket. It does not modify existing Social Listening tables or the generator database. The migration is committed for review only and is not applied automatically.

## Environment

See `.env.example`. Required server-side credentials include the publisher Supabase service role, generator Supabase service role, API key and Telegram bot credentials. Google Drive OAuth credentials are required only when archive is enabled. Native YouTube additionally requires `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN`, `YOUTUBE_INTEGRATION_ID`, and `PUBLICATION_SESSION_ENCRYPTION_KEY`. TikTok and Instagram native adapters are not yet implemented. Legacy Postiz credentials remain temporarily for the current publisher implementation and will be removed after native adapters are verified. Never expose them in frontend code.

## Checks

- Runtime: Bun (`bun run start`)
- Unit tests: Node.js 22+ (`npm test`)
- No deploy, migration, webhook registration, scheduler or public post is performed by this repository change.


TikTok Direct Post follows the official Content Posting API requirements: creator-info query before each direct post, `video.publish` authorization, current creator identity check, explicit user confirmation, and private-only `SELF_ONLY` setting. The helper is deliberately not exposed through a route until RF24 has a consent UI and durable publish-state reconciliation. Official references: https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post and https://developers.tiktok.com/docs/en/content-posting-api-media-transfer-guide.

Instagram Reels helper configuration: `INSTAGRAM_ACCESS_TOKEN`, `INSTAGRAM_USER_ID`, `INSTAGRAM_MEDIA_HOSTS`, and optional `INSTAGRAM_GRAPH_API_VERSION`. The media URL must be publicly reachable by Meta; RF24 must issue a short-lived, narrowly scoped URL only after approval. No permanent public bucket or unscoped media URL is used by this adapter.
