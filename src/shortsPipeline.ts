import { archiveShortToGoogleDrive } from "./googleDrive.ts";
import { publishApprovedYouTube } from "./nativeYouTubePublisher.ts";
import { decryptPublicationSessionUri } from "./publicationSessionCrypto.ts";
import { publicationIdempotencyKey } from "./publicationIdentity.ts";
import { reconcileYouTubeResumableUpload } from "./youtube.ts";
import { publishApprovedTikTok } from "./nativeTikTokPublisher.ts";
import { fetchTikTokPublishStatus, uploadTikTokVideoChunks } from "./tiktok.ts";
import { publishApprovedInstagramReel } from "./nativeInstagramPublisher.ts";
import { buildPostizPayload, findUniquePostizPost, isPostizPublicationEnabled, normalizePostizBaseUrl, parsePostizIntegrations, summarizePostizIntegrations, type PostizPlatform } from "./postiz.ts";
import { createHash, timingSafeEqual } from "node:crypto";

const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const TELEGRAM_VIDEO_LIMIT = 45 * 1024 * 1024;
const DEFAULT_MATCH_WINDOW_MS = 5_000;
const DEFAULT_GENERATOR_URL = "http://remix-bankier-flow-studio-do-pix.railway.internal:8080";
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
  for (const key of ["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET", "SUPABASE_SERVICE_ROLE_KEY", "GENERATOR_SUPABASE_SERVICE_ROLE_KEY", "AGENT_API_KEY", "POSTIZ_API_KEY"]) {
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

async function generatorDb(path: string, init: RequestInit = {}): Promise<any> {
  const { url, key } = generatorDbConfig();
  const headers = new Headers(init.headers);
  headers.set("apikey", key);
  headers.set("Authorization", "Bearer " + key);
  const response = await fetch(url + "/rest/v1/" + path, {
    ...init,
    headers,
    signal: init.signal || AbortSignal.timeout(25_000)
  });
  const body = await response.text();
  if (!response.ok) throw new Error("Generator database read failed (" + response.status + ")");
  return body ? JSON.parse(body) : null;
}

export async function generatorDbAll(path: string): Promise<Row[]> {
  const pageSize = 500;
  const maxRows = 20_000;
  const rows: Row[] = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const page = await generatorDb(path + "&limit=" + pageSize, {
      headers: { Range: offset + "-" + (offset + pageSize - 1), "Range-Unit": "items" }
    });
    if (!Array.isArray(page)) throw new Error("Generator database returned a non-array page");
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
  throw new Error("Generator intake exceeded the 20000-row safety limit; narrow the source query before retrying");
}

export function validateGeneratorBaseUrl(value: string, production = process.env.NODE_ENV === "production"): string {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("GENERATOR_BASE_URL is invalid");
  }
  if (production && !url.hostname.toLowerCase().endsWith(".railway.internal")) {
    throw new Error("Production generator intake requires the Railway private-network hostname");
  }
  return url.origin;
}

function generatorBaseUrl(): string {
  return validateGeneratorBaseUrl(env("GENERATOR_BASE_URL") || DEFAULT_GENERATOR_URL);
}

async function generatorJson(path: string): Promise<any> {
  const response = await fetch(generatorBaseUrl() + path, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(25_000)
  });
  if (!response.ok) throw new Error("Generator assembly status request failed (" + response.status + ")");
  return response.json();
}

async function uploadToStorage(path: string, bytes: Uint8Array): Promise<void> {
  const { url, key } = publisherDbConfig();
  const safePath = path.split("/").map(encodeURIComponent).join("/");
  const response = await fetch(url + "/storage/v1/object/" + BUCKET + "/" + safePath, {
    method: "POST",
    headers: { apikey: key, Authorization: "Bearer " + key, "Content-Type": "video/mp4", "x-upsert": "true" },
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

export function shouldReprocessMetadataMissing(status: unknown): boolean {
  return status === "metadata_missing";
}

export function missingExportFields(job: Row): string[] {
  const missing: string[] = [];
  if (typeof job.output_filename !== "string" || !job.output_filename.trim()) missing.push("output_filename");
  if (typeof job.output_url !== "string" || !job.output_url.trim()) missing.push("output_url");
  if (typeof job.duration_seconds !== "number" || !Number.isFinite(job.duration_seconds) || job.duration_seconds <= 0) missing.push("duration_seconds");
  return missing;
}

export function readQaStatus(metadata: unknown): string {
  const value = (metadata as Row | null)?.render?.assembly?.qaReport?.status;
  return typeof value === "string" && value.trim() ? value : "not_reported";
}

export function safeGeneratorFilename(value: unknown): string | null {
  if (typeof value !== "string" || value.length < 5 || value.length > 180) return null;
  if (value !== value.trim() || value === "." || value === ".." || value.includes("/") || value.includes(String.fromCharCode(92))) return null;
  if (!value.toLowerCase().endsWith(".mp4") || !/^[a-zA-Z0-9._-]+$/.test(value.slice(0, -4))) return null;
  return value;
}

async function createIntakeAsset(payload: Row): Promise<{ asset: Row; inserted: boolean }> {
  const rows = await publisherDb("shorts_assets?on_conflict=source_job_id", {
    method: "POST",
    headers: { Prefer: "resolution=ignore-duplicates,return=representation" },
    body: JSON.stringify(payload)
  });
  if (rows?.[0]) return { asset: rows[0], inserted: true };
  const existing = await findAssetBySourceJob(String(payload.source_job_id));
  if (existing) return { asset: existing, inserted: false };
  throw new Error("Publisher did not confirm the idempotent asset insert");
}

async function recordMetadataMissing(job: Row, candidates: number): Promise<Row> {
  const metadata = {
    scriptTitle: typeof job.title === "string" ? job.title : null,
    metadataStatus: "missing_or_ambiguous",
    metadataMatchCandidates: candidates,
    sourceShortMetadata: job.short_metadata ?? null
  };
  const { asset, inserted } = await createIntakeAsset({
    source_job_id: job.id,
    source_output_url: job.output_url,
    filename: job.output_filename,
    metadata,
    status: "metadata_missing"
  });
  if (inserted) {
    await addEvent(asset.id, "metadata_missing", null, "metadata_missing", {
      source_job_id: job.id,
      metadata_match_candidates: candidates
    }, "intake-metadata:" + job.id);
  }
  return asset;
}

async function recordIncompleteExport(job: Row, missingFields: string[]): Promise<Row> {
  const jobId = String(job.id);
  const existing = await findAssetBySourceJob(jobId);
  if (existing && !shouldReprocessMetadataMissing(existing.status)) return existing;
  const metadata = {
    scriptTitle: typeof job.title === "string" ? job.title : null,
    metadataStatus: "incomplete_export",
    missingExportFields: missingFields,
    sourceShortMetadata: job.short_metadata ?? null
  };
  if (existing) {
    const updated = await publisherDb(
      "shorts_assets?id=eq." + encodeURIComponent(existing.id) + "&status=eq.metadata_missing",
      {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          source_output_url: job.output_url || null,
          filename: job.output_filename || null,
          metadata,
          updated_at: new Date().toISOString()
        })
      }
    );
    return updated?.[0] || await findAssetBySourceJob(jobId) || existing;
  }
  const created = await createIntakeAsset({
    source_job_id: jobId,
    source_output_url: job.output_url || null,
    filename: job.output_filename || null,
    metadata,
    status: "metadata_missing"
  });
  if (created.inserted) {
    await addEvent(created.asset.id, "export_metadata_missing", null, "metadata_missing", {
      source_job_id: jobId,
      missing_fields: missingFields
    }, "export-metadata:" + jobId);
  }
  return created.asset;
}

async function importCompletedJob(job: Row, runs: Row[]): Promise<Row> {
  const jobId = String(job.id || "");
  if (!timestampFromJobId(jobId) || job.status !== "completed") {
    throw new Error("Generator job identity or completion status is invalid");
  }
  const missingFields = missingExportFields(job);
  const blockingFields = missingFields.filter((field) => field === "output_filename" || field === "output_url");
  if (blockingFields.length) {
    const asset = await recordIncompleteExport(job, blockingFields);
    return {
      jobId,
      result: "skipped_missing_export_metadata",
      assetId: asset.id,
      status: asset.status,
      missingFields: blockingFields
    };
  }
  const filename = safeGeneratorFilename(job.output_filename);
  if (!filename) throw new Error("Generator job output filename is unsafe or invalid");

  const existing = await findAssetBySourceJob(jobId);
  if (existing && !shouldReprocessMetadataMissing(existing.status)) {
    return { jobId, result: "duplicate", assetId: existing.id, status: existing.status };
  }

  const match = findUniquePipelineRun(jobId, runs, Number(env("GENERATOR_METADATA_MATCH_WINDOW_MS")) || DEFAULT_MATCH_WINDOW_MS);
  if (!match.run) {
    const asset = await recordMetadataMissing(job, match.candidates);
    return { jobId, result: "metadata_missing", assetId: asset.id, candidates: match.candidates };
  }

  const baseUrl = generatorBaseUrl();
  const expectedPath = "/api/assembly/files/" + encodeURIComponent(jobId) + "/" + encodeURIComponent(filename);
  const reportedOutput = new URL(String(job.output_url), baseUrl);
  if (reportedOutput.origin !== baseUrl || reportedOutput.pathname !== expectedPath) {
    throw new Error("Generator output URL does not match the expected job and filename");
  }

  const assembly = await generatorJson("/api/assembly/job/" + encodeURIComponent(jobId));
  if (assembly?.jobId !== jobId || assembly?.exists !== true || !assembly?.assembledVideo) {
    throw new Error("Generator assembly record is missing or does not match the source job");
  }
  const assembled = assembly.assembledVideo;
  if (safeGeneratorFilename(assembled.filename) !== filename || assembled.videoUrl !== expectedPath) {
    throw new Error("Generator assembly filename or download path does not match the completed job");
  }

  const download = await fetch(baseUrl + expectedPath, {
    headers: { Accept: "video/mp4" },
    signal: AbortSignal.timeout(120_000)
  });
  if (!download.ok) throw new Error("Generator MP4 download failed (" + download.status + ")");
  const contentType = (download.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (contentType !== "video/mp4") throw new Error("Generator download did not return video/mp4");
  const bytes = new Uint8Array(await download.arrayBuffer());
  if (bytes.byteLength < 1024 || !isMp4(bytes)) throw new Error("Generator file failed MP4 signature, 1 KB minimum or 100 MB size validation");
  for (const expectedSize of [Number(job.file_size_bytes), Number(assembled.fileSizeBytes)]) {
    if (Number.isFinite(expectedSize) && expectedSize > 0 && expectedSize !== bytes.byteLength) {
      throw new Error("Downloaded MP4 size does not match generator metadata");
    }
  }

  const digest = createHash("sha256").update(bytes).digest("hex");
  const storagePath = jobId + "/" + digest + ".mp4";
  await uploadToStorage(storagePath, bytes);

  const run = match.run;
  const metadata = {
    scriptTitle: String(run.title || job.title || filename),
    socialMeta: run.plan.socialMeta,
    metadataMatchDeltaMs: match.deltaMs,
    sourceShortMetadata: job.short_metadata ?? null,
    exportWarnings: missingFields,
    render: {
      assembly: assembled,
      renderStatus: assembly.renderStatus ?? null
    }
  };
  const intakePayload = {
    source_pipeline_run_id: run.id,
    source_output_url: job.output_url,
    filename,
    sha256: digest,
    mime_type: "video/mp4",
    size_bytes: bytes.byteLength,
    storage_bucket: BUCKET,
    storage_path: storagePath,
    metadata,
    status: "received",
    updated_at: new Date().toISOString()
  };
  let asset: Row;
  let inserted = false;
  if (existing) {
    const upgraded = await publisherDb(
      "shorts_assets?id=eq." + encodeURIComponent(existing.id) + "&status=eq.metadata_missing",
      {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify(intakePayload)
      }
    );
    if (upgraded?.[0]) {
      asset = upgraded[0];
      inserted = true;
    } else {
      const current = await findAssetBySourceJob(jobId);
      return { jobId, result: "duplicate", assetId: current?.id || existing.id, status: current?.status || existing.status };
    }
  } else {
    const created = await createIntakeAsset({
      source_job_id: jobId,
      ...intakePayload
    });
    asset = created.asset;
    inserted = created.inserted;
  }
  if (!inserted) return { jobId, result: "duplicate", assetId: asset.id, status: asset.status };

  await addEvent(asset.id, "asset_received", existing ? "metadata_missing" : null, "received", {
    source_job_id: jobId,
    source_pipeline_run_id: run.id,
    sha256: digest,
    size_bytes: bytes.byteLength,
    metadata_match_delta_ms: match.deltaMs,
    missing_export_fields: missingFields
  }, "intake:" + jobId);

  let status = "received";
  if (env("TELEGRAM_BOT_TOKEN") && env("TELEGRAM_CHAT_ID") && env("TELEGRAM_APPROVER_USER_ID") && env("TELEGRAM_WEBHOOK_SECRET")) {
    const dispatch = await dispatchTelegramApproval(asset);
    status = dispatch.status;
  }

  return { jobId, result: "imported", assetId: asset.id, status, sha256: digest, sizeBytes: bytes.byteLength };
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
  if (!channel) throw new Error("No existing social metadata for provider " + provider);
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
  const qaStatus = readQaStatus(asset.metadata);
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
  let response: Response;
  try {
    response = await fetch("https://api.telegram.org/bot" + token + "/sendVideo", { method: "POST", body: form, signal: AbortSignal.timeout(120_000) });
  } catch {
    const error = new Error("Telegram sendVideo response was not received");
    (error as any).deliveryUnknown = true;
    throw error;
  }
  let result: any;
  try {
    result = await response.json();
  } catch {
    const error = new Error("Telegram sendVideo returned an unreadable response");
    (error as any).deliveryUnknown = true;
    throw error;
  }
  if (!response.ok || !result.ok || !result.result?.message_id) {
    const error = new Error("Telegram sendVideo failed (" + response.status + ")");
    (error as any).deliveryUnknown = response.status >= 500 || (response.ok && result.ok === true);
    throw error;
  }
  return { chatId: String(result.result.chat?.id || chatId), messageId: Number(result.result.message_id) };
}

export async function dispatchTelegramApproval(asset: Row): Promise<{ status: string; deliveryUnknown?: boolean }> {
  const token = env("TELEGRAM_BOT_TOKEN");
  const chatId = env("TELEGRAM_CHAT_ID");
  if (!token || !chatId || !env("TELEGRAM_APPROVER_USER_ID") || !env("TELEGRAM_WEBHOOK_SECRET")) {
    throw new Error("Telegram approval is not fully configured");
  }
  const claim = await publisherDb(
    "shorts_assets?id=eq." + encodeURIComponent(asset.id) + "&status=eq.received",
    {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify({
        status: "pending_approval",
        telegram_chat_id: chatId,
        telegram_message_id: null,
        updated_at: new Date().toISOString()
      })
    }
  );
  if (!claim?.[0]) {
    const current = await publisherDb("shorts_assets?select=status&id=eq." + encodeURIComponent(asset.id) + "&limit=1");
    return { status: current?.[0]?.status || "unknown" };
  }
  let telegramAccepted = false;
  try {
    await addEvent(asset.id, "approval_requested", "received", "pending_approval", {});
    const sent = await sendTelegramApproval(asset);
    telegramAccepted = true;
    await publisherDb(
      "shorts_assets?id=eq." + encodeURIComponent(asset.id) + "&telegram_message_id=is.null",
      {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          telegram_chat_id: sent.chatId,
          telegram_message_id: sent.messageId,
          updated_at: new Date().toISOString()
        })
      }
    );
    const current = await publisherDb("shorts_assets?select=status&id=eq." + encodeURIComponent(asset.id) + "&limit=1");
    const currentStatus = current?.[0]?.status || "pending_approval";
    await addEvent(asset.id, "approval_delivery_confirmed", "pending_approval", currentStatus, {
      telegram_message_id: sent.messageId
    });
    return { status: currentStatus };
  } catch (error) {
    const deliveryUnknown = telegramAccepted || Boolean((error as any)?.deliveryUnknown);
    if (deliveryUnknown) {
      await addEvent(asset.id, "approval_delivery_unknown", "pending_approval", "pending_approval", {
        error: safeError(error)
      });
      return { status: "pending_approval", deliveryUnknown: true };
    }
    const reverted = await publisherDb(
      "shorts_assets?id=eq." + encodeURIComponent(asset.id) + "&status=eq.pending_approval&telegram_message_id=is.null",
      {
        method: "PATCH",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({ status: "received", telegram_chat_id: null, updated_at: new Date().toISOString() })
      }
    );
    await addEvent(asset.id, "approval_delivery_failed", "pending_approval", reverted?.length ? "received" : "pending_approval", {
      error: safeError(error)
    });
    if (reverted?.length) return { status: "received" };
    const current = await publisherDb("shorts_assets?select=status&id=eq." + encodeURIComponent(asset.id) + "&limit=1");
    return { status: current?.[0]?.status || "pending_approval" };
  }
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

function isNativeYouTubePublishingEnabled(): boolean {
  return env("RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS") === "true"
    && env("NATIVE_YOUTUBE_AUTO_PUBLISH") === "true"
    && env("SHORTS_PUBLICATION_ARMED") === "true";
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
  return env("RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS") === "true"
    && env("NATIVE_TIKTOK_AUTO_PUBLISH") === "true"
    && env("SHORTS_PUBLICATION_ARMED") === "true";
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
  return env("RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS") === "true"
    && env("NATIVE_INSTAGRAM_AUTO_PUBLISH") === "true"
    && env("SHORTS_PUBLICATION_ARMED") === "true";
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

function postizEnabled(): boolean {
  if (process.env.NODE_ENV === "test") return false;
  return isPostizPublicationEnabled({
    POSTIZ_PUBLICATION_ENABLED: env("POSTIZ_PUBLICATION_ENABLED"),
    POSTIZ_AUTO_PUBLISH: env("POSTIZ_AUTO_PUBLISH"),
    SHORTS_PUBLICATION_ARMED: env("SHORTS_PUBLICATION_ARMED")
  });
}

function postizBaseUrl(): string {
  const base = normalizePostizBaseUrl(
    env("POSTIZ_API_URL") || "https://api.postiz.com/public/v1",
    process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test"
  );
  const hostname = new URL(base).hostname.toLowerCase();
  const configuredHosts = env("POSTIZ_ALLOWED_HOSTS").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  const allowedHosts = configuredHosts.length ? configuredHosts : ["api.postiz.com"];
  if (!allowedHosts.includes(hostname)) throw new Error("Postiz API host is not on the server-side allowlist");
  return base;
}

async function postizRequest(path: string, init: RequestInit = {}): Promise<any> {
  const apiKey = env("POSTIZ_API_KEY");
  if (!apiKey) throw new Error("Postiz API key is not configured");
  let response: Response;
  try {
    response = await fetch(postizBaseUrl() + path, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: apiKey },
      redirect: "error",
      signal: init.signal || AbortSignal.timeout(60_000)
    });
  } catch (error) {
    (error as any).deliveryUnknown = true;
    throw error;
  }
  const raw = await response.text();
  let body: any = null;
  try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
  if (!response.ok) {
    const error = new Error("Postiz API request failed (" + response.status + ")");
    (error as any).deliveryUnknown = response.status >= 500;
    throw error;
  }
  return body;
}

async function markPostizPublication(id: string, patch: Row): Promise<void> {
  await publisherDb("shorts_publications?id=eq." + encodeURIComponent(id), {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ ...patch, updated_at: new Date().toISOString() })
  });
}

async function publishApprovedAssetToPostiz(asset: Row): Promise<Row> {
  if (!postizEnabled()) throw new Error("Postiz publication is disabled by the independent safety switches");
  if ((asset.status !== "approved" && asset.status !== "needs_reconciliation") || !approvalMatchesAsset(asset)) {
    throw new Error("Postiz publication requires an unchanged, human-approved MP4 and metadata");
  }
  if (!env("POSTIZ_API_KEY")) throw new Error("Postiz API key is not configured");
  const integrations = parsePostizIntegrations(env("POSTIZ_INTEGRATIONS"));
  const remoteIntegrations = await postizRequest("/integrations");
  const channelSummary = summarizePostizIntegrations(integrations, remoteIntegrations);
  if (!channelSummary.length || channelSummary.some((channel) => !channel.connected || channel.disabled)) {
    throw new Error("Postiz integration IDs do not match enabled channels for their configured platforms");
  }
  const instagramType = channelSummary.find((channel) => channel.platform === "instagram")?.provider === "instagram-standalone"
    ? "instagram-standalone"
    : "instagram";
  const file = await downloadFromStorage(asset.storage_path);
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== asset.sha256 || !isMp4(bytes)) throw new Error("Stored MP4 checksum or container validation failed");
  const metadata = asset.metadata.socialMeta as SocialMeta;
  const results: Row[] = [];
  for (const platform of Object.keys(integrations) as PostizPlatform[]) {
    const integrationId = integrations[platform]!;
    const idempotencyKey = publicationIdempotencyKey({ assetId: asset.id, provider: "postiz", integrationId });
    const existingRows = await publisherDb("shorts_publications?select=id,status,postiz_post_id,media_id,media_path,idempotency_key&idempotency_key=eq." + encodeURIComponent(idempotencyKey) + "&limit=1");
    const existing = existingRows?.[0];
    if (existing?.status === "published" && existing.postiz_post_id) {
      results.push({ platform, status: "already_published", publicationId: existing.id, postId: existing.postiz_post_id });
      continue;
    }
    if (existing) {
      results.push({ platform, status: "needs_reconciliation", publicationId: existing.id, reason: "A previous Postiz side effect exists or may have started; automatic replay is blocked" });
      continue;
    }
    let publication: Row;
    try {
      const created = await publisherDb("shorts_publications", {
        method: "POST",
        headers: { Prefer: "return=representation" },
        body: JSON.stringify({
          asset_id: asset.id,
          provider: "postiz",
          integration_id: integrationId,
          idempotency_key: idempotencyKey,
          status: "publishing",
          attempt_count: 1
        })
      });
      if (!created?.[0]) throw new Error("Postiz write-ahead publication row was not returned");
      publication = created[0];
    } catch {
      const raced = await publisherDb("shorts_publications?select=id,status,postiz_post_id&idempotency_key=eq." + encodeURIComponent(idempotencyKey) + "&limit=1");
      if (raced?.[0]) {
        results.push({ platform, status: raced[0].status === "published" ? "already_published" : "needs_reconciliation", publicationId: raced[0].id, postId: raced[0].postiz_post_id || null });
        continue;
      }
      throw new Error("Could not establish the durable Postiz idempotency record");
    }

    try {
      const form = new FormData();
      form.set("file", new Blob([bytes], { type: "video/mp4" }), String(asset.filename || "rf24-short.mp4"));
      const uploaded = await postizRequest("/upload", { method: "POST", body: form });
      if (typeof uploaded?.id !== "string" || typeof uploaded?.path !== "string") {
        throw new Error("Postiz upload response did not contain a media ID and path");
      }
      const mediaUrl = new URL(uploaded.path);
      if (mediaUrl.protocol !== "https:" || mediaUrl.hostname !== "uploads.postiz.com" || !mediaUrl.pathname.toLowerCase().endsWith(".mp4")) {
        throw new Error("Postiz returned a media URL outside the approved uploads.postiz.com MP4 host");
      }
      await markPostizPublication(publication.id, { media_id: uploaded.id, media_path: uploaded.path });
      const payload = buildPostizPayload({
        platform,
        integrationId,
        media: { id: uploaded.id, path: uploaded.path },
        metadata,
        youtubeVisibility: env("POSTIZ_YOUTUBE_VISIBILITY") || "private",
        tiktokPrivacyLevel: env("POSTIZ_TIKTOK_PRIVACY_LEVEL") || "SELF_ONLY",
        instagramType
      });
      const createdPost = await postizRequest("/posts", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      const postRows = Array.isArray(createdPost) ? createdPost : [createdPost];
      const post = postRows.find((row: Row) => row?.integration === integrationId) || postRows[0];
      const postId = post?.postId || post?.id;
      if (typeof postId !== "string" || !postId) {
        throw new Error("Postiz did not confirm a post ID; manual reconciliation is required");
      }
      await markPostizPublication(publication.id, {
        status: "published",
        postiz_post_id: postId,
        published_at: new Date().toISOString(),
        last_error: null
      });
      try {
        await addEvent(asset.id, "postiz_published_" + platform, "approved", "approved", {
          publication_id: publication.id,
          provider: "postiz",
          platform,
          integration_id: integrationId,
          postiz_post_id: postId
        }, "postiz:" + idempotencyKey);
      } catch {
        // The durable publication row is authoritative; event logging must not relabel a confirmed post as failed.
      }
      results.push({ platform, status: "published", publicationId: publication.id, postId });
    } catch (error) {
      const state = "needs_reconciliation";
      await markPostizPublication(publication.id, {
        status: state,
        last_error: safeError(error)
      });
      try {
        await addEvent(asset.id, "postiz_" + state + "_" + platform, "approved", "approved", {
          publication_id: publication.id,
          provider: "postiz",
          platform,
          integration_id: integrationId,
          error: safeError(error)
        }, "postiz-error:" + idempotencyKey);
      } catch {
        // Preserve the write-ahead state even if the secondary audit insert is temporarily unavailable.
      }
      results.push({ platform, status: state, publicationId: publication.id, error: safeError(error) });
    }
  }
  const allPublished = results.length > 0 && results.every((item) => item.status === "published" || item.status === "already_published");
  const nextStatus = allPublished ? "published" : "needs_reconciliation";
  await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id) + "&status=in.(approved,needs_reconciliation)", {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ status: nextStatus, updated_at: new Date().toISOString() })
  });
  try {
    await addEvent(asset.id, "postiz_publication_" + nextStatus, "approved", nextStatus, {
      platforms: results.map((item) => ({ platform: item.platform, status: item.status }))
    }, "postiz-summary:" + asset.id);
  } catch {
    // Per-integration publication rows remain the authoritative delivery ledger.
  }
  return { status: nextStatus, results };
}

async function reconcilePostizAsset(asset: Row): Promise<Row> {
  if ((asset.status !== "approved" && asset.status !== "needs_reconciliation") || !approvalMatchesAsset(asset)) {
    throw new Error("Postiz reconciliation requires an unchanged human-approved asset");
  }
  if (!env("POSTIZ_API_KEY")) throw new Error("Postiz API key is not configured");
  const integrations = parsePostizIntegrations(env("POSTIZ_INTEGRATIONS"));
  const rows = await publisherDb(
    "shorts_publications?select=id,status,integration_id,postiz_post_id,media_id,media_path,created_at,reconciliation_attempt_count,idempotency_key&asset_id=eq." +
    encodeURIComponent(asset.id) + "&provider=eq.postiz&status=in.(publishing,needs_reconciliation)"
  );
  const results: Row[] = [];
  for (const publication of rows || []) {
    if (Number(publication.reconciliation_attempt_count || 0) >= 10) {
      results.push({ publicationId: publication.id, status: "manual_review_required", reason: "Reconciliation limit reached" });
      continue;
    }
    const platform = (Object.entries(integrations).find(([, id]) => id === publication.integration_id)?.[0] || null) as PostizPlatform | null;
    if (!platform || !publication.media_id || !publication.media_path) {
      results.push({ publicationId: publication.id, status: "manual_review_required", reason: "Missing platform mapping or persisted Postiz media reference" });
      continue;
    }
    const payload = buildPostizPayload({
      platform,
      integrationId: publication.integration_id,
      media: { id: publication.media_id, path: publication.media_path },
      metadata: asset.metadata.socialMeta as SocialMeta,
      youtubeVisibility: env("POSTIZ_YOUTUBE_VISIBILITY") || "private",
      tiktokPrivacyLevel: env("POSTIZ_TIKTOK_PRIVACY_LEVEL") || "SELF_ONLY",
      instagramType: env("POSTIZ_INSTAGRAM_TYPE") || "instagram"
    }) as any;
    const expectedContent = payload.posts?.[0]?.value?.[0]?.content;
    const createdAt = Date.parse(publication.created_at);
    if (!expectedContent || !Number.isFinite(createdAt)) {
      results.push({ publicationId: publication.id, status: "manual_review_required", reason: "Publication metadata or timestamp is unavailable" });
      continue;
    }
    const startDate = new Date(createdAt - 120_000).toISOString();
    const endDate = new Date(createdAt + 10 * 60_000).toISOString();
    const query = new URLSearchParams({ startDate, endDate });
    try {
      const response = await postizRequest("/posts?" + query.toString());
      const match = findUniquePostizPost({
        posts: response,
        integrationId: publication.integration_id,
        content: expectedContent,
        createdAt: publication.created_at
      });
      const attempts = Number(publication.reconciliation_attempt_count || 0) + 1;
      if (match.post && typeof match.post.id === "string" && match.post.id) {
        await markPostizPublication(publication.id, {
          status: "published",
          postiz_post_id: match.post.id,
          published_at: match.post.publishDate || new Date().toISOString(),
          reconciliation_attempt_count: attempts,
          last_reconciled_at: new Date().toISOString(),
          last_error: null
        });
        results.push({ publicationId: publication.id, platform, status: "published", postId: match.post.id });
        try {
          await addEvent(asset.id, "postiz_reconciled_" + platform, "needs_reconciliation", "published", {
            publication_id: publication.id,
            postiz_post_id: match.post.id,
            reconciliation_attempt: attempts
          }, "postiz-reconcile:" + publication.id);
        } catch { /* Publication row is authoritative. */ }
      } else {
        const reason = match.candidates > 1
          ? "Multiple Postiz posts match this integration, content and time window"
          : "No matching Postiz post found; automatic re-publication remains blocked";
        await markPostizPublication(publication.id, {
          status: "needs_reconciliation",
          reconciliation_attempt_count: attempts,
          last_reconciled_at: new Date().toISOString(),
          last_error: reason
        });
        results.push({ publicationId: publication.id, platform, status: "needs_reconciliation", candidates: match.candidates, reason });
      }
    } catch (error) {
      const attempts = Number(publication.reconciliation_attempt_count || 0) + 1;
      await markPostizPublication(publication.id, {
        status: "needs_reconciliation",
        reconciliation_attempt_count: attempts,
        last_reconciled_at: new Date().toISOString(),
        last_error: safeError(error)
      });
      results.push({ publicationId: publication.id, platform, status: "needs_reconciliation", error: safeError(error) });
    }
  }
  const allRows = await publisherDb("shorts_publications?select=status&asset_id=eq." + encodeURIComponent(asset.id) + "&provider=eq.postiz");
  const allPublished = (allRows || []).length > 0 && allRows.every((row: Row) => row.status === "published");
  const nextStatus = allPublished ? "published" : "needs_reconciliation";
  await publisherDb("shorts_assets?id=eq." + encodeURIComponent(asset.id) + "&status=in.(approved,needs_reconciliation)", {
    method: "PATCH",
    headers: { Prefer: "return=minimal" },
    body: JSON.stringify({ status: nextStatus, updated_at: new Date().toISOString() })
  });
  return { status: nextStatus, results };
}

async function syncCompletedJobs(): Promise<Response> {
  try {
    const jobs = await generatorDbAll("short_jobs?select=id,status,output_url,output_filename,duration_seconds,file_size_bytes,short_metadata,created_at,updated_at&status=eq.completed&order=updated_at.desc,id.asc");
    const runs = await generatorDbAll("short_pipeline_runs?select=id,title,plan,created_at&order=created_at.desc,id.asc");
    const results = [];
    for (const job of jobs) {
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
  let postizStatus: string | null = null;
  if (next === "approved" && postizEnabled()) {
    try {
      const publication = await publishApprovedAssetToPostiz(updated[0] || { ...asset, status: "approved" });
      postizStatus = String(publication.status || "needs_reconciliation");
    } catch (error) {
      postizStatus = "needs_reconciliation";
      try {
        await addEvent(assetId, "postiz_auto_dispatch_failed", "approved", "approved", {
          error: safeError(error),
          telegram_callback_id: String(callback.id)
        }, "postiz-auto-failed:" + String(callback.id));
      } catch {
        // Telegram approval remains durable even if secondary error logging fails.
      }
    }
  }
  const approvalMessage = next !== "approved"
    ? "Materiał odrzucony."
    : postizStatus === "published"
      ? "Akceptacja zapisana. Postiz potwierdził publikację."
      : postizStatus
        ? "Akceptacja zapisana. Publikacja wymaga weryfikacji; materiał nie będzie wysyłany ponownie automatycznie."
        : "Akceptacja zapisana. Automatyczna publikacja Postiz jest wyłączona.";
  await telegram("answerCallbackQuery", { callback_query_id: callback.id, text: approvalMessage });
  await telegram("editMessageCaption", {
    chat_id: chatId, message_id: Number(callback.message?.message_id),
    caption: (next === "approved" ? "ZATWIERDZONO\\n" : "ODRZUCONO\\n") + String(asset.metadata.scriptTitle || asset.filename || "").slice(0, 180) + "\\n\\n" + approvalMessage,
    reply_markup: { inline_keyboard: [] }
  });
  return json({ ok: true, postiz_status: postizStatus });
}

export async function handleShortsRequest(request: Request, url: URL): Promise<Response | null> {
  if (request.method === "GET" && url.pathname === "/v1/shorts/status") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    return json({
      publisher_supabase_configured: Boolean(env("SUPABASE_URL") && env("SUPABASE_SERVICE_ROLE_KEY")),
      generator_supabase_configured: Boolean(env("GENERATOR_SUPABASE_SERVICE_ROLE_KEY")),
      generator_assembly_read_enabled: env("GENERATOR_ASSEMBLY_READ_ENABLED") === "true",
      telegram_configured: Boolean(env("TELEGRAM_BOT_TOKEN") && env("TELEGRAM_CHAT_ID") && env("TELEGRAM_APPROVER_USER_ID") && env("TELEGRAM_WEBHOOK_SECRET")),
      publication_armed: env("SHORTS_PUBLICATION_ARMED") === "true",
      youtube_native_enabled: isNativeYouTubePublishingEnabled(),
      tiktok_native_enabled: isNativeTikTokPublishingEnabled(),
      tiktok_creator_configured: Boolean(env("TIKTOK_CREATOR_USERNAME") && env("TIKTOK_ACCESS_TOKEN")),
      instagram_native_enabled: isNativeInstagramPublishingEnabled(),
      legacy_native_publishers_enabled: env("RF24_ALLOW_LEGACY_NATIVE_PUBLISHERS") === "true",
      instagram_account_configured: Boolean(env("INSTAGRAM_ACCOUNT_LABEL") && env("INSTAGRAM_ACCESS_TOKEN") && env("INSTAGRAM_USER_ID")),
      postiz_configured: Boolean(env("POSTIZ_API_KEY") && env("POSTIZ_INTEGRATIONS")),
      postiz_publication_enabled: postizEnabled(),
      postiz_integration_platforms: (() => { try { return Object.keys(parsePostizIntegrations(env("POSTIZ_INTEGRATIONS"))); } catch { return []; } })(),
      scheduler_enabled: false,
      storage_bucket: BUCKET
    });
  }
  if (request.method === "POST" && url.pathname === "/v1/shorts/sync") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (env("GENERATOR_ASSEMBLY_READ_ENABLED") !== "true") {
      return json({ error: "Generator assembly intake is disabled until the protected export path is explicitly verified" }, 423);
    }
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
  if (request.method === "POST" && url.pathname === "/v1/telegram/webhook") {
    try { return await telegramWebhook(request); }
    catch (error) { console.error("Telegram webhook failed", safeError(error)); return json({ error: "Webhook processing failed" }, 500); }
  }
  const approvalMatch = /^\/v1\/shorts\/([0-9a-f-]{36})\/request-approval$/.exec(url.pathname);
  if (request.method === "POST" && approvalMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(approvalMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || asset.status !== "received") return json({ error: "Only received assets can be sent for approval" }, 409);
    try {
      const dispatch = await dispatchTelegramApproval(asset);
      if (dispatch.status === "received") return json({ error: "Telegram approval delivery failed", status: "received" }, 502);
      return json({ ok: true, status: dispatch.status, delivery_unknown: Boolean(dispatch.deliveryUnknown) });
    } catch (error) { return json({ error: "Telegram approval dispatch failed" }, 502); }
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
  if (request.method === "GET" && url.pathname === "/v1/postiz/status") {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!env("POSTIZ_API_KEY")) return json({ configured: false, reachable: false, integrations: [] });
    try {
      const connection = await postizRequest("/is-connected");
      if (connection?.connected !== true) {
        return json({ configured: true, reachable: true, connected: false, integrations: [] }, 503);
      }
      const configured = parsePostizIntegrations(env("POSTIZ_INTEGRATIONS"));
      const remote = await postizRequest("/integrations");
      const integrations = summarizePostizIntegrations(configured, remote);
      return json({
        configured: true,
        reachable: true,
        connected: true,
        integrations,
        allConfiguredChannelsConnected: integrations.length > 0 && integrations.every((item) => item.connected && !item.disabled)
      });
    } catch (error) {
      return json({ configured: true, reachable: false, error: safeError(error) }, 502);
    }
  }
  const postizReconcileMatch = new RegExp("^/v1/shorts/([0-9a-f-]{36})/reconcile-postiz$").exec(url.pathname);
  if (request.method === "POST" && postizReconcileMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(postizReconcileMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || (asset.status !== "approved" && asset.status !== "needs_reconciliation") || !approvalMatchesAsset(asset)) {
      return json({ error: "Asset approval is missing or no longer matches the current MP4 and metadata" }, 409);
    }
    try { return json({ ok: true, ...(await reconcilePostizAsset(asset)) }); }
    catch (error) { return json({ error: safeError(error) }, 502); }
  }
  const postizPublishMatch = new RegExp("^/v1/shorts/([0-9a-f-]{36})/publish-postiz$").exec(url.pathname);
  if (request.method === "POST" && postizPublishMatch) {
    if (!authorized(request)) return json({ error: "Unauthorized" }, 401);
    if (!postizEnabled()) return json({ error: "Postiz publication is disabled by the independent safety switches" }, 423);
    const rows = await publisherDb("shorts_assets?select=*&id=eq." + encodeURIComponent(postizPublishMatch[1]) + "&limit=1");
    const asset = rows?.[0];
    if (!asset || asset.status !== "approved" || !approvalMatchesAsset(asset)) {
      return json({ error: "Asset approval is missing or no longer matches the current MP4 and metadata" }, 409);
    }
    try { return json({ ok: true, ...(await publishApprovedAssetToPostiz(asset)) }); }
    catch (error) { return json({ error: safeError(error) }, 502); }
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
