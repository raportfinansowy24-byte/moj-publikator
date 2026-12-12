import assert from "node:assert/strict";
import testCase from "node:test";
import {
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
