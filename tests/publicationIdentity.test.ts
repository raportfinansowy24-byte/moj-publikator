import assert from "node:assert/strict";
import test from "node:test";
import { normalizePublicationProvider, publicationIdempotencyKey } from "../src/publicationIdentity.ts";

const base = {
  assetId: "123e4567-e89b-12d3-a456-426614174000",
  provider: "youtube",
  integrationId: "channel-123"
};

test("publication idempotency key is deterministic and provider-specific", () => {
  const first = publicationIdempotencyKey(base);
  assert.equal(first, publicationIdempotencyKey({ ...base }));
  assert.notEqual(first, publicationIdempotencyKey({ ...base, provider: "tiktok" }));
  assert.notEqual(first, publicationIdempotencyKey({ ...base, integrationId: "channel-456" }));
  assert.match(first, /^rf24:v1:[a-f0-9]{64}$/);
});

test("provider aliases normalize to stable canonical names", () => {
  assert.equal(normalizePublicationProvider("YouTube Shorts"), "youtube");
  assert.equal(normalizePublicationProvider("instagram_reels"), "instagram");
  assert.equal(normalizePublicationProvider("TikTok"), "tiktok");
});

test("unsupported providers and invalid identities fail closed", () => {
  assert.throws(() => normalizePublicationProvider("postiz"));
  assert.throws(() => publicationIdempotencyKey({ ...base, assetId: "not-a-uuid" }));
  assert.throws(() => publicationIdempotencyKey({ ...base, integrationId: "" }));
  assert.throws(() => publicationIdempotencyKey({ ...base, integrationId: " channel-123" }));
});
