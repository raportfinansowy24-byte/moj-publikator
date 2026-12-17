# Legacy native social publishing contract — deprecated

This document describes a previous native-provider implementation. It is deprecated and is not the approved RF24 publication architecture. The approved flow is Telegram human approval followed by Postiz. Native runtime routes are hard-disabled unless the additional `RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS=true` override is explicitly set; that override is not configured in production. This document is retained only as historical implementation reference and is not authorization to publish.

## Shared invariants

- Reuse the imported MP4 and the existing `metadata.socialMeta`; never regenerate either.
- Only assets with a recorded human approval may enter a provider adapter.
- Persist a provider publication row and a stable idempotency key before the first external side effect.
- Persist every provider upload/container/post identifier immediately after receiving it.
- Treat timeouts after an external side effect as `needs_reconciliation`, never as a safe automatic retry.
- Bound retries; never blindly repeat a final publish call after an ambiguous response.
- OAuth credentials and refresh tokens remain server-side.
- Keep provider-specific IDs in provider-neutral columns; retain legacy columns only during migration.
- Do not schedule, register webhooks, deploy, migrate production or publish real content as part of this implementation.

## YouTube Shorts

Use YouTube Data API v3 `videos.insert` with OAuth 2.0 and a resumable media upload. Request the `youtube.upload` scope. Set snippet title/description/tags from the existing YouTube social metadata. Set privacy explicitly to `private` for any credential smoke test; production visibility is a separate operator-approved action.

Persist the resumable upload session URI (encrypted at rest) and final YouTube video ID. If the upload response is uncertain, reconcile against the stored upload session and channel activity where possible; do not start a second upload automatically.

Official references:
- https://developers.google.com/youtube/v3/guides/uploading_a_video
- https://developers.google.com/youtube/v3/docs/videos/insert

## TikTok

Use Content Posting API Direct Post:
1. Query creator info immediately before each Direct Post; use the returned privacy options and interaction capabilities to construct the approval/consent screen.
2. Require the app's approved `video.publish` scope, the user's authorization, and an explicit per-post user consent before initializing the post.
3. Initialize `/v2/post/publish/video/init/` using the existing TikTok caption and supported privacy settings.
4. For `FILE_UPLOAD`, transfer the MP4 to the returned upload URL using the required byte range headers; persist `publish_id` and upload state.
5. Poll `/v2/post/publish/status/fetch/` to resolve processing and final post identifiers.

Unaudited clients are restricted to private viewing. Do not claim public publishing is enabled until TikTok app audit and scope approval are confirmed. Respect creator privacy options; never hardcode public visibility. The Direct Post init endpoint is rate-limited per user access token (6 requests/minute); status polling has a separate limit (30 requests/minute).

Official references:
- https://developers.tiktok.com/docs/en/content-posting-api-get-started
- https://developers.tiktok.com/docs/en/content-posting-api-reference-direct-post
- https://developers.tiktok.com/docs/en/content-posting-api-reference-query-creator-info
- https://developers.tiktok.com/docs/en/content-posting-api-reference-get-video-status

## Instagram Reels

Use Instagram Graph API for an eligible professional account (Business or Creator), with the applicable account authorization and content-publishing permissions. The provider flow is:
1. Create a media container with `media_type=REELS`, a publicly accessible video URL, and the existing Instagram caption.
2. Persist the returned container ID.
3. Check container `status_code`; only proceed when it is `FINISHED`.
4. Call `media_publish` once, only after `FINISHED`, and persist the returned Instagram media ID.
5. If the publish response is ambiguous, reconcile container/media state before any retry.

The media URL must be temporarily reachable by Meta. Prefer a short-lived, narrowly scoped signed URL; never expose storage credentials. Confirm the target is an eligible Instagram professional account and that the configured login flow has the corresponding content-publishing permission. Do not treat a container ID as proof of publication.

Official reference:
- https://www.postman.com/meta/instagram/documentation/6yqw8pt/instagram-api

## Credential and capability gate

Before enabling any provider, verify server-side:
- OAuth client/app identity and redirect URI;
- authorized target account and account type;
- granted scopes/permissions and token expiry/refresh behavior;
- provider app review/audit status and any visibility restrictions;
- account-specific publishing limits;
- whether the provider supports the required upload transport for the existing MP4.

A missing or insufficient capability is a hard disabled state. Do not enable these legacy native adapters as a fallback; Postiz is the approved provider.
