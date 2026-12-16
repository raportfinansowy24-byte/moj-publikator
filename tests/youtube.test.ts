import assert from "node:assert/strict";
import test from "node:test";
import { startYouTubeResumableUpload, uploadYouTubeResumableVideo } from "../src/youtube.ts";

async function withEnv(run: () => Promise<void>) {
  const keys = ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN"];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.YOUTUBE_CLIENT_ID = "client";
  process.env.YOUTUBE_CLIENT_SECRET = "secret";
  process.env.YOUTUBE_REFRESH_TOKEN = "refresh";
  try { await run(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const metadata = { title: "Existing RF24 title", caption: "Existing caption", hashtags: ["#finanse", "#shorts"] };
const video = new Blob([new Uint8Array(2048)], { type: "video/mp4" });

test("YouTube adapter initializes resumable upload as private using existing metadata", async () => {
  await withEnv(async () => {
    const originalFetch = globalThis.fetch;
    let initBody: any;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token: "test-token" });
      }
      initBody = JSON.parse(String(init?.body));
      return new Response(null, { status: 200, headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test-session" } });
    }) as typeof fetch;
    try {
      const session = await startYouTubeResumableUpload(metadata, video);
      assert.equal(session.privacyStatus, "private");
      assert.equal(initBody.snippet.title, metadata.title);
      assert.equal(initBody.snippet.description, "Existing caption\n\n#finanse #shorts");
      assert.equal(initBody.status.privacyStatus, "private");
    } finally { globalThis.fetch = originalFetch; }
  });
});

test("YouTube adapter rejects untrusted resumable session URLs", async () => {
  await withEnv(async () => {
    await assert.rejects(() => uploadYouTubeResumableVideo("https://evil.example/upload/youtube/v3/videos?id=x", video), /not trusted/);
  });
});

test("YouTube upload returns reconciliation state after ambiguous 308 response", async () => {
  await withEnv(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-token" });
      return new Response(null, { status: 308 });
    }) as typeof fetch;
    try {
      const result = await uploadYouTubeResumableVideo("https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test", video);
      assert.equal(result.status, "needs_reconciliation");
    } finally { globalThis.fetch = originalFetch; }
  });
});

test("YouTube adapter fails closed without OAuth credentials", async () => {
  const keys = ["YOUTUBE_CLIENT_ID", "YOUTUBE_CLIENT_SECRET", "YOUTUBE_REFRESH_TOKEN"];
  const previous = keys.map((key) => process.env[key]);
  for (const key of keys) delete process.env[key];
  try { await assert.rejects(() => startYouTubeResumableUpload(metadata, video), /configuration is incomplete/); }
  finally { keys.forEach((key, index) => { if (previous[index] === undefined) delete process.env[key]; else process.env[key] = previous[index]; }); }
});


test("YouTube reconciliation queries session status without resending video bytes", async () => {
  await withEnv(async () => {
    const originalFetch = globalThis.fetch;
    let statusRequest: RequestInit | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-token" });
      statusRequest = init;
      return new Response(null, { status: 308, headers: { range: "bytes=0-1023" } });
    }) as typeof fetch;
    try {
      const { reconcileYouTubeResumableUpload } = await import("../src/youtube.ts");
      const result = await reconcileYouTubeResumableUpload("https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test", 2048);
      assert.deepEqual(result, { status: "incomplete", receivedBytes: 1024 });
      assert.equal(statusRequest?.method, "PUT");
      assert.equal(statusRequest?.body, undefined);
      assert.equal(new Headers(statusRequest?.headers).get("Content-Range"), "bytes */2048");
    } finally { globalThis.fetch = originalFetch; }
  });
});

test("YouTube reconciliation only accepts a verified private completed video", async () => {
  await withEnv(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input) === "https://oauth2.googleapis.com/token") return Response.json({ access_token: "test-token" });
      return Response.json({ id: "private-video-id", status: { privacyStatus: "private" } }, { status: 201 });
    }) as typeof fetch;
    try {
      const { reconcileYouTubeResumableUpload } = await import("../src/youtube.ts");
      const result = await reconcileYouTubeResumableUpload("https://www.googleapis.com/upload/youtube/v3/videos?upload_id=test", 2048);
      assert.deepEqual(result, { status: "completed", videoId: "private-video-id", privacyStatus: "private" });
    } finally { globalThis.fetch = originalFetch; }
  });
});
