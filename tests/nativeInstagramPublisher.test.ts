import assert from "node:assert/strict";
import test from "node:test";
import { publishApprovedInstagramReel, type InstagramPublicationRow } from "../src/nativeInstagramPublisher.ts";

const assetId = "123e4567-e89b-42d3-a456-426614174000";

function harness() {
  const calls: string[] = [];
  let row: InstagramPublicationRow | null = null;
  const persistence = {
    async findByIdempotencyKey(key: string) { calls.push("find"); return row?.idempotency_key === key ? row : null; },
    async createWriteAhead(input: { assetId: string; integrationId: string; idempotencyKey: string }) {
      calls.push("write_ahead");
      row = { id: "instagram-publication-1", status: "publishing", idempotency_key: input.idempotencyKey };
      return row;
    },
    async saveContainer(id: string, containerId: string) {
      assert.equal(id, "instagram-publication-1");
      calls.push("persist_container");
      row = { ...row!, provider_container_id: containerId };
    },
    async markPublishStarted(id: string, containerId: string) {
      assert.equal(id, "instagram-publication-1");
      calls.push("publish_started");
      row = { ...row!, provider_container_id: containerId, provider_publish_started_at: "2026-12-16T00:00:00.000Z" };
    },
    async markPublished(id: string, containerId: string, mediaId: string) {
      assert.equal(id, "instagram-publication-1");
      calls.push("published");
      row = { ...row!, status: "published", provider_container_id: containerId, provider_publish_id: mediaId };
    },
    async markFailed(id: string, containerId: string, _reason: string) {
      calls.push("failed");
      row = { ...row!, status: "failed", provider_container_id: containerId };
    },
    async markNeedsReconciliation(id: string, containerId: string | null, _reason: string) {
      calls.push("reconcile");
      row = { ...row!, status: "needs_reconciliation", provider_container_id: containerId };
    }
  };
  return { calls, persistence, get row() { return row; } };
}

test("Instagram publisher persists container ID and only publishes after FINISHED", async () => {
  const h = harness();
  const provider = {
    async create() { h.calls.push("create"); return { containerId: "container-1" }; },
    async status() { h.calls.push("status"); return { status: "FINISHED" as const, containerId: "container-1" }; },
    async publish() { h.calls.push("publish"); return { mediaId: "media-1" }; }
  };
  const result = await publishApprovedInstagramReel({
    assetId, integrationId: "instagram-account-1", videoUrl: "https://media.example/short.mp4?token=short",
    caption: "Existing caption", approvalStillMatches: true, platformConsentMatches: true
  }, h.persistence, provider);
  assert.deepEqual(result, {
    status: "published", publicationId: "instagram-publication-1", containerId: "container-1", mediaId: "media-1"
  });
  assert.ok(h.calls.indexOf("write_ahead") < h.calls.indexOf("create"));
  assert.ok(h.calls.indexOf("persist_container") < h.calls.indexOf("publish_started"));
  assert.ok(h.calls.indexOf("publish_started") < h.calls.indexOf("publish"));
  assert.equal(h.row?.status, "published");
});

test("Instagram publisher never calls media_publish before FINISHED", async () => {
  const h = harness();
  const provider = {
    async create() { return { containerId: "container-1" }; },
    async status() { return { status: "IN_PROGRESS" as const, containerId: "container-1", detail: "Processing" }; },
    async publish() { h.calls.push("publish"); return { mediaId: "should-not-exist" }; }
  };
  const result = await publishApprovedInstagramReel({
    assetId, integrationId: "instagram-account-1", videoUrl: "https://media.example/short.mp4?token=short",
    caption: "Existing caption", approvalStillMatches: true, platformConsentMatches: true
  }, h.persistence, provider);
  assert.equal(result.status, "needs_reconciliation");
  assert.equal(h.calls.includes("publish"), false);
});

test("Instagram publisher fails closed without separate platform consent", async () => {
  const h = harness();
  let called = false;
  const provider = {
    async create() { called = true; throw new Error("must not run"); },
    async status() { throw new Error("must not run"); },
    async publish() { throw new Error("must not run"); }
  };
  await assert.rejects(() => publishApprovedInstagramReel({
    assetId, integrationId: "instagram-account-1", videoUrl: "https://media.example/short.mp4?token=short",
    caption: "Existing caption", approvalStillMatches: true, platformConsentMatches: false
  }, h.persistence, provider), /explicit per-platform consent/);
  assert.equal(called, false);
  assert.equal(h.calls.length, 0);
});

test("Instagram publisher never creates a second container for an existing ambiguous attempt", async () => {
  const h = harness();
  const provider = {
    async create() { h.calls.push("create"); return { containerId: "container-1" }; },
    async status() { return { status: "IN_PROGRESS" as const, containerId: "container-1", detail: "Processing" }; },
    async publish() { throw new Error("must not run"); }
  };
  const input = {
    assetId, integrationId: "instagram-account-1", videoUrl: "https://media.example/short.mp4?token=short",
    caption: "Existing caption", approvalStillMatches: true, platformConsentMatches: true
  };
  await publishApprovedInstagramReel(input, h.persistence, provider);
  const second = await publishApprovedInstagramReel(input, h.persistence, provider);
  assert.equal(second.status, "needs_reconciliation");
  assert.equal(h.calls.filter((call) => call === "create").length, 1);
});


test("Instagram publisher never retries media_publish after its write-ahead marker", async () => {
  const h = harness();
  let publishCalls = 0;
  const provider = {
    async create() { return { containerId: "container-1" }; },
    async status() { return { status: "FINISHED" as const, containerId: "container-1" }; },
    async publish() { publishCalls++; throw new Error("transport outcome unknown"); }
  };
  const input = {
    assetId, integrationId: "instagram-account-1", videoUrl: "https://media.example/short.mp4?token=short",
    caption: "Existing caption", approvalStillMatches: true, platformConsentMatches: true
  };
  const first = await publishApprovedInstagramReel(input, h.persistence, provider);
  const second = await publishApprovedInstagramReel(input, h.persistence, provider);
  assert.equal(first.status, "needs_reconciliation");
  assert.equal(second.status, "needs_reconciliation");
  assert.equal(publishCalls, 1);
});
