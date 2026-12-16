import assert from "node:assert/strict";
import test from "node:test";
import {
  createInstagramReelContainer,
  getInstagramReelContainerStatus,
  publishFinishedInstagramReel
} from "../src/instagram.ts";

async function withEnv(run: () => Promise<void>) {
  const keys = ["INSTAGRAM_ACCESS_TOKEN", "INSTAGRAM_USER_ID", "INSTAGRAM_MEDIA_HOSTS"];
  const previous = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.INSTAGRAM_ACCESS_TOKEN = "test-token";
  process.env.INSTAGRAM_USER_ID = "123456789";
  process.env.INSTAGRAM_MEDIA_HOSTS = "media.raport-finansowy24.pl";
  try { await run(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("Instagram container requires explicit per-post consent", async () => {
  await withEnv(async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => { calls++; return Response.json({ id: "container-1" }); }) as typeof fetch;
    try {
      await assert.rejects(() => createInstagramReelContainer({
        videoUrl: "https://media.raport-finansowy24.pl/short.mp4?sig=temporary",
        caption: "Approved caption",
        explicitlyConfirmed: false
      }), /explicit per-post user consent/);
      assert.equal(calls, 0);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test("Instagram container rejects media URLs outside the configured host allowlist", async () => {
  await withEnv(async () => {
    await assert.rejects(() => createInstagramReelContainer({
      videoUrl: "https://evil.example/short.mp4",
      caption: "Approved caption",
      explicitlyConfirmed: true
    }), /not in the server allowlist/);
  });
});

test("Instagram publishing is blocked until container status is FINISHED", async () => {
  await withEnv(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ status_code: "IN_PROGRESS", status: "Processing" })) as typeof fetch;
    try {
      await assert.rejects(() => publishFinishedInstagramReel({
        containerId: "container-1",
        explicitlyConfirmed: true
      }), /not FINISHED/);
    } finally { globalThis.fetch = originalFetch; }
  });
});

test("Instagram container status accepts FINISHED and returns container identity", async () => {
  await withEnv(async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => Response.json({ status_code: "FINISHED", status: "Finished" })) as typeof fetch;
    try {
      assert.deepEqual(await getInstagramReelContainerStatus("container-1"), {
        status: "FINISHED",
        containerId: "container-1"
      });
    } finally { globalThis.fetch = originalFetch; }
  });
});
