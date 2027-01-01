import assert from "node:assert/strict";
import test from "node:test";
import {
  ackCreatorShort,
  downloadCreatorShort,
  getCreatorPublisherStatus,
  isCreatorPublisherConfigured,
  listCreatorShorts,
  resolveCreatorPublisherConfig,
} from "../src/creatorPublisherClient.ts";

const config = { baseUrl: "https://creator.example.com", apiKey: "secret-key" };

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("resolveCreatorPublisherConfig trims trailing slashes and env", () => {
  const resolved = resolveCreatorPublisherConfig({
    CREATOR_BASE_URL: " https://creator.example.com/// ",
    CREATOR_PUBLISHER_KEY: " key-123 ",
  });
  assert.equal(resolved.baseUrl, "https://creator.example.com");
  assert.equal(resolved.apiKey, "key-123");
  assert.equal(isCreatorPublisherConfigured(resolved), true);
  assert.equal(isCreatorPublisherConfigured({ baseUrl: "", apiKey: "k" }), false);
  assert.equal(isCreatorPublisherConfigured({ baseUrl: "https://x", apiKey: "" }), false);
});

test("authenticated calls fail closed when not configured", async () => {
  const empty = { baseUrl: "", apiKey: "" };
  await assert.rejects(listCreatorShorts(empty), /CREATOR_NOT_CONFIGURED/);
  await assert.rejects(downloadCreatorShort(empty, "job-123456"), /CREATOR_NOT_CONFIGURED/);
  await assert.rejects(ackCreatorShort(empty, "job-123456", {}), /CREATOR_NOT_CONFIGURED/);
  await assert.rejects(
    getCreatorPublisherStatus(empty),
    /CREATOR_NOT_CONFIGURED/,
  );
});

test("listCreatorShorts sends Bearer key and includePublished flag", async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchFn = async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return jsonResponse({ ok: true, count: 1, includePublished: true, shorts: [{ jobId: "job-123456" }] });
  };
  const list = await listCreatorShorts(config, { includePublished: true }, fetchFn);
  assert.equal(list.count, 1);
  assert.equal(calls[0].url, "https://creator.example.com/api/publisher/shorts?includePublished=1");
  assert.equal((calls[0].init?.headers as Record<string, string>).Authorization, "Bearer secret-key");
});

test("downloadCreatorShort validates jobId and returns filename from disposition", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]).buffer;
  const fetchFn = async () =>
    new Response(bytes, {
      status: 200,
      headers: {
        "Content-Type": "video/mp4",
        "Content-Disposition": 'attachment; filename="short-916.mp4"',
      },
    });
  const file = await downloadCreatorShort(config, "job-123456", fetchFn);
  assert.equal(file.filename, "short-916.mp4");
  assert.equal(file.contentType, "video/mp4");
  await assert.rejects(downloadCreatorShort(config, "../etc/passwd", fetchFn), /Invalid creator jobId/);
});

test("ackCreatorShort posts JSON with Bearer key", async () => {
  let seen: { url: string; init?: RequestInit } | null = null;
  const fetchFn = async (url: string, init?: RequestInit) => {
    seen = { url, init };
    return jsonResponse({ ok: true, jobId: "job-123456" });
  };
  const result = await ackCreatorShort(
    config,
    "job-123456",
    { platform: "youtube", publishedUrl: "https://youtube.com/watch?v=abc" },
    fetchFn,
  );
  assert.equal(result.ok, true);
  assert.equal(seen!.url, "https://creator.example.com/api/publisher/shorts/job-123456/ack");
  assert.equal(seen!.init?.method, "POST");
  const body = JSON.parse(String(seen!.init?.body)) as Record<string, unknown>;
  assert.equal(body.platform, "youtube");
});

test("non-OK creator responses throw with status", async () => {
  const fetchFn = async () => jsonResponse({ error: "Nieprawidłowy klucz" }, 401);
  await assert.rejects(listCreatorShorts(config, {}, fetchFn), /HTTP 401/);
});
