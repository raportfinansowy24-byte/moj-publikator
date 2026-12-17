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
  timestampFromRunId,
  safeGeneratorFilename,
  validateGeneratorBaseUrl,
  shouldReprocessMetadataMissing,
  missingExportFields,
  readQaStatus,
  dispatchTelegramApproval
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




testCase("generator filename validation rejects unsafe paths and non-MP4 names", () => {
  assert.equal(safeGeneratorFilename("short-916-final.mp4"), "short-916-final.mp4");
  assert.equal(safeGeneratorFilename("../short-916-final.mp4"), null);
  assert.equal(safeGeneratorFilename("nested/short-916-final.mp4"), null);
  assert.equal(safeGeneratorFilename("short-916-final.mov"), null);
  assert.equal(safeGeneratorFilename(" short-916-final.mp4"), null);
});

testCase("production generator base URL requires a Railway private hostname", () => {
  assert.equal(
    validateGeneratorBaseUrl("http://remix-bankier-flow-studio-do-pix.railway.internal:8080", true),
    "http://remix-bankier-flow-studio-do-pix.railway.internal:8080"
  );
  assert.throws(
    () => validateGeneratorBaseUrl("https://remix-bankier-flow-studio-do-pixabay-production.up.railway.app", true),
    /private-network hostname/
  );
  assert.equal(
    validateGeneratorBaseUrl("https://remix-bankier-flow-studio-do-pixabay-production.up.railway.app", false),
    "https://remix-bankier-flow-studio-do-pixabay-production.up.railway.app"
  );
});


testCase("metadata-missing assets can resume intake when the existing metadata later becomes available", () => {
  assert.equal(shouldReprocessMetadataMissing("metadata_missing"), true);
  assert.equal(shouldReprocessMetadataMissing("received"), false);
  assert.equal(shouldReprocessMetadataMissing("pending_approval"), false);
  assert.equal(shouldReprocessMetadataMissing("approved"), false);
  assert.equal(shouldReprocessMetadataMissing(null), false);
});


testCase("incomplete generator export fields are reported without guessing values", () => {
  assert.deepEqual(
    missingExportFields({ output_filename: "short.mp4", output_url: null, duration_seconds: null }),
    ["output_url", "duration_seconds"]
  );
  assert.deepEqual(
    missingExportFields({ output_filename: null, output_url: null, duration_seconds: 12 }),
    ["output_filename", "output_url"]
  );
  assert.deepEqual(missingExportFields({ output_filename: "short.mp4", output_url: "/file", duration_seconds: 12 }), []);
});

testCase("Telegram QA caption reads the QA report from the stored assembly path", () => {
  assert.equal(readQaStatus({ render: { assembly: { qaReport: { status: "passed" } } } }), "passed");
  assert.equal(readQaStatus({ render: { assembly: { qaReport: { status: "blocked" } } } }), "blocked");
  assert.equal(readQaStatus({ render: { qaReport: { status: "passed" } } }), "not_reported");
  assert.equal(readQaStatus(null), "not_reported");
});

testCase("Telegram callback can approve while sendVideo is still awaiting its response", async () => {
  const asset = {
    id: "123e4567-e89b-12d3-a456-426614174000",
    status: "received",
    filename: "review.mp4",
    size_bytes: 2048,
    storage_path: "job/review.mp4",
    sha256: "a".repeat(64),
    metadata: { scriptTitle: "Reviewed short", socialMeta }
  };
  const originalFetch = globalThis.fetch;
  let callbackHandled = false;
  const response = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method || "GET").toUpperCase();
    if (url.includes("/storage/v1/object/authenticated/")) {
      return new Response(new Uint8Array([0, 1, 2, 3]), { status: 200 });
    }
    if (url.includes("/rest/v1/shorts_events")) return response([], 201);
    if (url.includes("/rest/v1/shorts_assets")) {
      if (method === "PATCH") {
        const body = JSON.parse(String(init?.body || "{}"));
        if (url.includes("status=eq.received")) {
          if (asset.status !== "received") return response([]);
          Object.assign(asset, body);
          return response([asset]);
        }
        if (url.includes("status=eq.pending_approval")) {
          if (asset.status !== "pending_approval") return response([]);
          Object.assign(asset, body);
          return response([asset]);
        }
        if (url.includes("telegram_message_id=is.null")) {
          if (asset.telegram_message_id == null) Object.assign(asset, body);
          return response([]);
        }
        return response([]);
      }
      if (url.includes("select=status")) return response([{ status: asset.status }]);
      return response([asset]);
    }
    if (url.includes("api.telegram.org") && url.endsWith("/sendVideo")) {
      assert.equal(asset.status, "pending_approval", "status must be claimed before Telegram can deliver the callback");
      const webhook = new Request("https://publisher.test/v1/telegram/webhook", {
        method: "POST",
        headers: {
          "x-telegram-bot-api-secret-token": "test-webhook-secret",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          callback_query: {
            id: "callback-1",
            data: "rf24:approve:" + asset.id,
            from: { id: 777 },
            message: { message_id: 456, chat: { id: -1001 } }
          }
        })
      });
      const callbackResponse = await handleShortsRequest(webhook, new URL(webhook.url));
      assert.equal(callbackResponse?.status, 200);
      callbackHandled = true;
      return response({ ok: true, result: { message_id: 456, chat: { id: -1001 } } });
    }
    if (url.includes("api.telegram.org")) return response({ ok: true, result: {} });
    throw new Error("Unexpected test fetch: " + url);
  }) as typeof fetch;
  try {
    await withEnv({
      TELEGRAM_BOT_TOKEN: "test-telegram-token",
      TELEGRAM_CHAT_ID: "-1001",
      TELEGRAM_APPROVER_USER_ID: "777",
      TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
      NODE_ENV: "test",
      POSTIZ_PUBLICATION_ENABLED: "true",
      POSTIZ_AUTO_PUBLISH: "true",
      SHORTS_PUBLICATION_ARMED: "true",
      POSTIZ_API_KEY: "test-postiz-key",
      POSTIZ_INTEGRATIONS: '{"youtube":"yt-1"}',
      SUPABASE_URL: "https://publisher.test",
      SUPABASE_SERVICE_ROLE_KEY: "test-db-secret"
    }, async () => {
      const result = await dispatchTelegramApproval(asset);
      assert.equal(callbackHandled, true);
      assert.equal(result.status, "approved", "sync must report the concurrent callback decision");
      assert.equal(asset.status, "approved", "send completion must not overwrite the concurrent approval");
      assert.equal(asset.telegram_message_id, 456);
      assert.equal(asset.approved_by, "777");
      // The fetch stub rejects any Postiz URL, proving disabled gates prevent the handoff.
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


testCase("Postiz publication remains locked unless the independent Postiz kill switch is enabled", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-key",
    POSTIZ_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "true",
    POSTIZ_PUBLICATION_ENABLED: null
  }, async () => {
    const response = await handleShortsRequest(
      new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-postiz", {
        method: "POST",
        headers: { "x-agent-api-key": "test-agent-key" }
      }),
      new URL("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-postiz")
    );
    assert.equal(response?.status, 423);
  });
});

testCase("Legacy native publishing stays disabled without its explicit legacy override", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-key",
    NATIVE_YOUTUBE_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "true",
    RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS: null
  }, async () => {
    const response = await handleShortsRequest(
      new Request("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-youtube-native", {
        method: "POST",
        headers: { "x-agent-api-key": "test-agent-key" }
      }),
      new URL("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-youtube-native")
    );
    assert.equal(response?.status, 423);
  });
});


testCase("generator intake remains locked until protected export access is explicitly verified", async () => {
  await withEnv({
    AGENT_API_KEY: "test-agent-key",
    GENERATOR_ASSEMBLY_READ_ENABLED: null
  }, async () => {
    const response = await handleShortsRequest(
      new Request("https://publisher.test/v1/shorts/sync", {
        method: "POST",
        headers: { "x-agent-api-key": "test-agent-key" }
      }),
      new URL("https://publisher.test/v1/shorts/sync")
    );
    assert.equal(response?.status, 423);
  });
});


testCase("Postiz status performs read-only connection and integration GET requests", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = String(init?.method || "GET").toUpperCase();
    calls.push({ url, method });
    if (url.endsWith("/is-connected")) return Response.json({ connected: true });
    if (url.endsWith("/integrations")) {
      return Response.json([{ id: "yt-private-id", name: "RF24 YouTube", identifier: "youtube", disabled: false }]);
    }
    throw new Error("Unexpected Postiz request " + method + " " + url);
  }) as typeof fetch;
  try {
    await withEnv({
      AGENT_API_KEY: "test-agent-key",
      POSTIZ_API_KEY: "test-postiz-key",
      POSTIZ_API_URL: "https://api.postiz.com/public/v1",
      POSTIZ_INTEGRATIONS: '{"youtube":"yt-private-id"}',
      POSTIZ_ALLOWED_HOSTS: null
    }, async () => {
      const url = new URL("https://publisher.test/v1/postiz/status");
      const response = await handleShortsRequest(
        new Request(url, { headers: { "x-agent-api-key": "test-agent-key" } }),
        url
      );
      assert.equal(response?.status, 200);
      const body = await response!.json();
      assert.equal(body.connected, true);
      assert.equal(body.integrations[0].name, "RF24 YouTube");
      assert.equal(JSON.stringify(body).includes("yt-private-id"), false);
      assert.deepEqual(calls.map((call) => [call.method, new URL(call.url).pathname]), [
        ["GET", "/public/v1/is-connected"],
        ["GET", "/public/v1/integrations"]
      ]);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

testCase("Postiz status refuses an unapproved host before sending the API key", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    throw new Error("Fetch must not be called for a non-allowlisted Postiz host");
  }) as typeof fetch;
  try {
    await withEnv({
      AGENT_API_KEY: "test-agent-key",
      POSTIZ_API_KEY: "test-postiz-secret",
      POSTIZ_API_URL: "https://attacker.example/public/v1",
      POSTIZ_INTEGRATIONS: '{"youtube":"yt-1"}',
      POSTIZ_ALLOWED_HOSTS: null
    }, async () => {
      const url = new URL("https://publisher.test/v1/postiz/status");
      const response = await handleShortsRequest(
        new Request(url, { headers: { "x-agent-api-key": "test-agent-key" } }),
        url
      );
      assert.equal(response?.status, 502);
      assert.equal(calls, 0);
      const body = await response!.text();
      assert.equal(body.includes("test-postiz-secret"), false);
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});


testCase("Postiz publication is impossible in test runtime even if every production switch is true", async () => {
  await withEnv({
    NODE_ENV: "test",
    AGENT_API_KEY: "test-agent-key",
    POSTIZ_PUBLICATION_ENABLED: "true",
    POSTIZ_AUTO_PUBLISH: "true",
    SHORTS_PUBLICATION_ARMED: "true",
    POSTIZ_API_KEY: "test-postiz-key",
    POSTIZ_INTEGRATIONS: '{"youtube":"yt-1"}'
  }, async () => {
    const url = new URL("https://publisher.test/v1/shorts/123e4567-e89b-12d3-a456-426614174000/publish-postiz");
    const response = await handleShortsRequest(
      new Request(url, { method: "POST", headers: { "x-agent-api-key": "test-agent-key" } }),
      url
    );
    assert.equal(response?.status, 423);
  });
});
