import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { handleShortsRequest } from "../src/shortsPipeline.ts";

const assetId = "123e4567-e89b-42d3-a456-426614174000";
const supabaseUrl = "https://rf24-test.supabase.co";
const media = new Uint8Array(2048);
media.set(new TextEncoder().encode("ftypisom"), 4);
const metadata = {
  scriptTitle: "Approved test Short",
  socialMeta: {
    youtubeShorts: { title: "Approved test Short", caption: "Existing YouTube caption", hashtags: ["#shorts"] },
    tiktok: { caption: "Existing TikTok caption", hashtags: ["#finanse", "#shorts"] },
    instagramReels: { caption: "Existing Instagram caption", hashtags: ["#reels"] }
  }
};
const mediaSha = createHash("sha256").update(media).digest("hex");
const metadataSha = createHash("sha256").update(JSON.stringify(metadata)).digest("hex");

const baseAsset = {
  id: assetId,
  status: "approved",
  filename: "approved-short.mp4",
  storage_path: "approved/approved-short.mp4",
  size_bytes: media.byteLength,
  sha256: mediaSha,
  metadata,
  approved_at: "2026-12-16T00:00:00.000Z",
  approved_by: "telegram-user-1",
  approved_sha256: mediaSha,
  approved_metadata_sha256: metadataSha,
  platform_consents: {
    youtube: { consented_at: "2026-12-16T00:01:00.000Z", user_id: "telegram-user-1", account_label: "YouTube", privacy_level: "private" },
    tiktok: { consented_at: "2026-12-16T00:02:00.000Z", user_id: "telegram-user-1", account_label: "rf24_creator", privacy_level: "private" },
    instagram: { consented_at: "2026-12-16T00:03:00.000Z", user_id: "telegram-user-1", account_label: "RF24 Instagram", privacy_level: "private" }
  }
};

async function withEnv(values: Record<string, string>, run: () => Promise<void>) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    process.env[key] = value;
  }
  try { await run(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function createFetchMock() {
  const calls: Array<{ url: string; method: string; body: string }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : "";
    calls.push({ url, method, body });

    if (url.includes("/rest/v1/shorts_assets?select=") && method === "GET") return Response.json([baseAsset]);
    if (url.includes("/rest/v1/shorts_publications?select=") && method === "GET") return Response.json([]);
    if (url.endsWith("/rest/v1/shorts_publications") && method === "POST") {
      return Response.json([{ id: "publication-" + calls.length, status: "publishing" }]);
    }
    if (url.includes("/rest/v1/shorts_publications?id=eq.") && method === "PATCH") return Response.json([]);
    if (url.includes("/rest/v1/shorts_assets?id=eq.") && method === "PATCH") return Response.json([]);
    if (url.includes("/rest/v1/shorts_events") && method === "POST") return Response.json([]);
    if (url.includes("/storage/v1/object/sign/") && method === "POST") {
      return Response.json({ signedURL: "/object/sign/rf24-shorts/approved/approved-short.mp4?token=short-lived" });
    }
    if (url.includes("/storage/v1/object/authenticated/") && method === "GET") {
      return new Response(media, { status: 200, headers: { "Content-Type": "video/mp4" } });
    }

    if (url === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "youtube-test-access-token", expires_in: 3600 });
    if (url.includes("youtube-session") && method === "PUT") {
      return Response.json({ id: "youtube-video-123", status: { privacyStatus: "private" } }, { status: 201 });
    }
    if (url.startsWith("https://www.googleapis.com/upload/youtube/v3/videos") && method === "POST") {
      return new Response(null, { status: 200, headers: { Location: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=youtube-session" } });
    }

    if (url.endsWith("/post/publish/creator_info/query/")) {
      return Response.json({
        data: {
          creator_username: "rf24_creator", creator_nickname: "RF24",
          privacy_level_options: ["SELF_ONLY"], comment_disabled: false,
          duet_disabled: false, stitch_disabled: false, max_video_post_duration_sec: 300
        },
        error: { code: "ok", message: "", log_id: "creator" }
      });
    }
    if (url.endsWith("/post/publish/video/init/")) {
      return Response.json({
        data: {
          publish_id: "tiktok-publish-123",
          upload_url: "https://open-upload.tiktokapis.com/video/?upload_id=tiktok-upload&upload_token=secret"
        },
        error: { code: "ok", message: "", log_id: "init" }
      });
    }
    if (url.startsWith("https://open-upload.tiktokapis.com/video/") && method === "PUT") return new Response(null, { status: 201 });
    if (url.endsWith("/post/publish/status/fetch/")) {
      return Response.json({
        data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["tiktok-post-123"], uploaded_bytes: media.byteLength },
        error: { code: "ok", message: "", log_id: "status" }
      });
    }

    if (url.startsWith("https://graph.facebook.com/") && url.includes("/media_publish")) {
      return Response.json({ id: "instagram-media-123" });
    }
    if (url.startsWith("https://graph.facebook.com/") && method === "GET") {
      return Response.json({ status_code: "FINISHED", status: "Finished" });
    }
    if (url.startsWith("https://graph.facebook.com/") && url.endsWith("/media")) {
      return Response.json({ id: "instagram-container-123" });
    }
    return new Response("Unexpected mocked request: " + method + " " + url, { status: 500 });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = originalFetch; } };
}

test("E2E: approved Short publishes privately to YouTube and TikTok and through Instagram Reels flow", async () => {
  const encryptionKey = Buffer.alloc(32, 7).toString("base64");
  await withEnv({
    AGENT_API_KEY: "rf24-test-agent-key",
    SHORTS_PUBLICATION_ARMED: "true",
    RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS: "true",
    NATIVE_YOUTUBE_AUTO_PUBLISH: "true",
    NATIVE_TIKTOK_AUTO_PUBLISH: "true",
    NATIVE_INSTAGRAM_AUTO_PUBLISH: "true",
    SUPABASE_URL: supabaseUrl,
    SUPABASE_SERVICE_ROLE_KEY: "supabase-test-service-role",
    SHORTS_STORAGE_BUCKET: "rf24-shorts",
    PUBLICATION_SESSION_ENCRYPTION_KEY: encryptionKey,
    YOUTUBE_CLIENT_ID: "youtube-client-id",
    YOUTUBE_CLIENT_SECRET: "youtube-client-secret",
    YOUTUBE_REFRESH_TOKEN: "youtube-refresh-token",
    YOUTUBE_INTEGRATION_ID: "youtube-channel-1",
    TIKTOK_ACCESS_TOKEN: "tiktok-access-token",
    TIKTOK_INTEGRATION_ID: "tiktok-account-1",
    TIKTOK_CREATOR_USERNAME: "rf24_creator",
    INSTAGRAM_ACCESS_TOKEN: "instagram-access-token",
    INSTAGRAM_USER_ID: "123456789",
    INSTAGRAM_INTEGRATION_ID: "instagram-account-1",
    INSTAGRAM_ACCOUNT_LABEL: "RF24 Instagram",
    INSTAGRAM_MEDIA_HOSTS: "rf24-test.supabase.co",
    INSTAGRAM_GRAPH_API_VERSION: "v25.0"
  }, async () => {
    const mock = createFetchMock();
    try {
      const cases = [
        ["youtube", "/publish-youtube-native"],
        ["tiktok", "/publish-tiktok-native"],
        ["instagram", "/publish-instagram-native"]
      ] as const;
      for (const [platform, path] of cases) {
        const request = new Request("https://publisher.test/v1/shorts/" + assetId + path, {
          method: "POST",
          headers: { "x-agent-api-key": "rf24-test-agent-key" }
        });
        const response = await handleShortsRequest(request, new URL(request.url));
        assert.equal(response?.status, 200, platform + " endpoint response");
        const result = await response!.json();
        assert.equal(result.ok, true, platform + " publish result");
        assert.equal(result.status, "published", platform + " publication status: " + JSON.stringify(result) + " calls=" + JSON.stringify(mock.calls));
      }
      assert.equal(mock.calls.some((call) => call.url.toLowerCase().includes("postiz")), false);
      assert.equal(mock.calls.some((call) => call.url.includes("youtube-session") && call.method === "PUT"), true);
      assert.equal(mock.calls.some((call) => call.url.startsWith("https://open-upload.tiktokapis.com/") && call.method === "PUT"), true);
      assert.equal(mock.calls.some((call) => call.url.includes("/media_publish")), true);
      assert.equal(mock.calls.some((call) => call.url.includes("/storage/v1/object/sign/")), true);
    } finally { mock.restore(); }
  });
});
