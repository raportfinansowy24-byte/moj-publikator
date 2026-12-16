import assert from "node:assert/strict";
import test from "node:test";
import { startTikTokPrivateDirectPost, uploadTikTokVideoChunks } from "../src/tiktok.ts";

test("TikTok Direct Post requires explicit per-post consent before API calls", async () => {
  const previous = process.env.TIKTOK_ACCESS_TOKEN;
  process.env.TIKTOK_ACCESS_TOKEN = "test-token";
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => { calls++; return Response.json({}); }) as typeof fetch;
  try {
    await assert.rejects(
      () => startTikTokPrivateDirectPost(
        { caption: "Approved caption", hashtags: ["#shorts"] },
        new Blob([new Uint8Array(2048)], { type: "video/mp4" }),
        { explicitlyConfirmed: false, creatorUsername: "rf24", privacyLevel: "SELF_ONLY" }
      ),
      /explicit per-post user consent/
    );
    assert.equal(calls, 0);
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.TIKTOK_ACCESS_TOKEN;
    else process.env.TIKTOK_ACCESS_TOKEN = previous;
  }
});

test("TikTok Direct Post queries creator info and uploads sequential private chunks", async () => {
  const previous = process.env.TIKTOK_ACCESS_TOKEN;
  process.env.TIKTOK_ACCESS_TOKEN = "test-token";
  const originalFetch = globalThis.fetch;
  const uploads: Array<{ range: string | null; length: string | null }> = [];
  let init: any;
  globalThis.fetch = (async (input: RequestInfo | URL, request?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/creator_info/query/")) {
      return Response.json({
        data: {
          creator_username: "rf24",
          creator_nickname: "RF24",
          privacy_level_options: ["SELF_ONLY"],
          comment_disabled: false,
          duet_disabled: false,
          stitch_disabled: false,
          max_video_post_duration_sec: 300
        },
        error: { code: "ok", message: "", log_id: "creator-log" }
      });
    }
    if (url.endsWith("/video/init/")) {
      init = JSON.parse(String(request?.body));
      return Response.json({
        data: {
          publish_id: "publish-123",
          upload_url: "https://open-upload.tiktokapis.com/video/?upload_id=123&upload_token=secret"
        },
        error: { code: "ok", message: "", log_id: "init-log" }
      });
    }
    uploads.push({
      range: new Headers(request?.headers).get("Content-Range"),
      length: new Headers(request?.headers).get("Content-Length")
    });
    return new Response(null, { status: uploads.length === 2 ? 201 : 206 });
  }) as typeof fetch;
  try {
    const video = new Blob([new Uint8Array(15 * 1024 * 1024)], { type: "video/mp4" });
    const order: string[] = [];
    const result = await startTikTokPrivateDirectPost(
      { caption: "Existing caption", hashtags: ["#finanse", "#shorts"] },
      video,
      { explicitlyConfirmed: true, creatorUsername: "rf24", privacyLevel: "SELF_ONLY" },
      { async onSessionCreated(session) { order.push("persist:" + session.publishId); } }
    );
    assert.deepEqual(result, { status: "uploaded", publishId: "publish-123" });
    assert.equal(init.post_info.privacy_level, "SELF_ONLY");
    assert.equal(init.source_info.total_chunk_count, 2);
    assert.equal(uploads.length, 2);
    assert.deepEqual(order, ["persist:publish-123"]);
    assert.equal(uploads[0].range, "bytes 0-7864319/15728640");
    assert.equal(uploads[1].range, "bytes 7864320-15728639/15728640");
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.TIKTOK_ACCESS_TOKEN;
    else process.env.TIKTOK_ACCESS_TOKEN = previous;
  }
});


test("TikTok status lookup classifies completion and preserves provider post IDs", async () => {
  const previous = process.env.TIKTOK_ACCESS_TOKEN;
  process.env.TIKTOK_ACCESS_TOKEN = "test-token";
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: ["123456789"], uploaded_bytes: 15728640 },
    error: { code: "ok", message: "", log_id: "status-log" }
  })) as typeof fetch;
  try {
    const { fetchTikTokPublishStatus } = await import("../src/tiktok.ts");
    const result = await fetchTikTokPublishStatus("publish-123");
    assert.deepEqual(result, {
      status: "PUBLISH_COMPLETE",
      failReason: null,
      uploadedBytes: 15728640,
      postIds: ["123456789"]
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (previous === undefined) delete process.env.TIKTOK_ACCESS_TOKEN;
    else process.env.TIKTOK_ACCESS_TOKEN = previous;
  }
});


test("TikTok chunk upload resumes only from an aligned provider-confirmed offset", async () => {
  const originalFetch = globalThis.fetch;
  let range: string | null = null;
  globalThis.fetch = (async (_input: RequestInfo | URL, request?: RequestInit) => {
    range = new Headers(request?.headers).get("Content-Range");
    return new Response(null, { status: 201 });
  }) as typeof fetch;
  try {
    const video = new Blob([new Uint8Array(15 * 1024 * 1024)], { type: "video/mp4" });
    const result = await uploadTikTokVideoChunks(
      "https://open-upload.tiktokapis.com/video/?upload_id=123&upload_token=secret",
      video,
      7864320
    );
    assert.deepEqual(result, { status: "uploaded" });
    assert.equal(range, "bytes 7864320-15728639/15728640");
  } finally { globalThis.fetch = originalFetch; }
});

test("TikTok chunk upload refuses a non-aligned resume offset", async () => {
  const video = new Blob([new Uint8Array(15 * 1024 * 1024)], { type: "video/mp4" });
  const result = await uploadTikTokVideoChunks(
    "https://open-upload.tiktokapis.com/video/?upload_id=123&upload_token=secret",
    video,
    1024
  );
  assert.equal(result.status, "needs_reconciliation");
});
