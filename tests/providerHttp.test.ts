import assert from "node:assert/strict";
import test from "node:test";
import { boundedProviderFetch, providerRequest, trustedUploadSessionUrl } from "../src/providerHttp.ts";

test("bounded provider transport returns bounded response bodies", async () => {
  const response = await boundedProviderFetch(async () => Response.json({ ok: true }), "https://api.example.test");
  assert.deepEqual(await response.json(), { ok: true });
});
test("bounded provider transport rejects oversized response bodies", async () => {
  await assert.rejects(() => boundedProviderFetch(async () => new Response("x".repeat(32)), "https://api.example.test", {}, 1000, 8), /size exceeded/);
});
test("ambiguous publish network failure is never retryable", async () => {
  await assert.rejects(() => providerRequest(async () => { throw new Error("socket reset"); }, "https://api.example.test", { operation: "publish" }), (error: any) => error.ambiguous === true && error.retryable === false);
});
test("read network failure remains safely retryable", async () => {
  await assert.rejects(() => providerRequest(async () => { throw new Error("socket reset"); }, "https://api.example.test", { operation: "read" }), (error: any) => error.ambiguous === false && error.retryable === true);
});
test("trusted provider session URLs reject untrusted hosts and protocols", () => {
  assert.equal(trustedUploadSessionUrl("youtube", "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc").includes("upload_id=abc"), true);
  assert.throws(() => trustedUploadSessionUrl("youtube", "https://evil.example/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc"), /not trusted/);
  assert.throws(() => trustedUploadSessionUrl("tiktok", "http://open-upload.tiktokapis.com/upload/"), /invalid/);
});

test("YouTube accepts canonical Location header with upload_id and no uploadType query", () => {
  const uri = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=opaque";
  assert.equal(trustedUploadSessionUrl("youtube", uri), uri);
});
test("trusted upload session URLs reject credentials, ports and fragments", () => {
  assert.throws(() => trustedUploadSessionUrl("youtube", "https://user@www.googleapis.com/upload/youtube/v3/videos?upload_id=x"), /invalid/);
  assert.throws(() => trustedUploadSessionUrl("youtube", "https://www.googleapis.com:8443/upload/youtube/v3/videos?upload_id=x"), /invalid/);
  assert.throws(() => trustedUploadSessionUrl("youtube", "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=x#fragment"), /invalid/);
});
