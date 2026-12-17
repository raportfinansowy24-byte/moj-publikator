import assert from "node:assert/strict";
import testCase from "node:test";
import { createHash } from "node:crypto";
import { handleShortsRequest } from "../src/shortsPipeline.ts";
import {
  approvalMatchesAsset,
  hasPlatformConsent,
  findUniquePipelineRun,
  isMp4,
  isSocialMeta,
  timestampFromJobId,
  timestampFromRunId
} from "../src/shortsPipeline.ts";


async function withEnv(values: Record<string, string | null>, run: () => Promise<void>) {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === null) delete process.env[key];
    else process.env[key] = value;
  }
  try { await run(); }
  finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const socialMeta = {
  tiktok: { caption: "TikTok caption", hashtags: ["#finanse"] },
  youtubeShorts: { title: "Short title", caption: "YouTube caption", hashtags: ["#shorts"] },
  instagramReels: { caption: "Reels caption", hashtags: ["#reels"] }
};

testCase("source job and pipeline run timestamps are parsed strictly", () => {
  assert.equal(timestampFromJobId("stock_script-1797031515707-07zj"), 1797031515707);
  assert.equal(timestampFromRunId("run_flow_1797031516631_nt9s7i"), 1797031516631);
  assert.equal(timestampFromJobId("../stock_script-1797031515707-07zj"), null);
  assert.equal(timestampFromRunId("run_flow_123_bad"), null);
});

testCase("metadata matcher accepts one unique nearby existing socialMeta run", () => {
  const runs = [
    { id: "run_flow_1797031516631_nt9s7i", plan: { socialMeta }, title: "Known title" },
    { id: "run_flow_1797031416631_nt9s7i", plan: { socialMeta }, title: "Old title" }
  ];
  const result = findUniquePipelineRun("stock_script-1797031515707-07zj", runs);
  assert.equal(result.candidates, 1);
  assert.equal(result.run?.title, "Known title");
  assert.equal(result.deltaMs, 924);
});

testCase("metadata matcher refuses a candidate outside the five-second safe window", () => {
  const run = { id: "run_flow_1797031520708_nt9s7i", plan: { socialMeta }, title: "Too far" };
  const result = findUniquePipelineRun("stock_script-1797031515707-07zj", [run]);
  assert.equal(result.run, null);
  assert.equal(result.candidates, 0);
});

testCase("metadata matcher refuses ambiguous or absent matches", () => {
  const run = { id: "run_flow_1797031516631_nt9s7i", plan: { socialMeta }, title: "Known title" };
  const ambiguous = findUniquePipelineRun("stock_script-1797031515707-07zj", [run, { ...run, id: "run_flow_1797031517000_abc123" }]);
  assert.equal(ambiguous.run, null);
  assert.equal(ambiguous.candidates, 2);
  const missing = findUniquePipelineRun("stock_script-1797031515707-07zj", []);
  assert.equal(missing.run, null);
  assert.equal(missing.candidates, 0);
});

testCase("social metadata must contain platform-specific existing captions and hashtags", () => {
  assert.equal(isSocialMeta(socialMeta), true);
  assert.equal(isSocialMeta({ ...socialMeta, youtubeShorts: { caption: "missing title", hashtags: [] } }), false);
  assert.equal(isSocialMeta(null), false);
});

testCase("MP4 validation checks the ISO BMFF ftyp marker and file size", () => {
  const valid = new Uint8Array(16);
  valid.set(new TextEncoder().encode("....ftypisom"));
  assert.equal(isMp4(valid), true);
  assert.equal(isMp4(new Uint8Array(16)), false);
  assert.equal(isMp4(new Uint8Array(8)), false);
});

testCase("shorts status endpoint requires server API key and never exposes secret values", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-secret",
    SUPABASE_URL: null,
    SUPABASE_SERVICE_ROLE_KEY: null,
    GENERATOR_SUPABASE_SERVICE_ROLE_KEY: null,
    TELEGRAM_BOT_TOKEN: "test-telegram-secret",
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
    SHORTS_PUBLICATION_ARMED: null
  }, async () => {
    const unauthorized = new Request("https://publisher.test/v1/shorts/status");
    const denied = await handleShortsRequest(unauthorized, new URL(unauthorized.url));
    assert.equal(denied?.status, 401);

    const request = new Request("https://publisher.test/v1/shorts/status", {
      headers: { "x-agent-api-key": "test-agent-secret" }
    });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 200);
    const body = await response!.json();
    assert.equal(body.scheduler_enabled, false);
    assert.equal(body.youtube_native_enabled, false);
    assert.equal(body.tiktok_native_enabled, false);
    assert.equal(body.instagram_native_enabled, false);
    assert.equal("postiz_publish_enabled" in body, false);
    const serialized = JSON.stringify(body);
    for (const secret of ["test-agent-secret", "test-telegram-secret", "test-webhook-secret"]) {
      assert.equal(serialized.includes(secret), false);
    }
  });
});

testCase("Telegram webhook rejects requests without its secret token", async () => {
  await withEnv({ TELEGRAM_WEBHOOK_SECRET: null }, async () => {
    const request = new Request("https://publisher.test/v1/telegram/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({})
    });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 401);
  });
});


testCase("approval is bound to the exact approved media and metadata snapshot", () => {
  const metadata = { socialMeta, scriptTitle: "Reviewed title" };
  const asset = {
    approved_at: "2026-12-16T00:00:00.000Z",
    approved_sha256: "a".repeat(64),
    sha256: "a".repeat(64),
    approved_metadata_sha256: createHash("sha256").update(JSON.stringify(metadata)).digest("hex"),
    metadata
  };
  assert.equal(approvalMatchesAsset(asset), true);
  assert.equal(approvalMatchesAsset({ ...asset, sha256: "b".repeat(64) }), false);
  assert.equal(approvalMatchesAsset({ ...asset, metadata: { ...metadata, scriptTitle: "Changed after approval" } }), false);
  assert.equal(approvalMatchesAsset({ ...asset, approved_at: null }), false);
});


testCase("native YouTube publishing endpoint stays locked unless both independent switches are enabled", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-secret",
    NATIVE_YOUTUBE_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "false",
    SUPABASE_URL: null,
    SUPABASE_SERVICE_ROLE_KEY: null
  }, async () => {
    const request = new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-youtube-native", {
      method: "POST",
      headers: { "x-agent-api-key": "test-agent-secret" }
    });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 423);
  });
});


testCase("native YouTube reconciliation endpoint requires server authentication", async () => {
  await withEnv({ AGENT_API_KEY: "test-agent-secret" }, async () => {
    const request = new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/reconcile-youtube-native", { method: "POST" });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 401);
  });
});


testCase("platform consent is separate, platform-specific, and bound to the approver", () => {
  const metadata = { socialMeta, scriptTitle: "Reviewed title" };
  const digest = createHash("sha256").update(JSON.stringify(metadata)).digest("hex");
  const asset = {
    status: "approved",
    approved_by: "telegram-user-1",
    approved_at: "2026-12-16T00:00:00.000Z",
    approved_sha256: "a".repeat(64),
    sha256: "a".repeat(64),
    approved_metadata_sha256: digest,
    metadata,
    platform_consents: {
      youtube: { consented_at: "2026-12-16T00:01:00.000Z", user_id: "telegram-user-1", privacy_level: "private" }
    }
  };
  assert.equal(hasPlatformConsent(asset, "youtube"), true);
  assert.equal(hasPlatformConsent(asset, "tiktok"), false);
  assert.equal(hasPlatformConsent({ ...asset, platform_consents: { youtube: { consented_at: "x", user_id: "other" } } }, "youtube"), false);
  assert.equal(hasPlatformConsent({ ...asset, status: "rejected" }, "youtube"), false);
});


testCase("native TikTok publish endpoint stays locked unless both independent switches are enabled", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-secret",
    NATIVE_TIKTOK_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "false",
    SUPABASE_URL: null,
    SUPABASE_SERVICE_ROLE_KEY: null
  }, async () => {
    const request = new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-tiktok-native", {
      method: "POST",
      headers: { "x-agent-api-key": "test-agent-secret" }
    });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 423);
  });
});

testCase("native TikTok reconciliation endpoint requires server authentication", async () => {
  await withEnv({ AGENT_API_KEY: "test-agent-secret" }, async () => {
    const request = new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/reconcile-tiktok-native", { method: "POST" });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 401);
  });
});


testCase("native Instagram publish endpoint stays locked unless both independent switches are enabled", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-secret",
    NATIVE_INSTAGRAM_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "false",
    SUPABASE_URL: null,
    SUPABASE_SERVICE_ROLE_KEY: null
  }, async () => {
    const request = new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-instagram-native", {
      method: "POST",
      headers: { "x-agent-api-key": "test-agent-secret" }
    });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 423);
  });
});

testCase("native Instagram reconciliation endpoint requires server authentication", async () => {
  await withEnv({ AGENT_API_KEY: "test-agent-secret" }, async () => {
    const request = new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/reconcile-instagram-native", { method: "POST" });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 401);
  });
});


testCase("manual sync imports one completed generator MP4 with its existing matched social metadata", async () => {
  const originalFetch = globalThis.fetch;
  const jobId = "stock_script-1797031515707-07zj";
  const filename = "short-916-existing-final.mp4";
  const baseUrl = "http://remix-bankier-flow-studio-do-pix.railway.internal:8080";
  const mp4 = new Uint8Array(2048);
  mp4.set(new TextEncoder().encode("....ftypisom"));
  const metadata = {
    tiktok: { caption: "Existing TikTok caption", hashtags: ["#finanse"] },
    youtubeShorts: { title: "Existing title", caption: "Existing YouTube caption", hashtags: ["#shorts"] },
    instagramReels: { caption: "Existing Reels caption", hashtags: ["#reels"] }
  };
  const job = {
    id: jobId, status: "completed", output_url: "/api/assembly/files/" + jobId + "/" + filename,
    output_filename: filename, duration_seconds: 15, file_size_bytes: mp4.byteLength,
    short_metadata: {}, created_at: "2026-12-17T00:00:00.000Z", updated_at: "2026-12-17T00:00:01.000Z",
    title: "Generator title"
  };
  const run = { id: "run_flow_1797031516631_nt9s7i", title: "Existing pipeline title", plan: { socialMeta: metadata } };
  let uploaded = false;
  let insertedAsset: any = null;
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("https://generator-db.test/rest/v1/short_jobs")) return Response.json([job]);
    if (url.startsWith("https://generator-db.test/rest/v1/short_pipeline_runs")) return Response.json([run]);
    if (url === baseUrl + "/api/assembly/job/" + jobId) {
      return Response.json({ jobId, exists: true, assembledVideo: { filename, videoUrl: job.output_url, fileSizeBytes: mp4.byteLength, durationSec: 15 }, renderStatus: { status: "completed" } });
    }
    if (url === baseUrl + job.output_url) return new Response(mp4, { headers: { "content-type": "video/mp4" } });
    if (url.includes("/storage/v1/object/rf24-shorts/")) { uploaded = true; return new Response(null, { status: 200 }); }
    if (url.includes("/rest/v1/shorts_assets?on_conflict=source_job_id")) {
      insertedAsset = JSON.parse(String(init?.body));
      return Response.json([{ id: "123e4567-e89b-12d3-a456-426614174000", ...insertedAsset }], { status: 201 });
    }
    if (url.includes("/rest/v1/shorts_events")) return new Response(null, { status: 201 });
    throw new Error("Unexpected mocked request: " + url);
  }) as typeof fetch;
  try {
    await withEnv({
      AGENT_API_KEY: "test-agent-secret",
      GENERATOR_BASE_URL: baseUrl,
      GENERATOR_SUPABASE_URL: "https://generator-db.test",
      GENERATOR_SUPABASE_SERVICE_ROLE_KEY: "generator-read-secret",
      GENERATOR_METADATA_MATCH_WINDOW_MS: "5000",
      SUPABASE_URL: "https://publisher-db.test",
      SUPABASE_SERVICE_ROLE_KEY: "publisher-write-secret",
      SHORTS_STORAGE_BUCKET: "rf24-shorts",
      TELEGRAM_BOT_TOKEN: null,
      TELEGRAM_CHAT_ID: null,
      NODE_ENV: "test"
    }, async () => {
      const request = new Request("https://publisher.test/v1/shorts/sync", {
        method: "POST", headers: { "x-agent-api-key": "test-agent-secret" }
      });
      const response = await handleShortsRequest(request, new URL(request.url));
      assert.equal(response?.status, 200);
      const body = await response!.json();
      assert.equal(body.checked, 1);
      assert.equal(body.results[0].result, "imported");
      assert.equal(body.results[0].status, "received");
      assert.equal(uploaded, true);
      assert.equal(insertedAsset.status, "received");
      assert.deepEqual(insertedAsset.metadata.socialMeta, metadata);
      assert.equal(insertedAsset.source_pipeline_run_id, run.id);
      assert.equal(insertedAsset.sha256, createHash("sha256").update(mp4).digest("hex"));
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

testCase("production intake refuses a public generator URL before attempting assembly download", async () => {
  const originalFetch = globalThis.fetch;
  const jobId = "stock_script-1797031515707-07zj";
  const filename = "short-916-existing-final.mp4";
  const metadata = {
    tiktok: { caption: "TikTok caption", hashtags: ["#finanse"] },
    youtubeShorts: { title: "Short title", caption: "YouTube caption", hashtags: ["#shorts"] },
    instagramReels: { caption: "Reels caption", hashtags: ["#reels"] }
  };
  const job = {
    id: jobId, status: "completed", output_url: "/api/assembly/files/" + jobId + "/" + filename,
    output_filename: filename, file_size_bytes: 1024, title: "Generator title"
  };
  const run = { id: "run_flow_1797031516631_nt9s7i", title: "Pipeline title", plan: { socialMeta: metadata } };
  globalThis.fetch = (async (input: any) => {
    const url = String(input);
    if (url.startsWith("https://generator-db.test/rest/v1/short_jobs")) return Response.json([job]);
    if (url.startsWith("https://generator-db.test/rest/v1/short_pipeline_runs")) return Response.json([run]);
    throw new Error("Public generator endpoint must not be contacted");
  }) as typeof fetch;
  try {
    await withEnv({
      AGENT_API_KEY: "test-agent-secret",
      GENERATOR_BASE_URL: "https://remix-bankier-flow-studio-do-pixabay-production.up.railway.app",
      GENERATOR_SUPABASE_URL: "https://generator-db.test",
      GENERATOR_SUPABASE_SERVICE_ROLE_KEY: "generator-read-secret",
      SUPABASE_URL: "https://publisher-db.test",
      SUPABASE_SERVICE_ROLE_KEY: "publisher-write-secret",
      NODE_ENV: "production"
    }, async () => {
      const request = new Request("https://publisher.test/v1/shorts/sync", {
        method: "POST", headers: { "x-agent-api-key": "test-agent-secret" }
      });
      const response = await handleShortsRequest(request, new URL(request.url));
      assert.equal(response?.status, 200);
      const body = await response!.json();
      assert.equal(body.checked, 1);
      assert.equal(body.results[0].result, "error");
      assert.match(body.results[0].error, /private-network hostname/);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});