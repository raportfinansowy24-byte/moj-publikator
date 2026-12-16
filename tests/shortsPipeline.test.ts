import assert from "node:assert/strict";
import testCase from "node:test";
import { createHash } from "node:crypto";
import { handleShortsRequest } from "../src/shortsPipeline.ts";
import {
  approvalMatchesAsset,
  hasPlatformConsent,
  buildPostizSettings,
  canRetryPublication,
  findPostizPostResult,
  findUniquePipelineRun,
  isMp4,
  isPostizPublishingEnabled,
  isSocialMeta,
  timestampFromJobId,
  timestampFromRunId
} from "../src/shortsPipeline.ts";

const socialMeta = {
  tiktok: { caption: "TikTok caption", hashtags: ["#finanse"] },
  youtubeShorts: { title: "Short title", caption: "YouTube caption", hashtags: ["#shorts"] },
  instagramReels: { caption: "Reels caption", hashtags: ["#reels"] }
};

testCase("publisher requires both independent publication switches", () => {
  assert.equal(isPostizPublishingEnabled("", ""), false);
  assert.equal(isPostizPublishingEnabled("true", ""), false);
  assert.equal(isPostizPublishingEnabled("", "true"), false);
  assert.equal(isPostizPublishingEnabled("TRUE", "true"), false);
  assert.equal(isPostizPublishingEnabled("true", "true"), true);
});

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

testCase("Postiz provider settings meet platform-required schemas without regenerating copy", () => {
  const youtube = buildPostizSettings("youtube", socialMeta);
  assert.equal(youtube.__type, "youtube");
  assert.equal(youtube.title, socialMeta.youtubeShorts.title);
  assert.equal(youtube.type, "public");
  assert.equal(youtube.made_with_ai, true);

  const tiktok = buildPostizSettings("tiktok", socialMeta);
  assert.equal(tiktok.__type, "tiktok");
  assert.equal(tiktok.privacy_level, "PUBLIC_TO_EVERYONE");
  assert.equal(tiktok.content_posting_method, "DIRECT_POST");
  assert.equal(tiktok.video_made_with_ai, true);

  const instagram = buildPostizSettings("instagram", socialMeta);
  assert.equal(instagram.__type, "instagram");
  assert.equal(instagram.post_type, "post");
  assert.equal(instagram.made_with_ai, true);
});

testCase("publication retry is limited to one confirmed failed pre-post attempt", () => {
  assert.equal(canRetryPublication([{ status: "failed", attempt_count: 1, postiz_post_id: null }]), true);
  assert.equal(canRetryPublication([{ status: "failed", attempt_count: 2, postiz_post_id: null }]), false);
  assert.equal(canRetryPublication([{ status: "needs_reconciliation", attempt_count: 1, postiz_post_id: null }]), false);
  assert.equal(canRetryPublication([{ status: "failed", attempt_count: 1, postiz_post_id: "post-123" }]), false);
  assert.equal(canRetryPublication([]), false);
});

testCase("Postiz results match both documented string and legacy object integration shapes", () => {
  const rows = [
    { integration: "youtube-integration", postId: "post-youtube" },
    { integration: { id: "tiktok-integration" }, postId: "post-tiktok" }
  ];
  assert.equal(findPostizPostResult(rows, "youtube-integration")?.postId, "post-youtube");
  assert.equal(findPostizPostResult(rows, "tiktok-integration")?.postId, "post-tiktok");
  assert.equal(findPostizPostResult(rows, "missing"), null);
});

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

testCase("shorts status endpoint requires server API key and never exposes secret values", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-secret",
    SUPABASE_URL: null,
    SUPABASE_SERVICE_ROLE_KEY: null,
    GENERATOR_SUPABASE_SERVICE_ROLE_KEY: null,
    TELEGRAM_BOT_TOKEN: "test-telegram-secret",
    TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
    POSTIZ_API_KEY: "test-postiz-secret",
    POSTIZ_AUTO_PUBLISH: null,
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
    assert.equal(body.postiz_publish_enabled, false);
    const serialized = JSON.stringify(body);
    for (const secret of ["test-agent-secret", "test-telegram-secret", "test-webhook-secret", "test-postiz-secret"]) {
      assert.equal(serialized.includes(secret), false);
    }
  });
});

testCase("public publishing endpoint stays locked unless both independent switches are enabled", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-secret",
    POSTIZ_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "false"
  }, async () => {
    const request = new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish", {
      method: "POST",
      headers: { "x-agent-api-key": "test-agent-secret" }
    });
    const response = await handleShortsRequest(request, new URL(request.url));
    assert.equal(response?.status, 423);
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
