import { archiveShortToGoogleDrive } from "./googleDrive.ts";
import { publishApprovedYouTube } from "./nativeYouTubePublisher.ts";
import { decryptPublicationSessionUri } from "./publicationSessionCrypto.ts";
import { publicationIdempotencyKey } from "./publicationIdentity.ts";
import { reconcileYouTubeResumableUpload } from "./youtube.ts";
import { publishApprovedTikTok } from "./nativeTikTokPublisher.ts";
import { fetchTikTokPublishStatus, uploadTikTokVideoChunks } from "./tiktok.ts";
import { publishApprovedInstagramReel } from "./nativeInstagramPublisher.ts";
import { createHash, timingSafeEqual } from "node:crypto";

const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const TELEGRAM_VIDEO_LIMIT = 45 * 1024 * 1024;
const DEFAULT_MATCH_WINDOW_MS = 5_000;
const DEFAULT_GENERATOR_URL = "https://remix-bankier-flow-studio-do-pixabay-production.up.railway.app";
const BUCKET = process.env.SHORTS_STORAGE_BUCKET || "rf24-shorts";

type Row = Record<string, any>;
type SocialMeta = {
  tiktok: { caption: string; hashtags: string[] };
  youtubeShorts: { title: string; caption: string; hashtags: string[] };
  instagramReels: { caption: string; hashtags: string[] };
};

const env = (key: string) => (process.env[key] || "").trim();
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function equalSecret(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(req: Request): boolean {
  const expected = env("AGENT_API_KEY");
  return Boolean(expected) && equalSecret(req.headers.get("x-agent-api-key") || "", expected);
}

export function isPostizPublishingEnabled(autoPublish = env("POSTIZ_AUTO_PUBLISH"), armed = env("SHORTS_PUBLICATION_ARMED")): boolean {
  return autoPublish === "true" && armed === "true";
}

export function timestampFromJobId(id: string): number | null {
  const match = /^stock_script-(\d{13})-[a-z0-9]+$/i.exec(id);
  return match ? Number(match[1]) : null;
}

export function timestampFromRunId(id: string): number | null {
  const match = /^run_flow_(\d{13})_[a-z0-9]+$/i.exec(id);
  return match ? Number(match[1]) : null;
}

export function isSocialMeta(value: unknown): value is SocialMeta {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as any;
  const validChannel = (channel: any, requireTitle = false) =>
    channel && typeof channel === "object"
    && typeof channel.caption === "string" && channel.caption.trim().length > 0
    && Array.isArray(channel.hashtags)
    && channel.hashtags.every((tag: unknown) => typeof tag === "string")
    && (!requireTitle || (typeof channel.title === "string" && channel.title.trim().length >= 2 && channel.title.trim().length <= 100));
  return validChannel(item.tiktok)
    && validChannel(item.youtubeShorts, true)
    && validChannel(item.instagramReels);
}

export function findUniquePipelineRun(jobId: string, runs: Row[], windowMs = DEFAULT_MATCH_WINDOW_MS): { run: Row | null; candidates: number; deltaMs: number | null } {
  const jobTimestamp = timestampFromJobId(jobId);
  if (!jobTimestamp) return { run: null, candidates: 0, deltaMs: null };
  const candidates = runs
    .filter((run) => isSocialMeta(run.plan?.socialMeta))
    .map((run) => ({ run, timestamp: timestampFromRunId(String(run.id || "")) }))
    .filter((item) => item.timestamp !== null && Math.abs((item.timestamp as number) - jobTimestamp) <= windowMs)
    .sort((a, b) => Math.abs((a.timestamp as number) - jobTimestamp) - Math.abs((b.timestamp as number) - jobTimestamp));
  if (candidates.length !== 1) return { run: null, candidates: candidates.length, deltaMs: candidates.length ? Math.abs((candidates[0].timestamp as number) - jobTimestamp) : null };
  return { run: candidates[0].run, candidates: 1, deltaMs: Math.abs((candidates[0].timestamp as number) - jobTimestamp) };
}

export function findPostizPostResult(rows: Row[], integrationId: string): Row | null {
  return rows.find((row) => {
    const returnedIntegration = typeof row.integration === "string"
      ? row.integration
      : row.integration?.id;
    return returnedIntegration === integrationId;
  }) || null;
}

export function canRetryPublication(rows: Row[]): boolean {
  return rows.length > 0 && rows.every((row) =>
    row.status === "failed" && !row.postiz_post_id && Number(row.attempt_count) < 2
  );
}

export function isMp4(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp" && bytes.length <= MAX_VIDEO_BYTES;
}

function metadataSha256(metadata: unknown): string {
  return createHash("sha256").update(JSON.stringify(metadata ?? {})).digest("hex");
}

export function approvalMatchesAsset(asset: Row): boolean {
  return Boolean(asset.approved_at && asset.approved_sha256 && asset.approved_metadata_sha256
    && asset.approved_sha256 === asset.sha256
    && asset.approved_metadata_sha256 === metadataSha256(asset.metadata));
}

export function hasPlatformConsent(asset: Row, platform: "youtube" | "tiktok" | "instagram"): boolean {
  const consent = asset.platform_consents?.[platform];
  return Boolean((asset.status === "approved" || asset.status === "needs_reconciliation") && approvalMatchesAsset(asset)
    && consent?.consented_at && consent?.user_id && consent.user_id === asset.approved_by);
}

function safeError(error: unknown): string {
  let message = error instanceof Error ? error.message : "Unknown error";
  for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "POSTIZ_API_KEY", "SUPABASE_SERVICE_ROLE_KEY", "GENERATOR_SUPABASE_SERVICE_ROLE_KEY", "AGENT_API_KEY"]) {
    const secret = env(key);
    if (secret) message = message.split(secret).join("[redacted]");
  }
  return message.slice(0, 240);
}

function publisherDbConfig() {
  const url = env("SUPABASE_URL").replace(/\/+$/, "");
  const key = env("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Publisher Supabase configuration is incomplete");
  return { url, key };
}

function generatorDbConfig() {
  const url = (env("GENERATOR_SUPABASE_URL") || "https://zzocnvnkqsodnevxflmy.supabase.co").replace(/\/+$/, "");
  const key = env("GENERATOR_SUPABASE_SERVICE_ROLE_KEY");
  if (!key) throw new Error("Generator Supabase read credential is not configured");
  return { url, key };
}

async function publisherDb(path: string, init: RequestInit = {}): Promise<any> {
  const { url, key } = publisherDbConfig();
  const headers = new Headers(init.headers);
  headers.set("apikey", key);
  headers.set("Authorization", "Bearer " + key);
  if (init.body) headers.set("Content-Type", "application/json");
  const response = await fetch(url + "/rest/v1/" + path, { ...init, headers, signal: init.signal || AbortSignal.timeout(25_000) });
  const body = await response.text();
  if (!response.ok) throw new Error("Publisher database request failed (" + response.status + ")");
  return body ? JSON.parse(body) : null;
}

async function generatorDb(path: string): Promise<any> {
  const { url, key } = generatorDbConfig();
  const response = await fetch(url + "/rest/v1/" + path, {
    headers: { apikey: key, Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(25_000)
  });
  const body = await response.text();
  if (!response.ok) throw new Error("Generator database read failed (" + response.status + ")");
  return body ? JSON.parse(body) : null;
}

async function uploadToStorage(path: string, bytes: Uint8Array): Promise<void> {
  const { url, key } = publisherDbConfig();
  const safePath = path.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(url + "/storage/v1/object/" + BUCKET + "/" + safePath, {
    method: "POST",
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "video/mp4", "x-upsert": "false" },
    body: new Blob([bytes], { type: "video/mp4" }),
    signal: AbortSignal.timeout(120_000)
  });
  if (!response.ok) throw new Error("Publisher Storage upload failed (" + response.status + ")");
}

async function downloadFromStorage(path: string): Promise<Blob> {
  const { url, key } = publisherDbConfig();
  const safePath = path.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(url + "/storage/v1/object/authenticated/" + BUCKET + "/" + safePath, {
    headers: { apikey: key, Authorization: "Bearer " + key },
    signal: AbortSignal.timeout(120_000)
  });
  if (!response.ok) throw new Error("Publisher Storage download failed (" + response.status + ")");
  return response.blob();
}

async function addEvent(assetId: string, type: string, from: string | null, to: string | null, details: Row = {}, externalId?: string) {
  await publisherDb("shorts_events", {
    method: "POST",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ asset_id: assetId, event_type: type, from_status: from, to_status: to, actor_type: "system", details, ...(externalId ? { external_id: externalId } : {}) })
  });
}

async function findAssetBySourceJob(jobId: string): Promise<Row | null> {
  const rows = await publisherDb("shorts_assets?select=*&source_job_id=eq." + encodeURIComponent(jobId) + "&limit=1");
  return rows?.[0] || null;
}

function socialCaption(meta: SocialMeta, provider: string): string {
  const normalized = provider.toLowerCase().replace(/[-_ ]/g, "");
  const channel = normalized === "youtube" || normalized === "youtubeshorts"
    ? meta.youtubeShorts
    : normalized === "tiktok"
      ? meta.tiktok
      : normalized === "instagram" || normalized === "instagramreels"
        ? meta.instagramReels
        : null;
  if (!channel) throw new Error("No existing social metadata for Postiz provider " + provider);
  return [channel.caption, channel.hashtags.join(" ")].filter(Boolean).join("\n\n");
}

async function sendTelegramApproval(asset: Row): Promise<{ chatId: string; messageId: number }> {
  const token = env("TELEGRAM_BOT_TOKEN");
  const chatId = env("TELEGRAM_CHAT_ID");
  if (!token || !chatId) throw new Error("Telegram approval is not configured");
  if (Number(asset.size_bytes) > TELEGRAM_VIDEO_LIMIT) throw new Error("MP4 exceeds the 45 MB Telegram review limit");
  const file = await downloadFromStorage(asset.storage_path);
  const meta = asset.metadata.socialMeta as SocialMeta;
  const yt = meta.youtubeShorts;
  const baseCaption = [yt.title, yt.caption, yt.hashtags.join(" ")].filter(Boolean).join("\n\n").slice(0, 780);
  const matchDelta = Number(asset.metadata.metadataMatchDeltaMs);
  const qaStatus = String(asset.metadata.render?.qaReport?.status || "not_reported");
  const caption = baseCaption + "\n\nDopasowanie metadanych: Δ " + matchDelta + " ms | QA: " + qaStatus;
  const form = new FormData();
  form.set("chat_id", chatId);
  form.set("video", file, asset.filename);
  form.set("caption", caption + "\n\nAkceptacja nie publikuje filmu, jeśli przełączniki publikacji są wyłączone.");
  form.set("supports_streaming", "true");
  form.set("reply_markup", JSON.stringify({ inline_keyboard: [[
    { text: "Akceptuję", callback_data: "rf24:approve:" + asset.id },
    { text: "Odrzucam", callback_data: "rf24:reject:" + asset.id }
  ]] }));
  const response = await fetch("https://api.telegram.org/bot" + token + "/sendVideo", { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
  const result = await response.json() as any;
  if (!response.ok || !result.ok || !result.result?.message_id) throw new Error("Telegram sendVideo failed (" + response.status + ")");
  return { chatId: String(result.result.chat?.id || chatId), messageId: Number(result.result.message_id) };
}

async function telegram(method: string, payload: Row): Promise<any> {
  const token = env("TELEGRAM_BOT_TOKEN");
  if (!token) throw new Error("Telegram is not configured");
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(20_000)
  });
  const result = await response.json() as any;
  if (!response.ok || !result.ok) throw new Error("Telegram " + method + " failed (" + response.status + ")");
  return result.result;
}

export function buildPostizSettings(provider: string, meta: SocialMeta): Row {
  const normalized = provider.toLowerCase().replace(/[-_ ]/g, "");
  if (normalized === "youtube" || normalized === "youtubeshorts") {
    return { __type: "youtube", title: meta.youtubeShorts.title.trim(), type: "public", selfDeclaredMadeForKids: "no", tags: [], made_with_ai: true };
  }
  if (normalized === "tiktok") {
    return { __type: "tiktok", title: "", privacy_level: "PUBLIC_TO_EVERYONE", duet: false, stitch: false, comment: true, autoAddMusic: "no", brand_content_toggle: false, brand_organic_toggle: false, video_made_with_ai: true, content_posting_method: "DIRECT_POST" };
  }
  if (normalized === "instagram" || normalized === "instagramreels") {
    return { __type: "instagram", post_type: "post", is_trial_reel: false, collaborators: [], made_with_ai: true };
  }
  throw new Error("Unsupported Postiz provider " + provider);
}

function isNativeYouTubePublishingEnabled(): boolean {
  return env("NATIVE_YOUTUBE_AUTO_PUBLISH") === "true" && env("SHORTS_PUBLICATION_ARMED") === "true";
}

async function publishApprovedAssetToNativeYouTube(asset: Row): Promise<Row> {
  if (!isNativeYouTubePublishingEnabled()) throw new Error("Native YouTube publishing is disabled by configuration");
  if (asset.status !== "approved" || !approvalMatchesAsset(asset)) {
    throw new Error("Asset approval is missing or no longer matches the current MP4 and metadata");
  }
  const integrationId = env("YOUTUBE_INTEGRATION_ID");
  if (!integrationId) throw new Error("YouTube integration ID is not configured");
  const file = await downloadFromStorage(asset.storage_path);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.sha256 || !isMp4(bytes)) throw new Error("Stored MP4 checksum or container validation failed");
  const meta = asset.metadata.socialMeta as SocialMeta;
  const result = await publishApprovedYouTube({
    assetId: asset.id,
    integrationId,
    metadata: meta.youtubeShorts,
    video: new Blob([bytes], { type: "video/mp4" }),
    approvalStillMatches: approvalMatchesAsset(asset)
  }, {
    async findByIdempotencyKey(key) {
      const rows = await publisherDb("shorts_publications?select=id,status,idempotency_key,upload_session_ciphertext,provider_publish_id&idempotency_key=eq." + encodeURIComponent(key) + "&limit=1");
      return rows?.[0] || null;
    },
    async createWriteAhead(input) {
      const rows = await publisherDb("shorts_publications", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          asset_id: input.assetId, provider: "youtube", integration_id: input.integrationId,
          idempotency_key: input.idempotencyKey, status: "publishing", attempt_count: 1
        })
      });
      if (!rows?.[0]) throw new Error("YouTube write-ahead publication row was not returned");
      return rows[0];
    },
    async saveEncryptedSession(id, ciphertext) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ upload_session_ciphertext: ciphertext, updated_at: new Date().toISOString() })
      });
    },
    async markPublished(id, videoId) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "published", provider_publish_id: videoId, published_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      });
    },
    async markNeedsReconciliation(id, reason) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "needs_reconciliation", last_error: reason.slice(0, 240), updated_at: new Date().toISOString() })
      });
    }
  });
  const nextStatus = result.status === "published" || result.status === "already_published" ? "published" : "needs_reconciliation";
  await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), {
    method: "PATCH", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ status: nextStatus, updated_at: new Date().toISOString() })
  });
  await addEvent(asset.id, "native_youtube_" + result.status, "approved", nextStatus, {
    publication_id: result.publicationId,
    provider_video_id: "videoId" in result ? result.videoId : null
  });
  return result;
}


function isNativeTikTokPublishingEnabled(): boolean {
  return env("NATIVE_TIKTOK_AUTO_PUBLISH") === "true" && env("SHORTS_PUBLICATION_ARMED") === "true";
}

async function publishApprovedAssetToNativeTikTok(asset: Row): Promise<Row> {
  if (!isNativeTikTokPublishingEnabled()) throw new Error("Native TikTok publishing is disabled by configuration");
  if (asset.status !== "approved" || !approvalMatchesAsset(asset) || !hasPlatformConsent(asset, "tiktok")) {
    throw new Error("TikTok requires an unchanged approved asset and separate platform consent");
  }
  const integrationId = env("TIKTOK_INTEGRATION_ID");
  const creatorUsername = env("TIKTOK_CREATOR_USERNAME");
  if (!integrationId || !creatorUsername) throw new Error("TikTok integration or creator identity is not configured");
  if (asset.platform_consents?.tiktok?.account_label !== creatorUsername) {
    throw new Error("TikTok consent does not match the currently configured creator account");
  }
  const file = await downloadFromStorage(asset.storage_path);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.sha256 || !isMp4(bytes)) throw new Error("Stored MP4 checksum or container validation failed");
  const meta = asset.metadata.socialMeta as SocialMeta;
  const result = await publishApprovedTikTok({
    assetId: asset.id,
    integrationId,
    metadata: meta.tiktok,
    video: new Blob([bytes], { type: "video/mp4" }),
    approvalStillMatches: approvalMatchesAsset(asset),
    platformConsentMatches: hasPlatformConsent(asset, "tiktok"),
    creatorUsername
  }, {
    async findByIdempotencyKey(key) {
      const rows = await publisherDb("shorts_publications?select=id,status,idempotency_key,provider_upload_id,provider_publish_id&idempotency_key=eq." + encodeURIComponent(key) + "&limit=1");
      return rows?.[0] || null;
    },
    async createWriteAhead(input) {
      const rows = await publisherDb("shorts_publications", {
        method: "POST", headers: { Prefer: "return=representation" },
        body: JSON.stringify({ asset_id: input.assetId, provider: "tiktok", integration_id: input.integrationId, idempotency_key: input.idempotencyKey, status: "publishing", attempt_count: 1 })
      });
      if (!rows?.[0]) throw new Error("TikTok write-ahead publication row was not returned");
      return rows[0];
    },
    async saveEncryptedSession(id, publishId, ciphertext) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ provider_upload_id: publishId, upload_session_ciphertext: ciphertext, updated_at: new Date().toISOString() })
      });
    },
    async markPublished(id, publishId, postId) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "published", provider_upload_id: publishId, provider_publish_id: postId, published_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      });
    },
    async markFailed(id, publishId, reason) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "failed", provider_upload_id: publishId, last_error: reason.slice(0, 240), updated_at: new Date().toISOString() })
      });
    },
    async markNeedsReconciliation(id, publishId, reason) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "needs_reconciliation", ...(publishId ? { provider_upload_id: publishId } : {}), last_error: reason.slice(0, 240), updated_at: new Date().toISOString() })
      });
    }
  });
  const nextStatus = result.status === "published" || result.status === "already_published" ? "published" : result.status === "failed" ? "failed" : "needs_reconciliation";
  await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), {
    method: "PATCH", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ status: nextStatus, updated_at: new Date().toISOString() })
  });
  await addEvent(asset.id, "native_tiktok_" + result.status, "approved", nextStatus, {
    publication_id: result.publicationId,
    provider_publish_id: "postId" in result ? result.postId : null,
    provider_upload_id: "publishId" in result ? result.publishId : null
  });
  return result;
}

function isNativeInstagramPublishingEnabled(): boolean {
  return env("NATIVE_INSTAGRAM_AUTO_PUBLISH") === "true" && env("SHORTS_PUBLICATION_ARMED") === "true";
}

async function createInstagramSignedMediaUrl(asset: Row): Promise<string> {
  const { url, key } = publisherDbConfig();
  if (!asset.storage_path || !asset.sha256) throw new Error("Approved Instagram asset has no private storage object");
  const safePath = String(asset.storage_path).split("/").map(encodeURIComponent).join("/");
  const response = await fetch(url + "/storage/v1/object/sign/" + BUCKET + "/" + safePath, {
    method: "POST",
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ expiresIn: 3600 }),
    signal: AbortSignal.timeout(20_000)
  });
  const body = await response.text();
  if (!response.ok) throw new Error("Instagram signed media URL creation failed (" + response.status + ")");
  const parsed = body ? JSON.parse(body) : {};
  if (typeof parsed.signedURL !== "string" || !parsed.signedURL) throw new Error("Supabase did not return a signed media URL");
  const signedUrl = parsed.signedURL.startsWith("https://")
    ? parsed.signedURL
    : url + "/storage/v1" + (parsed.signedURL.startsWith("/") ? parsed.signedURL : "/" + parsed.signedURL);
  const signed = new URL(signedUrl);
  const supabaseHost = new URL(url).hostname.toLowerCase();
  const allowlist = env("INSTAGRAM_MEDIA_HOSTS").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (signed.protocol !== "https:" || signed.hostname.toLowerCase() !== supabaseHost || !allowlist.includes(supabaseHost) || signed.username || signed.password || signed.port || signed.hash) {
    throw new Error("Instagram signed media URL does not satisfy the HTTPS host allowlist");
  }
  return signed.href;
}

async function publishApprovedAssetToNativeInstagram(asset: Row, reconcileOnly = false): Promise<Row> {
  if (!isNativeInstagramPublishingEnabled()) throw new Error("Native Instagram publishing is disabled by configuration");
  if ((!reconcileOnly && asset.status !== "approved") || (reconcileOnly && asset.status !== "approved" && asset.status !== "needs_reconciliation") || !approvalMatchesAsset(asset) || !hasPlatformConsent(asset, "instagram")) {
    throw new Error("Instagram requires an unchanged approved asset and separate platform consent");
  }
  const accountLabel = env("INSTAGRAM_ACCOUNT_LABEL");
  const integrationId = env("INSTAGRAM_INTEGRATION_ID") || env("INSTAGRAM_USER_ID");
  if (!accountLabel || !integrationId || asset.platform_consents?.instagram?.account_label !== accountLabel) {
    throw new Error("Instagram consent does not match the configured account");
  }
  const file = await downloadFromStorage(asset.storage_path);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.sha256 || !isMp4(bytes)) throw new Error("Stored MP4 checksum or container validation failed");
  const videoUrl = await createInstagramSignedMediaUrl(asset);
  const meta = asset.metadata.socialMeta as SocialMeta;
  const result = await publishApprovedInstagramReel({
    assetId: asset.id,
    integrationId,
    videoUrl,
    caption: socialCaption(meta, "instagram"),
    approvalStillMatches: approvalMatchesAsset(asset),
    platformConsentMatches: hasPlatformConsent(asset, "instagram"),
    reconcileOnly
  }, {
    async findByIdempotencyKey(key) {
      const rows = await publisherDb("shorts_publications?select=id,status,idempotency_key,provider_container_id,provider_publish_id,provider_publish_started_at&idempotency_key=eq." + encodeURIComponent(key) + "&limit=1");
      return rows?.[0] || null;
    },
    async createWriteAhead(input) {
      const rows = await publisherDb("shorts_publications", {
        method: "POST", headers: { Prefer: "return=representation" },
        body: JSON.stringify({ asset_id: input.assetId, provider: "instagram", integration_id: input.integrationId, idempotency_key: input.idempotencyKey, status: "publishing", attempt_count: 1 })
      });
      if (!rows?.[0]) throw new Error("Instagram write-ahead publication row was not returned");
      return rows[0];
    },
    async saveContainer(id, containerId) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ provider_container_id: containerId, updated_at: new Date().toISOString() })
      });
    },
    async markPublishStarted(id, containerId) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "publishing", provider_container_id: containerId, provider_publish_started_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      });
    },
    async markPublished(id, containerId, mediaId) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "published", provider_container_id: containerId, provider_publish_id: mediaId, published_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      });
    },
    async markFailed(id, containerId, reason) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "failed", provider_container_id: containerId, last_error: reason.slice(0, 240), updated_at: new Date().toISOString() })
      });
    },
    async markNeedsReconciliation(id, containerId, reason) {
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "needs_reconciliation", ...(containerId ? { provider_container_id: containerId } : {}), last_error: reason.slice(0, 240), updated_at: new Date().toISOString() })
      });
    }
  });
  const nextStatus = result.status === "published" || result.status === "already_published" ? "published" : "needs_reconciliation";
  await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), {
    method: "PATCH", headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ status: nextStatus, updated_at: new Date().toISOString() })
  });
  await addEvent(asset.id, "native_instagram_" + result.status, "approved", nextStatus, {
    publication_id: result.publicationId,
    provider_container_id: result.containerId,
    provider_media_id: "mediaId" in result ? result.mediaId : null
  });
  return result;
}

async function publishApprovedAsset(asset: Row, allowOneRetry = false): Promise<void> {
  if (!isPostizPublishingEnabled()) return;
  if (asset.status !== "approved" || !approvalMatchesAsset(asset)) {
    throw new Error("Publication requires an unchanged approved MP4 and metadata snapshot");
  }
  const apiKey = env("POSTIZ_API_KEY");
    let base = env("POSTIZ_API_URL") || "https://api.postiz.com/public/v1";
    while (base.endsWith("/")) base = base.slice(0, -1);
  const configured = env("POSTIZ_INTEGRATIONS").split(",").map((part) => {
    const split = part.trim().indexOf(":");
    return split > 0 ? { provider: part.trim().slice(0, split).toLowerCase(), id: part.trim().slice(split + 1) } : null;
  }).filter((item): item is { provider: string; id: string } => Boolean(item?.provider && item.id));
  if (!apiKey || !configured.length) throw new Error("Postiz credentials or integrations are not configured");
  const meta = asset.metadata.socialMeta as SocialMeta;
  const existing = await publisherDb("shorts_publications?select=id,status,postiz_post_id,attempt_count,integration_id&asset_id=eq." + encodeURIComponent(asset.id));
  if (existing?.length) {
    if (!allowOneRetry || !canRetryPublication(existing)) throw new Error("Publication already started; retry is not safe or the attempt limit was reached");
    const oldIds = existing.map((row: Row) => String(row.integration_id)).sort().join("|");
    const newIds = configured.map((item) => item.id).sort().join("|");
    if (oldIds !== newIds) throw new Error("Postiz integrations changed since the failed attempt; manual reconciliation is required");
  }

  const integrationsResponse = await fetch(base + "/integrations", { headers: { Authorization: apiKey }, signal: AbortSignal.timeout(20_000) });
  if (!integrationsResponse.ok) throw new Error("Postiz integrations check failed (" + integrationsResponse.status + ")");
  const integrationsBody = await integrationsResponse.json() as any;
  const integrations = Array.isArray(integrationsBody) ? integrationsBody : integrationsBody.integrations || [];
  const available = new Set(integrations.map((item: any) => item.id).filter(Boolean));
  if (configured.some((item) => !available.has(item.id))) throw new Error("One or more configured Postiz integrations are unavailable");

  if (existing?.length) {
    await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id) + "&status=eq.failed", {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "publishing", attempt_count: 2, last_error: null, updated_at: new Date().toISOString() })
    });
  }
  if (!existing?.length) {
    await publisherDb("shorts_publications", {
      method: "POST", headers: { Prefer: "return=minimal" },
      body: JSON.stringify(configured.map((item) => ({ asset_id: asset.id, provider: item.provider, integration_id: item.id, status: "publishing", attempt_count: 1 })))
    });
  }
  await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), {
    method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "publishing", updated_at: new Date().toISOString() })
  });
  let file: Blob;
  try { file = await downloadFromStorage(asset.storage_path); }
  catch (error) {
    await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", last_error: "Private storage download failed", updated_at: new Date().toISOString() }) });
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", updated_at: new Date().toISOString() }) });
    await addEvent(asset.id, "publisher_storage_download_failed", "publishing", "failed");
    throw error;
  }
  const form = new FormData();
  form.set("file", file, asset.filename);
  let uploadResponse: Response;
  try {
    uploadResponse = await fetch(base + "/upload", { method: "POST", headers: { Authorization: apiKey }, body: form, signal: AbortSignal.timeout(120_000) });
  } catch (error) {
    await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", last_error: safeError(error), updated_at: new Date().toISOString() }) });
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", updated_at: new Date().toISOString() }) });
    await addEvent(asset.id, "postiz_upload_transport_failed", "publishing", "failed", { error: safeError(error) });
    throw error;
  }
  if (!uploadResponse.ok) {
    await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", last_error: "Postiz media upload failed (" + uploadResponse.status + ")", updated_at: new Date().toISOString() }) });
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", updated_at: new Date().toISOString() }) });
    await addEvent(asset.id, "postiz_upload_failed", "publishing", "failed");
    throw new Error("Postiz media upload failed (" + uploadResponse.status + ")");
  }
  let media: any;
  try { media = await uploadResponse.json(); }
  catch (error) {
    await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", last_error: safeError(error), updated_at: new Date().toISOString() }) });
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", updated_at: new Date().toISOString() }) });
    await addEvent(asset.id, "postiz_upload_response_failed", "publishing", "failed", { error: safeError(error) });
    throw error;
  }
  if (!media.id || !media.path || !String(media.path).startsWith("https://uploads.postiz.com/")) {
    await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "needs_reconciliation", last_error: "Postiz returned an invalid media reference", updated_at: new Date().toISOString() }) });
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "needs_reconciliation", updated_at: new Date().toISOString() }) });
    await addEvent(asset.id, "postiz_media_reference_invalid", "publishing", "needs_reconciliation");
    throw new Error("Postiz returned an invalid media reference");
  }

  const posts = configured.map((item) => ({
    integration: { id: item.id },
    value: [{ content: socialCaption(meta, item.provider), image: [{ id: media.id, path: media.path }] }],
    settings: buildPostizSettings(item.provider, meta)
  }));
  try {
    const response = await fetch(base + "/posts", {
      method: "POST", headers: { Authorization: apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ type: "now", date: new Date().toISOString(), shortLink: false, tags: [], posts }),
      signal: AbortSignal.timeout(60_000)
    });
    if (!response.ok) throw new Error("Postiz post creation outcome requires reconciliation (" + response.status + ")");
    const created = await response.json() as any;
    if (!Array.isArray(created) || created.length !== configured.length) throw new Error("Postiz response did not confirm every requested channel");
    const postIds: string[] = [];
    for (const item of configured) {
      const match = findPostizPostResult(created, item.id);
      const postId = match?.postId || match?.id;
      if (!postId) throw new Error("Postiz did not return a post ID for integration " + item.id);
      postIds.push(postId);
      await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id) + "&integration_id=eq." + encodeURIComponent(item.id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "published", postiz_post_id: postId, media_id: media.id, media_path: media.path, published_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      });
    }
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "published", updated_at: new Date().toISOString() }) });
    await addEvent(asset.id, "postiz_published", "approved", "published", { postiz_post_ids: postIds, media_id: media.id });
  } catch (error) {
    await publisherDb("shorts_publications?asset_id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "needs_reconciliation", last_error: safeError(error), updated_at: new Date().toISOString() }) });
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "needs_reconciliation", updated_at: new Date().toISOString() }) });
    await addEvent(asset.id, "postiz_outcome_unknown", "publishing", "needs_reconciliation");
    throw error;
  }
}

async function archiveImportedAsset(asset: Row, videoBytes: Uint8Array): Promise<"archived" | "disabled" | "already_archived" | "failed"> {
  if (env("GOOGLE_DRIVE_ARCHIVE_ENABLED") !== "true") return "disabled";
  const existing = await publisherDb("shorts_archives?select=id,status,attempt_count,checksum_sha256&asset_id=eq." + encodeURIComponent(asset.id) + "&destination=eq.google_drive&limit=1");
  const row = existing?.[0];
  if (row?.status === "archived") {
    if (row.checksum_sha256 !== asset.sha256) throw new Error("Drive archive ledger checksum conflicts with imported asset");
    return "already_archived";
  }
  const attempts = Number(row?.attempt_count || 0);
  if (attempts >= 3) throw new Error("Google Drive archive retry limit reached; manual reconciliation required");
  const nextAttempt = attempts + 1;
  const folderId = env("GOOGLE_DRIVE_FOLDER_ID") || null;
  const payload = {
    asset_id: asset.id, destination: "google_drive", status: "uploading",
    drive_folder_id: folderId, attempt_count: nextAttempt, last_error: null,
    checksum_sha256: asset.sha256, updated_at: new Date().toISOString()
  };
  if (row?.id) {
    await publisherDb("shorts_archives?id=eq." + encodeURIComponent(row.id), {
      method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(payload)
    });
  } else {
    await publisherDb("shorts_archives?on_conflict=asset_id%2Cdestination", {
      method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" }, body: JSON.stringify(payload)
    });
  }
  try {
    const archived = await archiveShortToGoogleDrive({
      jobId: String(asset.source_job_id),
      filename: String(asset.filename),
      video: new Blob([videoBytes], { type: "video/mp4" }),
      metadata: asset.metadata || {}
    });
    await publisherDb("shorts_archives?asset_id=eq." + encodeURIComponent(asset.id) + "&destination=eq.google_drive", {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({
        status: "archived", drive_folder_id: folderId, drive_file_id: archived.fileId,
        drive_metadata_file_id: archived.metadataFileId, checksum_sha256: archived.checksumSha256,
        archived_at: new Date().toISOString(), last_error: null, updated_at: new Date().toISOString()
      })
    });
    await addEvent(asset.id, "drive_archive_completed", "uploading", "archived", {
      drive_file_id: archived.fileId, drive_metadata_file_id: archived.metadataFileId,
      checksum_sha256: archived.checksumSha256, already_archived: archived.alreadyArchived
    });
    return "archived";
  } catch (error) {
    const message = safeError(error);
    await publisherDb("shorts_archives?asset_id=eq." + encodeURIComponent(asset.id) + "&destination=eq.google_drive", {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ status: "failed", last_error: message, updated_at: new Date().toISOString() })
    });
    await addEvent(asset.id, "drive_archive_failed", "uploading", "failed", { error: message, attempt_count: nextAttempt });
    return "failed";
  }
}


async function importCompletedJob(job: Row, runs: Row[]): Promise<Row> {
  const jobId = String(job.id || "");
  let asset = await findAssetBySourceJob(jobId);
  if (asset && asset.status !== "metadata_missing") return { jobId, result: "already_imported", status: asset.status };
  const requestedWindowMs = Number(env("GENERATOR_METADATA_MATCH_WINDOW_MS"));
  const windowMs = Number.isFinite(requestedWindowMs) && requestedWindowMs > 0 ? Math.min(requestedWindowMs, DEFAULT_MATCH_WINDOW_MS) : DEFAULT_MATCH_WINDOW_MS;
  const match = findUniquePipelineRun(jobId, runs, windowMs);
  if (!match.run) {
    if (!asset) {
      const created = await publisherDb("shorts_assets", {
        method: "POST", headers: { Prefer: "return=representation" },
        body: JSON.stringify([{ source_job_id: jobId, status: "metadata_missing", filename: job.output_filename || null, source_output_url: job.output_url || null, metadata: { match_candidates: match.candidates, match_delta_ms: match.deltaMs, reason: "No unique pipeline run with existing socialMeta within the configured timestamp window" } }])
      });
      asset = created?.[0] || null;
    }
    return { jobId, result: match.candidates > 1 ? "ambiguous_metadata" : "metadata_missing", candidates: match.candidates };
  }

  const run = match.run;
  const socialMeta = run.plan.socialMeta as SocialMeta;
  const previousStatus = asset?.status || null;
  const generatorBase = (env("GENERATOR_BASE_URL") || DEFAULT_GENERATOR_URL).replace(/\/+$/, "");
  const expectedPath = "/api/assembly/files/" + jobId + "/" + String(job.output_filename || "");
  if (!job.output_filename || job.output_url !== expectedPath) throw new Error("Generator output path does not match the expected job and filename");
  const statusResponse = await fetch(generatorBase + "/api/assembly/job/" + encodeURIComponent(jobId), { signal: AbortSignal.timeout(20_000) });
  if (!statusResponse.ok) throw new Error("Generator assembly status request failed (" + statusResponse.status + ")");
  const assembly = await statusResponse.json() as any;
  if (assembly.renderStatus?.status !== "completed" || assembly.assembledVideo?.filename !== job.output_filename) throw new Error("Generator job is not confirmed completed or filename does not match");
  if (Number(assembly.assembledVideo?.width) !== 1080 || Number(assembly.assembledVideo?.height) !== 1920) throw new Error("Generator output is not 1080x1920 vertical video");
  if (assembly.assembledVideo?.qaReport?.status === "blocked") throw new Error("Generator QA report is blocked");
  const fileResponse = await fetch(generatorBase + expectedPath, { signal: AbortSignal.timeout(120_000) });
  if (!fileResponse.ok || !(fileResponse.headers.get("content-type") || "").toLowerCase().includes("video/mp4")) throw new Error("Generator MP4 download failed or returned an unexpected content type");
  const bytes = new Uint8Array(await fileResponse.arrayBuffer());
  if (bytes.length < 1024 || bytes.length > MAX_VIDEO_BYTES || !isMp4(bytes)) throw new Error("Downloaded MP4 failed container or size validation");
  if (Number(assembly.assembledVideo.fileSizeBytes) !== bytes.length) throw new Error("Downloaded MP4 size does not match generator render metadata");
  if (job.file_size_bytes && Number(job.file_size_bytes) !== bytes.length) throw new Error("Downloaded MP4 size does not match generator job record");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const duplicate = await publisherDb("shorts_assets?select=id,source_job_id,status&sha256=eq." + hash + "&limit=1");
  if (duplicate?.length && duplicate[0].source_job_id !== jobId) return { jobId, result: "duplicate_content", duplicateAssetId: duplicate[0].id };

  const storagePath = jobId + "/" + hash + ".mp4";
  await uploadToStorage(storagePath, bytes);
  const metadata = {
    scriptTitle: String(run.title || run.plan.scriptTitle || ""),
    socialMeta,
    sourcePipelineRunId: run.id,
    sourceJobId: jobId,
    metadataMatchDeltaMs: match.deltaMs,
    render: assembly.assembledVideo
  };
  if (asset?.id) {
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), {
      method: "PATCH", headers: { Prefer: "return=representation" },
      body: JSON.stringify({ source_pipeline_run_id: run.id, sha256: hash, mime_type: "video/mp4", size_bytes: bytes.length, storage_bucket: BUCKET, storage_path: storagePath, metadata, status: "received", updated_at: new Date().toISOString() })
    });
    asset = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(asset.id) + "&limit=1").then((rows) => rows?.[0]);
  } else {
    const created = await publisherDb("shorts_assets", {
      method: "POST", headers: { Prefer: "return=representation" },
      body: JSON.stringify([{ source_job_id: jobId, source_pipeline_run_id: run.id, source_output_url: job.output_url, filename: job.output_filename, sha256: hash, mime_type: "video/mp4", size_bytes: bytes.length, storage_bucket: BUCKET, storage_path: storagePath, metadata, status: "received" }])
    });
    asset = created?.[0];
  }
  if (!asset) throw new Error("Imported asset record could not be read back");
  await addEvent(asset.id, "asset_imported", previousStatus, "received", { source_job_id: jobId, source_pipeline_run_id: run.id, sha256: hash, size_bytes: bytes.length, metadata_match_delta_ms: match.deltaMs });
  let driveArchiveStatus: string = "disabled";
  try { driveArchiveStatus = await archiveImportedAsset(asset, bytes); }
  catch (error) {
    driveArchiveStatus = "failed";
    await addEvent(asset.id, "drive_archive_blocked", "received", "received", { error: safeError(error) });
  }
  if (bytes.length <= TELEGRAM_VIDEO_LIMIT && env("TELEGRAM_BOT_TOKEN") && env("TELEGRAM_CHAT_ID")) {
    try {
      const sent = await sendTelegramApproval(asset);
      await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), {
        method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ status: "pending_approval", telegram_chat_id: sent.chatId, telegram_message_id: sent.messageId, updated_at: new Date().toISOString() })
      });
      await addEvent(asset.id, "approval_requested", "received", "pending_approval", { telegram_message_id: sent.messageId });
      return { jobId, result: "pending_approval", assetId: asset.id, runId: run.id, driveArchiveStatus };
    } catch (error) {
      await addEvent(asset.id, "telegram_delivery_failed", "received", "received", { error: safeError(error) });
    }
  }
  return { jobId, result: "received", assetId: asset.id, runId: run.id, driveArchiveStatus };
}

async function generatorDbAll(path: string, pageSize = 1000): Promise<Row[]> {
  const { url, key } = generatorDbConfig();
  const all: Row[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const response = await fetch(url + "/rest/v1/" + path, {
      headers: {
        apikey: key,
        Authorization: "Bearer " + key,
        "Range-Unit": "items",
        Range: offset + "-" + (offset + pageSize - 1)
      },
      signal: AbortSignal.timeout(25_000)
    });
    const body = await response.text();
    if (!response.ok) throw new Error("Generator database page read failed (" + response.status + ")");
    const page = body ? JSON.parse(body) : [];
    if (!Array.isArray(page)) throw new Error("Generator database returned a non-array page");
    all.push(...page);
    if (page.length < pageSize) break;
  }
  return all;
}

async function syncCompletedJobs(): Promise<Response> {
  try {
    const jobs = await generatorDbAll("short_jobs?select=id,status,output_url,output_filename,duration_seconds,file_size_bytes,short_metadata,created_at,updated_at&status=eq.completed&order=updated_at.desc,id.asc");
    const runs = await generatorDbAll("short_pipeline_runs?select=id,title,plan,created_at&order=created_at.desc,id.asc");
    const results = [];
    for (const job of jobs) {
      if (!job.output_filename || !job.output_url) continue;
      try { results.push(await importCompletedJob(job, runs)); }
      catch (error) { results.push({ jobId: job.id, result: "error", error: safeError(error) }); }
    }
    return json({ ok: true, checked: jobs.length, pages_fully_scanned: true, results });
  } catch (error) {
    return json({ error: safeError(error) }, 502);
  }
}

async function telegramWebhook(request: Request): Promise<Response> {
  const secret = env("TELEGRAM_WEBHOOK_SECRET");
  if (!secret || !equalSecret(request.headers.get("x-telegram-bot-api-secret-token") || "", secret)) return json({ error: "Unauthorized" }, 401);
  const update = await request.json() as any;
  const callback = update?.callback_query;
  if (!callback?.id || !callback?.data) return json({ ok: true });
  const decisionMatch = /^rf24:(approve|reject):([0-9a-f-]{36})$/.exec(callback.data);
  const consentMatch = /^rf24:consent:(youtube|tiktok|instagram):([0-9a-f-]{36})$/.exec(callback.data);
  if (!decisionMatch && !consentMatch) return json({ ok: true });
  const action = decisionMatch?.[1] || "consent";
  const provider = consentMatch?.[1] || null;
  const assetId = decisionMatch?.[2] || consentMatch?.[2] || "";
  const chatId = String(callback.message?.chat?.id || "");
  const senderId = String(callback.from?.id || "");
  if (!env("TELEGRAM_CHAT_ID") || chatId !== env("TELEGRAM_CHAT_ID") || !env("TELEGRAM_APPROVER_USER_ID") || senderId !== env("TELEGRAM_APPROVER_USER_ID")) {
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Brak uprawnień do akceptacji.", show_alert: true });
    return json({ ok: true });
  }
  const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(assetId) + "&limit=1");
  const asset = rows?.[0];
  if (consentMatch) {
    if (!asset || asset.status !== "approved" || !approvalMatchesAsset(asset)) {
      await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Najpierw zaakceptuj niezmieniony materiał.", show_alert: true });
      return json({ ok: true });
    }
    const accountLabel = provider === "youtube"
      ? (env("YOUTUBE_CHANNEL_LABEL") || "YouTube")
      : provider === "tiktok"
        ? env("TIKTOK_CREATOR_USERNAME")
        : env("INSTAGRAM_ACCOUNT_LABEL");
    if (!accountLabel) {
      await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Najpierw skonfiguruj nazwę konta dla tej platformy.", show_alert: true });
      return json({ ok: true });
    }
    const now = new Date().toISOString();
    const consents = { ...(asset.platform_consents || {}), [provider as string]: {
      consented_at: now, user_id: senderId, account_label: accountLabel, privacy_level: "private"
    } };
    await publisherDb("shorts_assets?id=eq." + encodeURIComponent(assetId), {
      method: "PATCH", headers: { Prefer: "return=minimal" },
      body: JSON.stringify({ platform_consents: consents, updated_at: now })
    });
    await addEvent(assetId, "platform_consent_" + provider, "approved", "approved", { platform: provider, privacy_level: "private", telegram_user_id: senderId }, String(callback.id));
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Zgoda dla " + provider + " zapisana. Publikacja nadal wymaga osobnego uruchomienia." });
    return json({ ok: true });
  }
  if (!asset || asset.status !== "pending_approval") {
    await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: "Materiał został już obsłużony lub nie istnieje." });
    return json({ ok: true });
  }
  const next = action === "approve" ? "approved" : "rejected";
  const updated = await publisherDb("shorts_assets?id=eq." + encodeURIComponent(assetId) + "&status=eq.pending_approval", {
    method: "PATCH", headers: { Prefer: "return=representation" },
    body: JSON.stringify({ status: next, platform_consents: {}, ...(next === "approved" ? { approved_by: senderId, approved_at: new Date().toISOString(), approved_sha256: asset.sha256, approved_metadata_sha256: metadataSha256(asset.metadata) } : { rejected_by: senderId, rejected_at: new Date().toISOString(), approved_sha256: null, approved_metadata_sha256: null }), updated_at: new Date().toISOString() })
  });
  if (!updated?.length) return json({ ok: true });
  await addEvent(assetId, "telegram_" + next, "pending_approval", next, { telegram_user_id: senderId }, String(callback.id));
  await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: next === "approved" ? "Akceptacja zapisana." : "Materiał odrzucony." });
  await telegram("editMessageCaption", {
    chat_id: chatId, message_id: Number(callback.message?.message_id),
    caption: (next === "approved" ? "ZATWIERDZONO\n" : "ODRZUCONO\n") + String(asset.metadata.scriptTitle || asset.filename || "").slice(0, 180) + "\n\n" + (next === "approved" ? "Akceptacja zapisana. Wybierz platformy, na które wyrażasz osobną zgodę. Publikacja nie uruchomi się automatycznie." : "Materiał nie zostanie opublikowany."),
    reply_markup: next === "approved" ? { inline_keyboard: [
      [{ text: "Zgoda YouTube (prywatnie)", callback_data: "rf24:consent:youtube:" + assetId }],
      [{ text: "Zgoda TikTok (prywatnie)", callback_data: "rf24:consent:tiktok:" + assetId }],
      [{ text: "Zgoda Instagram: " + (env("INSTAGRAM_ACCOUNT_LABEL") || "konto nieustawione"), callback_data: "rf24:consent:instagram:" + assetId }]
    ] } : { inline_keyboard: [] }
  });
  // Approval and platform-specific consent are separate decisions. Neither triggers publishing.
  return json({ ok: true });
}

export async function handleShortsRequest(request: Request, url: URL): Promise<Response | null> {
  if (request.method === "GET" && url.pathname === "/v1/shorts/status") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    return json({
      publisher_supabase_configured: Boolean(env("SUPABASE_URL") && env("SUPABASE_SERVICE_ROLE_KEY")),
      generator_supabase_configured: Boolean(env("GENERATOR_SUPABASE_SERVICE_ROLE_KEY")),
      telegram_configured: Boolean(env("TELEGRAM_BOT_TOKEN") && env("TELEGRAM_CHAT_ID") && env("TELEGRAM_APPROVER_USER_ID") && env("TELEGRAM_WEBHOOK_SECRET")),
      postiz_configured: Boolean(env("POSTIZ_API_KEY") && env("POSTIZ_INTEGRATIONS")),
      postiz_auto_publish_configured: env("POSTIZ_AUTO_PUBLISH") === "true",
      publication_armed: env("SHORTS_PUBLICATION_ARMED") === "true",
      postiz_publish_enabled: isPostizPublishingEnabled(),
      youtube_native_enabled: isNativeYouTubePublishingEnabled(),
      tiktok_native_enabled: isNativeTikTokPublishingEnabled(),
      tiktok_creator_configured: Boolean(env("TIKTOK_CREATOR_USERNAME") && env("TIKTOK_ACCESS_TOKEN")),
      instagram_native_enabled: env("NATIVE_INSTAGRAM_AUTO_PUBLISH") === "true" && env("SHORTS_PUBLICATION_ARMED") === "true",
      instagram_account_configured: Boolean(env("INSTAGRAM_ACCOUNT_LABEL") && env("INSTAGRAM_ACCESS_TOKEN") && env("INSTAGRAM_USER_ID")),
      scheduler_enabled: false,
      storage_bucket: BUCKET
    });
  }
  if (request.method === "POST" && url.pathname === "/v1/shorts/sync") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    return syncCompletedJobs();
  }
  if (request.method === "GET" && url.pathname === "/v1/telegram/status") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!env("TELEGRAM_BOT_TOKEN")) return json({ configured: false, reachable: false });
    const me = await telegram("getMe", {});
    const webhook = await telegram("getWebhookInfo", {});
    return json({ configured: true, reachable: true, bot_username: me?.username || null, webhook_url: webhook?.url || "", pending_update_count: webhook?.pending_update_count || 0, webhook_secret_configured: Boolean(env("TELEGRAM_WEBHOOK_SECRET")) });
  }
  if (request.method === "POST" && url.pathname === "/v1/telegram/register") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    let appUrl = env("APP_URL");
    while (appUrl.endsWith("/")) appUrl = appUrl.slice(0, -1);
    const secret = env("TELEGRAM_WEBHOOK_SECRET");
    if (!appUrl.startsWith("https://") || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) return json({ error: "APP_URL or TELEGRAM_WEBHOOK_SECRET is invalid" }, 400);
    const result = await telegram("setWebhook", { url: appUrl + "/v1/telegram/webhook", secret_token: secret, allowed_updates: ["callback_query"] });
    return json({ ok: true, result: { url: result?.url || appUrl + "/v1/telegram/webhook" } });
  }
  if (request.method === "GET" && url.pathname === "/v1/postiz/status") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    const apiKey = env("POSTIZ_API_KEY");
    if (!apiKey) return json({ configured: false, reachable: false, integrations: 0 });
    let base = env("POSTIZ_API_URL") || "https://api.postiz.com/public/v1";
    while (base.endsWith("/")) base = base.slice(0, -1);
    const [connectedResponse, integrationsResponse] = await Promise.all([
      fetch(base + "/is-connected", { headers: { Authorization: apiKey }, signal: AbortSignal.timeout(20000) }),
      fetch(base + "/integrations", { headers: { Authorization: apiKey }, signal: AbortSignal.timeout(20000) })
    ]);
    if (!connectedResponse.ok || !integrationsResponse.ok) return json({ configured: true, reachable: false, connected: false, integrations: 0 });
    const connected = await connectedResponse.json() as any;
    const body = await integrationsResponse.json() as any;
    const integrations = Array.isArray(body) ? body : body.integrations || [];
    const isConnected = connected === true || connected?.connected === true || connected?.isConnected === true;
    return json({ configured: true, reachable: true, connected: isConnected, integrations: integrations.length, providers: [...new Set(integrations.map((item: any) => String(item.provider || item.identifier || "").toLowerCase()).filter(Boolean))] });
  }
  if (request.method === "POST" && url.pathname === "/v1/telegram/webhook") {
    try { return await telegramWebhook(request); }
    catch (error) { console.error("Telegram webhook failed", safeError(error)); return json({ error: "Webhook processing failed" }, 500); }
  }
  const publishMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/publish$/.exec(url.pathname);
  if (request.method === "POST" && publishMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!isPostizPublishingEnabled()) return json({ error: "Publication is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(publishMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || asset.status !== "approved") return json({ error: "Only approved assets can be published" }, 409);
    try { await publishApprovedAsset(asset); return json({ ok: true }); }
    catch (error) { return json({ error: safeError(error) }, 502); }
  }
  const retryMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/retry-publication$/.exec(url.pathname);
  if (request.method === "POST" && retryMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!isPostizPublishingEnabled()) return json({ error: "Publication is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(retryMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || asset.status !== "failed" || !asset.approved_at) return json({ error: "Only previously approved assets with a failed pre-publication attempt can be retried" }, 409);
    const attempts = await publisherDb("shorts_publications?select=status,attempt_count,postiz_post_id&asset_id=eq." + encodeURIComponent(asset.id));
    if (!canRetryPublication(attempts || [])) return json({ error: "Retry is unsafe or the two-attempt limit has been reached" }, 409);
    try { await publishApprovedAsset(asset, true); return json({ ok: true }); }
    catch (error) { return json({ error: safeError(error) }, 502); }
  }
  const approvalMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/request-approval$/.exec(url.pathname);
  if (request.method === "POST" && approvalMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(approvalMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || asset.status !== "received") return json({ error: "Only received assets can be sent for approval" }, 409);
    try {
      const sent = await sendTelegramApproval(asset);
      await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "pending_approval", telegram_chat_id: sent.chatId, telegram_message_id: sent.messageId, updated_at: new Date().toISOString() }) });
      await addEvent(asset.id, "approval_requested", "received", "pending_approval", { telegram_message_id: sent.messageId });
      return json({ ok: true, status: "pending_approval" });
    } catch (error) { return json({ error: "Telegram approval delivery failed" }, 502); }
  }
  const nativeYoutubeMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/publish-youtube-native$/.exec(url.pathname);
  if (request.method === "POST" && nativeYoutubeMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!isNativeYouTubePublishingEnabled()) return json({ error: "Native YouTube publishing is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(nativeYoutubeMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || asset.status !== "approved" || !approvalMatchesAsset(asset) || !hasPlatformConsent(asset, "youtube")) {
      return json({ error: "Asset approval is missing or no longer matches the current MP4 and metadata" }, 409);
    }
    try {
      const result = await publishApprovedAssetToNativeYouTube(asset);
      return json({ ok: true, ...result });
    } catch (error) {
      return json({ error: safeError(error) }, 502);
    }
  }

  const nativeYoutubeReconcileMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/reconcile-youtube-native$/.exec(url.pathname);
  if (request.method === "POST" && nativeYoutubeReconcileMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    const rows = await publisherDb("shorts_assets?select=id,status,size_bytes,metadata,approved_at,approved_sha256,approved_metadata_sha256,sha256,storage_path&id=eq." + encodeURIComponent(nativeYoutubeReconcileMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || !approvalMatchesAsset(asset) || !asset.sha256 || !asset.storage_path) return json({ error: "Approved asset is unavailable or approval no longer matches" }, 409);
    const integrationId = env("YOUTUBE_INTEGRATION_ID");
    if (!integrationId) return json({ error: "YouTube integration ID is not configured" }, 503);
    const key = publicationIdempotencyKey({ assetId: asset.id, provider: "youtube", integrationId });
    const publicationRows = await publisherDb("shorts_publications?select=id,status,idempotency_key,upload_session_ciphertext,provider_publish_id,reconciliation_attempt_count&idempotency_key=eq." + encodeURIComponent(key) + "&limit=1");
    const publication = publicationRows?.[0];
    if (!publication) return json({ error: "No durable YouTube publication attempt exists" }, 404);
    if (publication.status === "published" && publication.provider_publish_id) return json({ ok: true, status: "published", videoId: publication.provider_publish_id });
    if (publication.status !== "needs_reconciliation" || !publication.upload_session_ciphertext) return json({ error: "Publication has no reconcilable encrypted upload session" }, 409);
    const attempts = Number(publication.reconciliation_attempt_count || 0);
    if (attempts >= 10) return json({ error: "Reconciliation limit reached; manual review required" }, 409);
    try {
      const sessionUri = decryptPublicationSessionUri(publication.upload_session_ciphertext, { assetId: asset.id, provider: "youtube", idempotencyKey: key });
      const result = await reconcileYouTubeResumableUpload(sessionUri, Number(asset.size_bytes));
      if (result.status === "completed") {
        await publisherDb("shorts_publications?id=eq." + encodeURIComponent(publication.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "published", provider_publish_id: result.videoId, published_at: new Date().toISOString(), reconciliation_attempt_count: attempts + 1, last_reconciled_at: new Date().toISOString(), updated_at: new Date().toISOString(), last_error: null }) });
        await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "published", updated_at: new Date().toISOString() }) });
        await addEvent(asset.id, "native_youtube_reconciled_published", "needs_reconciliation", "published", { publication_id: publication.id, provider_video_id: result.videoId });
        return json({ ok: true, status: "published", videoId: result.videoId });
      }
      const reason = result.status === "incomplete" ? "YouTube upload remains incomplete; received bytes: " + String(result.receivedBytes) : result.reason;
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(publication.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ reconciliation_attempt_count: attempts + 1, last_reconciled_at: new Date().toISOString(), last_error: reason.slice(0, 240), updated_at: new Date().toISOString() }) });
      await addEvent(asset.id, "native_youtube_reconciliation_check", "needs_reconciliation", "needs_reconciliation", { publication_id: publication.id, result: result.status, received_bytes: result.status === "incomplete" ? result.receivedBytes : null });
      return json({ ok: true, status: result.status, reason });
    } catch (error) { return json({ error: safeError(error) }, 502); }
  }
  const archiveRetryMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/retry-archive$/.exec(url.pathname);
  if (request.method === "POST" && archiveRetryMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (env("GOOGLE_DRIVE_ARCHIVE_ENABLED") !== "true") return json({ error: "Google Drive archive is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(archiveRetryMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || !asset.sha256 || !asset.storage_path) return json({ error: "Imported asset is unavailable for archive retry" }, 404);
    const archiveRows = await publisherDb("shorts_archives?select=status,attempt_count,checksum_sha256&asset_id=eq." + encodeURIComponent(asset.id) + "&destination=eq.google_drive&limit=1");
    const archive = archiveRows?.[0];
    if (!archive || archive.status !== "failed" || Number(archive.attempt_count) >= 3) {
      return json({ error: "Archive retry is not eligible or the three-attempt limit was reached" }, 409);
    }
    if (archive.checksum_sha256 && archive.checksum_sha256 !== asset.sha256) {
      return json({ error: "Archive checksum conflict requires manual reconciliation" }, 409);
    }
    try {
      const file = await downloadFromStorage(asset.storage_path);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const digest = createHash("sha256").update(bytes).digest("hex");
      if (digest !== asset.sha256 || !isMp4(bytes)) return json({ error: "Stored MP4 checksum or container validation failed" }, 409);
      const result = await archiveImportedAsset(asset, bytes);
      return json({ ok: result === "archived" || result === "already_archived", status: result });
    } catch (error) {
      return json({ error: safeError(error) }, 502);
    }
  }
  const nativeTikTokMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/publish-tiktok-native$/.exec(url.pathname);
  if (request.method === "POST" && nativeTikTokMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!isNativeTikTokPublishingEnabled()) return json({ error: "Native TikTok publishing is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(nativeTikTokMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    const creator = env("TIKTOK_CREATOR_USERNAME");
    if (!asset || asset.status !== "approved" || !approvalMatchesAsset(asset) || !hasPlatformConsent(asset, "tiktok") || !creator || asset.platform_consents?.tiktok?.account_label !== creator) {
      return json({ error: "TikTok requires an unchanged approved asset and consent for the configured creator account" }, 409);
    }
    try {
      const result = await publishApprovedAssetToNativeTikTok(asset);
      return json({ ok: true, ...result });
    } catch (error) { return json({ error: safeError(error) }, 502); }
  }

  const nativeTikTokReconcileMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/reconcile-tiktok-native$/.exec(url.pathname);
  if (request.method === "POST" && nativeTikTokReconcileMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!isNativeTikTokPublishingEnabled()) return json({ error: "Native TikTok reconciliation is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=id,status,size_bytes,approved_at,approved_sha256,approved_metadata_sha256,sha256,storage_path,metadata,platform_consents,approved_by&id=eq." + encodeURIComponent(nativeTikTokReconcileMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    const integrationId = env("TIKTOK_INTEGRATION_ID");
    const creator = env("TIKTOK_CREATOR_USERNAME");
    if (!asset || asset.status !== "approved" && asset.status !== "needs_reconciliation" || !approvalMatchesAsset(asset) || !hasPlatformConsent(asset, "tiktok") || !integrationId || !creator || asset.platform_consents?.tiktok?.account_label !== creator) {
      return json({ error: "TikTok reconciliation requires unchanged approved media and matching platform consent" }, 409);
    }
    const key = publicationIdempotencyKey({ assetId: asset.id, provider: "tiktok", integrationId });
    const publicationRows = await publisherDb("shorts_publications?select=id,status,provider_upload_id,provider_publish_id,upload_session_ciphertext,reconciliation_attempt_count&idempotency_key=eq." + encodeURIComponent(key) + "&limit=1");
    const publication = publicationRows?.[0];
    if (!publication) return json({ error: "No durable TikTok publication attempt exists" }, 404);
    if (publication.status === "published") return json({ ok: true, status: "published", publishId: publication.provider_upload_id, postId: publication.provider_publish_id });
    if (publication.status === "failed") return json({ error: "TikTok publication is terminally failed; manual review required" }, 409);
    if (publication.status !== "needs_reconciliation" || !publication.provider_upload_id || !publication.upload_session_ciphertext) {
      return json({ error: "TikTok publication has no reconcilable upload session" }, 409);
    }
    const attempts = Number(publication.reconciliation_attempt_count || 0);
    if (attempts >= 10) return json({ error: "TikTok reconciliation limit reached; manual review required" }, 409);
    try {
      const uploadUrl = decryptPublicationSessionUri(publication.upload_session_ciphertext, { assetId: asset.id, provider: "tiktok", idempotencyKey: key });
      let status = await fetchTikTokPublishStatus(publication.provider_upload_id);
      if (status.status === "PROCESSING_UPLOAD" && status.uploadedBytes !== null && status.uploadedBytes < Number(asset.size_bytes)) {
        const file = await downloadFromStorage(asset.storage_path);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const digest = createHash("sha256").update(bytes).digest("hex");
        if (digest !== asset.sha256 || !isMp4(bytes)) return json({ error: "Stored MP4 checksum or container validation failed" }, 409);
        const resumed = await uploadTikTokVideoChunks(uploadUrl, new Blob([bytes], { type: "video/mp4" }), status.uploadedBytes);
        if (resumed.status === "uploaded") status = await fetchTikTokPublishStatus(publication.provider_upload_id);
        else {
          const reason = resumed.reason;
          await publisherDb("shorts_publications?id=eq." + encodeURIComponent(publication.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ reconciliation_attempt_count: attempts + 1, last_reconciled_at: new Date().toISOString(), last_error: reason.slice(0, 240), updated_at: new Date().toISOString() }) });
          await addEvent(asset.id, "native_tiktok_reconciliation_check", "needs_reconciliation", "needs_reconciliation", { publication_id: publication.id, status: status.status, uploaded_bytes: status.uploadedBytes });
          return json({ ok: true, status: "needs_reconciliation", reason });
        }
      }
      const now = new Date().toISOString();
      if (status.status === "PUBLISH_COMPLETE") {
        const postId = status.postIds[0] || null;
        await publisherDb("shorts_publications?id=eq." + encodeURIComponent(publication.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "published", provider_publish_id: postId, reconciliation_attempt_count: attempts + 1, last_reconciled_at: now, last_error: null, published_at: now, updated_at: now }) });
        await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "published", updated_at: now }) });
        await addEvent(asset.id, "native_tiktok_reconciled_published", "needs_reconciliation", "published", { publication_id: publication.id, provider_upload_id: publication.provider_upload_id, provider_post_id: postId });
        return json({ ok: true, status: "published", publishId: publication.provider_upload_id, postId });
      }
      if (status.status === "FAILED") {
        const reason = status.failReason || "TikTok reported a failed publish";
        await publisherDb("shorts_publications?id=eq." + encodeURIComponent(publication.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", reconciliation_attempt_count: attempts + 1, last_reconciled_at: now, last_error: reason.slice(0, 240), updated_at: now }) });
        await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ status: "failed", updated_at: now }) });
        await addEvent(asset.id, "native_tiktok_reconciled_failed", "needs_reconciliation", "failed", { publication_id: publication.id, reason });
        return json({ ok: true, status: "failed", reason });
      }
      const reason = "TikTok processing remains " + status.status;
      await publisherDb("shorts_publications?id=eq." + encodeURIComponent(publication.id), { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ reconciliation_attempt_count: attempts + 1, last_reconciled_at: now, last_error: reason.slice(0, 240), updated_at: now }) });
      await addEvent(asset.id, "native_tiktok_reconciliation_check", "needs_reconciliation", "needs_reconciliation", { publication_id: publication.id, status: status.status, uploaded_bytes: status.uploadedBytes });
      return json({ ok: true, status: status.status, uploadedBytes: status.uploadedBytes, reason });
    } catch (error) { return json({ error: safeError(error) }, 502); }
  }
  const nativeInstagramPublishMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/publish-instagram-native$/.exec(url.pathname);
  if (request.method === "POST" && nativeInstagramPublishMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!isNativeInstagramPublishingEnabled()) return json({ error: "Native Instagram publishing is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(nativeInstagramPublishMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    const accountLabel = env("INSTAGRAM_ACCOUNT_LABEL");
    if (!asset || asset.status !== "approved" || !approvalMatchesAsset(asset) || !hasPlatformConsent(asset, "instagram") || !accountLabel || asset.platform_consents?.instagram?.account_label !== accountLabel) {
      return json({ error: "Instagram requires unchanged approval and consent for the configured account" }, 409);
    }
    try { return json({ ok: true, ...(await publishApprovedAssetToNativeInstagram(asset)) }); }
    catch (error) { return json({ error: safeError(error) }, 502); }
  }

  const nativeInstagramReconcileMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/reconcile-instagram-native$/.exec(url.pathname);
  if (request.method === "POST" && nativeInstagramReconcileMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!isNativeInstagramPublishingEnabled()) return json({ error: "Native Instagram reconciliation is disabled by configuration" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(nativeInstagramReconcileMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    const accountLabel = env("INSTAGRAM_ACCOUNT_LABEL");
    if (!asset || (asset.status !== "approved" && asset.status !== "needs_reconciliation") || !approvalMatchesAsset(asset) || !hasPlatformConsent(asset, "instagram") || !accountLabel || asset.platform_consents?.instagram?.account_label !== accountLabel) {
      return json({ error: "Instagram reconciliation requires unchanged approval and matching platform consent" }, 409);
    }
    try { return json({ ok: true, ...(await publishApprovedAssetToNativeInstagram(asset, true)) }); }
    catch (error) { return json({ error: safeError(error) }, 502); }
  }
  return null;
}
