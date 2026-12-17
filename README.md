# RaportFinansowy24 Shorts Publisher

Separate Bun service for receiving already-rendered MP4 files, validating them, matching their existing social metadata, requesting human approval in Telegram, and handing approved items to Postiz. It does not generate or modify videos.

## Existing Social Listening endpoints

- `GET /health`
- `GET /v1/opportunities`
- `GET /v1/stats`
- `POST /v1/opportunities`
- `POST /v1/runs`

Existing `/v1` routes require `x-agent-api-key`.

## Shorts publisher endpoints

- `GET /v1/shorts/status` — authenticated configuration-presence check; never returns secret values.
- `POST /v1/shorts/sync` — manually reads completed jobs and existing metadata from the generator, imports and validates MP4 files, deduplicates them, and requests Telegram approval.
- `POST /v1/telegram/webhook` — authenticated Telegram approve/reject callback.
- `GET /v1/telegram/status` — read-only bot and webhook status.
- `POST /v1/telegram/register` — explicit webhook registration; never called automatically.
- `POST /v1/shorts/:id/request-approval` — manually retries Telegram delivery for an asset still in `received`.
- `GET /v1/postiz/status` — read-only Postiz channel connectivity check; it never creates posts or uploads media.
- `POST /v1/shorts/:id/publish-postiz` — explicit authenticated Postiz handoff for an unchanged, human-approved asset. This route is blocked unless all three independent server-side switches are `true`.
- `POST /v1/shorts/:id/reconcile-postiz` — read-only Postiz post lookup for an ambiguous attempt; it never re-uploads or republishes.

There is no scheduler or background polling loop. Sync, webhook registration and Postiz handoff are explicit authenticated requests. Generator sync additionally requires `GENERATOR_ASSEMBLY_READ_ENABLED=true`; this remains unset until the protected export path is verified, because the generator's legacy assembly GET routes were found without authentication middleware.

## Generator integration

The publisher reads, but never changes, the existing generator's Supabase records:

- `public.short_jobs` — completed job, output filename, relative output URL, duration and size.
- `public.short_pipeline_runs` — existing script title and `plan.socialMeta` for YouTube Shorts, TikTok and Instagram Reels.

In production, the publisher requires the generator's Railway private-network hostname (`*.railway.internal`). The generator Supabase read credential is server-side only. Metadata is matched by the timestamp embedded in the existing job/run IDs, within a 5-second default window. A match is accepted only when exactly one eligible run exists. Missing or ambiguous metadata is recorded as `metadata_missing`; no metadata is generated or guessed.

For a matched job, the publisher checks the job record, exact filename/path, HTTP content type, MP4 `ftyp` signature and expected file size. It stores the imported file privately using a deterministic SHA-256 path. The current generator assembly GET endpoints were found without authentication middleware. They are only called by this backend over the private Railway network, but the source endpoints remain a security issue; see [Issue #26](https://github.com/raportfinansowy24-byte/moj-publikator/issues/26). Resolving that source-side issue would require a separately approved generator change and is not included here.

## Telegram approval

Telegram approval is required before Postiz handoff. The webhook validates the configured webhook secret, chat ID and approver user ID. The asset's approved checksum and metadata checksum must still match before publication can be attempted. A rejected asset is never eligible for publication.

The approval callback records the human decision first. It invokes Postiz only when all three independent server-side switches are `true`; otherwise it stops at `approved`. The current production configuration does not contain the new `POSTIZ_PUBLICATION_ENABLED` switch, so approval alone cannot trigger a post. The explicit authenticated Postiz route is also available for controlled manual handoff after approval.

## Postiz contract

The project target is Postiz after Telegram approval. The adapter uses the Postiz Public API:

- `GET /integrations` for a read-only channel inventory.
- `POST /upload` to upload the already-approved MP4.
- `POST /posts` to publish using the existing platform-specific metadata.

Postiz API authentication uses the raw API key in the `Authorization` header (no `Bearer` prefix). The client rejects redirects and restricts the configured host to the explicit allowlist before sending the key. The integration map is configured server-side as a JSON object with optional `youtube`, `tiktok` and `instagram` IDs.

Required server-side variables:
- `POSTIZ_API_KEY`
- `POSTIZ_INTEGRATIONS`
- `POSTIZ_API_URL` (defaults to `https://api.postiz.com/public/v1`)
- `POSTIZ_ALLOWED_HOSTS` (optional comma-separated hostname allowlist; defaults to `api.postiz.com`; required for a self-hosted Postiz host)

Publication requires all of:
- `POSTIZ_PUBLICATION_ENABLED=true` — additional kill switch, false unless explicitly configured.
- `POSTIZ_AUTO_PUBLISH=true`.
- `SHORTS_PUBLICATION_ARMED=true`.

Postiz publication is hard-disabled whenever `NODE_ENV=test`, even if all production switches are accidentally set. The adapter writes a durable per-integration idempotency record before any upload or post request. Existing or ambiguous attempts are not replayed automatically; they require reconciliation. YouTube defaults to `private` and TikTok to `SELF_ONLY`; these defaults do not replace the required human approval or publication gates. Instagram's Postiz API settings do not expose an equivalent private visibility mode, so the route must remain disabled until the operator explicitly enables the approved production workflow.

The read-only status endpoint calls `GET /is-connected` and `GET /integrations` only. Reconciliation calls only `GET /posts` and accepts exactly one matching post for the configured integration, exact content and bounded time window. It never replays an upload or create-post request. The code does not create drafts during tests, does not upload real media during verification, and does not call Postiz from the Telegram approval webhook.

## Legacy native publisher code

Native YouTube/TikTok/Instagram modules remain in the repository from a prior implementation, but they are not the approved RF24 publication target. Their runtime routes now additionally require `RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS=true`; this variable is not part of the production configuration. Do not enable it. Postiz is the approved publication path.

## Supabase state

The publisher stores asset state, audit events and provider publication identifiers in its own Supabase project and a private `rf24-shorts` Storage bucket. Migration files are version-controlled and tested against isolated PostgreSQL in CI, but must be verified against the actual publisher database before use. No production migration is automatically applied by this service.

## Security and verification

- Secrets stay server-side and are never returned by status endpoints or logged.
- Telegram decisions are authenticated and state transitions are conditional.
- Asset intake is idempotent and MP4 checksums are verified again before Postiz upload.
- External publication attempts are write-ahead logged; ambiguous outcomes are not blindly retried.
- No schedule, cron job or background auto-publish loop is configured.
- Integration tests mock external requests; they do not upload actual videos or create public posts.

## Checks

- Runtime: Bun (`bun run start`)
- Unit tests: Node.js 22+ (`npm test`)
- CI migration checks run against isolated PostgreSQL only.
- Production sync, Telegram messages, webhook registration, Postiz uploads/posts, migrations and deployment are separate operations and are not run by the test suite.
