import assert from "node:assert/strict";
import test from "node:test";
import { publishApprovedTikTok, type TikTokPublicationRow } from "../src/nativeTikTokPublisher.ts";

const assetId = "123e4567-e89b-42d3-a456-426614174000";
const metadata = { caption: "Existing TikTok caption", hashtags: ["#shorts"] };
const video = new Blob([new Uint8Array(2048)], { type: "video/mp4" });

function harness() {
  const calls: string[] = [];
  let row: TikTokPublicationRow | null = null;
  const persistence = {
    async findByIdempotencyKey(key: string) { calls.push("find"); return row?.idempotency_key === key ? row : null; },
    async createWriteAhead(input: { assetId: string; integrationId: string; idempotencyKey: string }) {
      calls.push("write_ahead");
      row = { id: "tiktok-publication-1", status: "publishing", idempotency_key: input.idempotencyKey };
      return row;
    },
    async saveEncryptedSession(id: string, publishId: string, ciphertext: string) {
      assert.equal(id, "tiktok-publication-1");
      assert.equal(publishId, "tiktok-publish-1");
      assert.equal(ciphertext, "encrypted-upload-url");
      calls.push("persist_encrypted_session");
      row = { ...row!, provider_upload_id: publishId };
    },
    async markPublished(id: string, publishId: string, postId: string | null) {
      assert.equal(id, "tiktok-publication-1");
      calls.push("published");
      row = { ...row!, status: "published", provider_upload_id: publishId, provider_publish_id: postId };
    },
    async markFailed(id: string, publishId: string, _reason: string) {
      calls.push("failed");
      row = { ...row!, status: "failed", provider_upload_id: publishId };
    },
    async markNeedsReconciliation(id: string, publishId: string | null, _reason: string) {
      calls.push("reconcile");
      row = { ...row!, status: "needs_reconciliation", provider_upload_id: publishId };
    }
  };
  return { calls, persistence, get row() { return row; } };
}

test("TikTok publisher persists encrypted upload session before upload and records completion", async () => {
  const h = harness();
  const provider = {
    async start(_meta: typeof metadata, _video: Blob, _consent: any, hooks: any) {
      h.calls.push("init");
      await hooks.onSessionCreated({
        publishId: "tiktok-publish-1",
        uploadUrl: "https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=secret"
      });
      h.calls.push("upload");
      return { status: "uploaded" as const, publishId: "tiktok-publish-1" };
    },
    async status() {
      h.calls.push("status");
      return { status: "PUBLISH_COMPLETE" as const, failReason: null, uploadedBytes: 2048, postIds: [] };
    },
    encryptSession() { h.calls.push("encrypt"); return "encrypted-upload-url"; }
  };
  const result = await publishApprovedTikTok({
    assetId, integrationId: "tiktok-account-1", metadata, video,
    approvalStillMatches: true, platformConsentMatches: true, creatorUsername: "rf24"
  }, h.persistence, provider);
  assert.deepEqual(result, {
    status: "published", publicationId: "tiktok-publication-1", publishId: "tiktok-publish-1", postId: null
  });
  assert.ok(h.calls.indexOf("write_ahead") < h.calls.indexOf("init"));
  assert.ok(h.calls.indexOf("persist_encrypted_session") < h.calls.indexOf("upload"));
  assert.equal(h.row?.status, "published");
});

test("TikTok publisher never replays an existing ambiguous attempt", async () => {
  const h = harness();
  const provider = {
    async start(_meta: typeof metadata, _video: Blob, _consent: any, hooks: any) {
      h.calls.push("init");
      await hooks.onSessionCreated({ publishId: "tiktok-publish-1", uploadUrl: "https://open-upload.tiktokapis.com/video/?upload_id=1&upload_token=secret" });
      return { status: "needs_reconciliation" as const, publishId: "tiktok-publish-1", reason: "network unknown" };
    },
    async status() { throw new Error("status should not run"); },
    encryptSession() { return "encrypted-upload-url"; }
  };
  const input = {
    assetId, integrationId: "tiktok-account-1", metadata, video,
    approvalStillMatches: true, platformConsentMatches: true, creatorUsername: "rf24"
  };
  const first = await publishApprovedTikTok(input, h.persistence, provider);
  const second = await publishApprovedTikTok(input, h.persistence, provider);
  assert.equal(first.status, "needs_reconciliation");
  assert.equal(second.status, "needs_reconciliation");
  assert.equal(h.calls.filter((call) => call === "init").length, 1);
});

test("TikTok publisher fails closed without separate platform consent", async () => {
  const h = harness();
  let called = false;
  const provider = {
    async start() { called = true; throw new Error("must not run"); },
    async status() { throw new Error("must not run"); },
    encryptSession() { return "encrypted-upload-url"; }
  };
  await assert.rejects(() => publishApprovedTikTok({
    assetId, integrationId: "tiktok-account-1", metadata, video,
    approvalStillMatches: true, platformConsentMatches: false, creatorUsername: "rf24"
  }, h.persistence, provider), /explicit per-platform consent/);
  assert.equal(called, false);
  assert.equal(h.calls.length, 0);
});
