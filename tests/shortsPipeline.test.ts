import assert from "node:assert/strict";
import testCase from "node:test";
import {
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
