import assert from "node:assert/strict";
import test from "node:test";
import {
  buildPostizPayload,
  findUniquePostizPost,
  isPostizPublicationEnabled,
  normalizePostizBaseUrl,
  parsePostizIntegrations,
  summarizePostizIntegrations
} from "../src/postiz.ts";

const socialMeta = {
  tiktok: { caption: "Krótka porada", hashtags: ["finanse", "#oszczedzanie"] },
  youtubeShorts: { title: "Jak oszczędzać?", caption: "Sprawdź prostą metodę.", hashtags: ["finanse", "budzet"] },
  instagramReels: { caption: "Jedna praktyczna wskazówka.", hashtags: ["finanse", "reels"] }
};
const media = { id: "media-123", path: "https://uploads.postiz.com/rf24/short.mp4" };

test("Postiz integration map accepts only supported configured channels", () => {
  assert.deepEqual(parsePostizIntegrations('{"youtube":"yt-1","tiktok":"tt-1"}'), {
    youtube: "yt-1",
    tiktok: "tt-1"
  });
  assert.throws(() => parsePostizIntegrations(""), /not configured/);
  assert.throws(() => parsePostizIntegrations('["yt-1"]'), /JSON object/);
  assert.throws(() => parsePostizIntegrations('{"youtube":42}'), /invalid youtube/);
  assert.throws(() => parsePostizIntegrations('{"facebook":"fb-1"}'), /unsupported platform/);
});

test("Postiz API base URL is normalized and production requires HTTPS", () => {
  assert.equal(normalizePostizBaseUrl("https://api.postiz.com", true), "https://api.postiz.com/public/v1");
  assert.equal(normalizePostizBaseUrl("https://api.postiz.com/public/v1/", true), "https://api.postiz.com/public/v1");
  assert.throws(() => normalizePostizBaseUrl("http://api.postiz.com", true), /HTTPS/);
  assert.throws(() => normalizePostizBaseUrl("https://user:pass@api.postiz.com", true), /HTTPS/);
  assert.equal(normalizePostizBaseUrl("http://localhost:3000", false), "http://localhost:3000/public/v1");
});

test("Postiz publication requires three independent server-side switches", () => {
  assert.equal(isPostizPublicationEnabled({}), false);
  assert.equal(isPostizPublicationEnabled({
    POSTIZ_PUBLICATION_ENABLED: "true",
    POSTIZ_AUTO_PUBLISH: "true"
  }), false);
  assert.equal(isPostizPublicationEnabled({
    POSTIZ_PUBLICATION_ENABLED: "true",
    POSTIZ_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "true"
  }), true);
  assert.equal(isPostizPublicationEnabled({
    POSTIZ_PUBLICATION_ENABLED: "true",
    POSTIZ_AUTO_PUBLISH: "false",
    SHORTS_PUBLICATION_ARMED: "true"
  }), false);
});

test("YouTube Postiz payload preserves existing metadata and defaults to private", () => {
  const payload = buildPostizPayload({
    platform: "youtube",
    integrationId: "yt-1",
    media,
    metadata: socialMeta,
    now: "2026-12-17T10:00:00.000Z"
  }) as any;
  assert.equal(payload.type, "now");
  assert.equal(payload.posts[0].integration.id, "yt-1");
  assert.equal(payload.posts[0].settings.__type, "youtube");
  assert.equal(payload.posts[0].settings.title, "Jak oszczędzać?");
  assert.equal(payload.posts[0].settings.type, "private");
  assert.equal(payload.posts[0].value[0].content, "Sprawdź prostą metodę.\n\n#finanse #budzet");
  assert.deepEqual(payload.posts[0].value[0].image, [media]);
});

test("TikTok Postiz payload defaults to SELF_ONLY and disables interaction features", () => {
  const payload = buildPostizPayload({
    platform: "tiktok",
    integrationId: "tt-1",
    media,
    metadata: socialMeta
  }) as any;
  assert.equal(payload.posts[0].settings.__type, "tiktok");
  assert.equal(payload.posts[0].settings.privacy_level, "SELF_ONLY");
  assert.equal(payload.posts[0].settings.content_posting_method, "DIRECT_POST");
  assert.equal(payload.posts[0].settings.duet, false);
  assert.equal(payload.posts[0].settings.stitch, false);
  assert.equal(payload.posts[0].settings.comment, false);
});

test("Instagram Postiz payload uses existing Reel caption and metadata", () => {
  const payload = buildPostizPayload({
    platform: "instagram",
    integrationId: "ig-1",
    media,
    metadata: socialMeta
  }) as any;
  assert.equal(payload.posts[0].settings.__type, "instagram");
  assert.equal(payload.posts[0].settings.post_type, "post");
  assert.equal(payload.posts[0].value[0].content, "Jedna praktyczna wskazówka.\n\n#finanse #reels");
});

test("Postiz payload rejects untrusted media hosts and invalid platform settings", () => {
  assert.throws(() => buildPostizPayload({
    platform: "youtube",
    integrationId: "yt-1",
    media: { id: "x", path: "https://attacker.example/short.mp4" },
    metadata: socialMeta
  }), /uploads.postiz.com/);
  assert.throws(() => buildPostizPayload({
    platform: "tiktok",
    integrationId: "tt-1",
    media,
    metadata: socialMeta,
    tiktokPrivacyLevel: "PUBLIC"
  }), /PRIVACY_LEVEL/);
  assert.throws(() => buildPostizPayload({
    platform: "youtube",
    integrationId: "yt-1",
    media,
    metadata: socialMeta,
    youtubeVisibility: "everyone"
  }), /VISIBILITY/);
});


test("Postiz reconciliation requires one exact integration/content/time match", () => {
  const createdAt = "2026-12-17T10:00:00.000Z";
  const posts = [
    { id: "p-1", content: "same content", publishDate: "2026-12-17T10:00:20.000Z", integration: { id: "yt-1" } },
    { id: "p-2", content: "other content", publishDate: "2026-12-17T10:00:21.000Z", integration: { id: "yt-1" } },
    { id: "p-3", content: "same content", publishDate: "2026-12-17T10:00:22.000Z", integration: { id: "tt-1" } },
    { id: "p-4", content: "same content", publishDate: "2026-12-17T11:00:00.000Z", integration: { id: "yt-1" } }
  ];
  assert.equal(findUniquePostizPost({ posts, integrationId: "yt-1", content: "same content", createdAt }).post?.id, "p-1");
  const duplicate = [...posts, { ...posts[0], id: "p-5" }];
  assert.deepEqual(findUniquePostizPost({ posts: duplicate, integrationId: "yt-1", content: "same content", createdAt }), { post: null, candidates: 2 });
  assert.deepEqual(findUniquePostizPost({ posts: [], integrationId: "yt-1", content: "same content", createdAt }), { post: null, candidates: 0 });
});


test("Postiz read-only status matches configured channels without exposing integration IDs", () => {
  const configured = { youtube: "yt-1", tiktok: "tt-1", instagram: "ig-1" };
  const summary = summarizePostizIntegrations(configured, [
    { id: "yt-1", name: "RF24 YouTube", identifier: "youtube", disabled: false },
    { id: "tt-1", name: "RF24 TikTok", identifier: "tiktok", disabled: true }
  ]);
  assert.deepEqual(summary, [
    { platform: "youtube", configured: true, connected: true, provider: "youtube", name: "RF24 YouTube", disabled: false },
    { platform: "tiktok", configured: true, connected: true, provider: "tiktok", name: "RF24 TikTok", disabled: true },
    { platform: "instagram", configured: true, connected: false, provider: null, name: null, disabled: false }
  ]);
  assert.equal(JSON.stringify(summary).includes("yt-1"), false);
});


test("Postiz integration ID cannot be assigned to the wrong platform", () => {
  const summary = summarizePostizIntegrations(
    { youtube: "channel-1" },
    [{ id: "channel-1", name: "Wrong channel", identifier: "tiktok", disabled: false }]
  );
  assert.equal(summary[0].connected, false);
  assert.equal(summary[0].provider, "tiktok");
});
