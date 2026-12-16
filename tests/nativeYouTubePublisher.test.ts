import assert from "node:assert/strict";
import test from "node:test";
import { publishApprovedYouTube, type NativePublicationState } from "../src/nativeYouTubePublisher.ts";

const assetId = "123e4567-e89b-42d3-a456-426614174000";
const metadata = { title: "Existing approved title", caption: "Existing caption", hashtags: ["#shorts"] };
const video = new Blob([new Uint8Array(2048)], { type: "video/mp4" });

function persistenceHarness() {
  const calls: string[] = [];
  let row: NativePublicationState | null = null;
  const persistence = {
    async findByIdempotencyKey(key: string) {
      calls.push("find");
      return row?.idempotency_key === key ? row : null;
    },
    async createWriteAhead(input: { assetId: string; integrationId: string; idempotencyKey: string }) {
      calls.push("write_ahead");
      row = { id: "publication-1", status: "publishing", idempotency_key: input.idempotencyKey };
      return row;
    },
    async saveEncryptedSession(id: string, ciphertext: string) {
      assert.equal(id, "publication-1");
      assert.equal(ciphertext, "encrypted-session");
      calls.push("persist_session");
      row = { ...row!, upload_session_ciphertext: ciphertext };
    },
    async markPublished(id: string, videoId: string) {
      assert.equal(id, "publication-1");
      calls.push("published");
      row = { ...row!, status: "published", provider_publish_id: videoId };
    },
    async markNeedsReconciliation(id: string, _reason: string) {
      assert.equal(id, "publication-1");
      calls.push("reconcile");
      row = { ...row!, status: "needs_reconciliation" };
    }
  };
  return { calls, persistence, get row() { return row; } };
}

test("native YouTube publication writes idempotency row and encrypted session before uploading bytes", async () => {
  const h = persistenceHarness();
  const provider = {
    async startUpload() {
      h.calls.push("start_session");
      return { sessionUri: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session", privacyStatus: "private" as const };
    },
    encryptSession() { h.calls.push("encrypt"); return "encrypted-session"; },
    async upload() {
      h.calls.push("upload_bytes");
      return { status: "uploaded" as const, videoId: "youtube-video-1", privacyStatus: "private" as const };
    }
  };
  const result = await publishApprovedYouTube({
    assetId, integrationId: "youtube-account-1", metadata, video, approvalStillMatches: true
  }, h.persistence, provider);
  assert.deepEqual(result, { status: "published", publicationId: "publication-1", videoId: "youtube-video-1" });
  assert.ok(h.calls.indexOf("write_ahead") < h.calls.indexOf("start_session"));
  assert.ok(h.calls.indexOf("persist_session") < h.calls.indexOf("upload_bytes"));
  assert.equal(h.row?.status, "published");
});

test("native YouTube publication never replays an existing ambiguous attempt", async () => {
  const h = persistenceHarness();
  const provider = {
    async startUpload() { h.calls.push("start_session"); return { sessionUri: "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session", privacyStatus: "private" as const }; },
    encryptSession() { return "encrypted-session"; },
    async upload() { h.calls.push("upload_bytes"); return { status: "needs_reconciliation" as const, reason: "HTTP 308" }; }
  };
  const input = { assetId, integrationId: "youtube-account-1", metadata, video, approvalStillMatches: true };
  const first = await publishApprovedYouTube(input, h.persistence, provider);
  assert.equal(first.status, "needs_reconciliation");
  const second = await publishApprovedYouTube(input, h.persistence, provider);
  assert.equal(second.status, "needs_reconciliation");
  assert.equal(h.calls.filter((call) => call === "start_session").length, 1);
  assert.equal(h.calls.filter((call) => call === "upload_bytes").length, 1);
});

test("native YouTube publication fails closed when approval no longer matches", async () => {
  const h = persistenceHarness();
  let providerCalled = false;
  const provider = {
    async startUpload() { providerCalled = true; throw new Error("must not run"); },
    encryptSession() { return "encrypted-session"; },
    async upload() { providerCalled = true; throw new Error("must not run"); }
  };
  await assert.rejects(
    () => publishApprovedYouTube({
      assetId, integrationId: "youtube-account-1", metadata, video, approvalStillMatches: false
    }, h.persistence, provider),
    /unchanged approved MP4 and metadata/
  );
  assert.equal(providerCalled, false);
  assert.equal(h.calls.length, 0);
});
