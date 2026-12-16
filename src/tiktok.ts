import { providerJson, trustedUploadSessionUrl } from "./providerHttp.ts";

const API = "https://open.tiktokapis.com/v2";
const CHUNK_BYTES = 10 * 1024 * 1024;

type TikTokEnvelope<T> = {
  data?: T;
  error?: { code?: string; message?: string; log_id?: string };
};

export type TikTokCreatorInfo = {
  creator_username: string;
  creator_nickname: string;
  privacy_level_options: string[];
  comment_disabled: boolean;
  duet_disabled: boolean;
  stitch_disabled: boolean;
  max_video_post_duration_sec: number;
};

export type TikTokDirectPostResult =
  | { status: "uploaded"; publishId: string }
  | { status: "needs_reconciliation"; publishId: string; reason: string };

function accessToken(): string {
  const token = (process.env.TIKTOK_ACCESS_TOKEN || "").trim();
  if (!token) throw new Error("TikTok user access token is not configured");
  return token;
}

function assertOk<T>(body: TikTokEnvelope<T>): T {
  if (!body || body.error?.code !== "ok" || !body.data) {
    throw new Error("TikTok API rejected the request: " + String(body?.error?.code || "invalid_response"));
  }
  return body.data;
}

function caption(meta: { caption: string; hashtags: string[] }): string {
  const value = [meta.caption.trim(), meta.hashtags.join(" ")].filter(Boolean).join("\n\n");
  if (!value || value.length > 2200) throw new Error("TikTok caption is invalid or exceeds 2,200 characters");
  return value;
}

/** Creator information is fetched immediately before every direct-post consent flow. */
export async function queryTikTokCreatorInfo(): Promise<TikTokCreatorInfo> {
  const body = await providerJson<TikTokEnvelope<TikTokCreatorInfo>>(fetch, API + "/post/publish/creator_info/query/", {
    method: "POST",
    headers: { Authorization: "Bearer " + accessToken(), "Content-Type": "application/json; charset=UTF-8" },
    body: "{}",
    operation: "read"
  });
  const data = assertOk(body);
  if (!Array.isArray(data.privacy_level_options) || !data.privacy_level_options.includes("SELF_ONLY")) {
    throw new Error("TikTok creator account does not offer the required private-only privacy level");
  }
  return data;
}

/**
 * Private-only Direct Post. Requires explicit consent tied to a fresh creator-info
 * response; this adapter is not wired to the RF24 runtime or any scheduler.
 */
export async function startTikTokPrivateDirectPost(
  meta: { caption: string; hashtags: string[] },
  video: Blob,
  consent: { explicitlyConfirmed: boolean; creatorUsername: string; privacyLevel: "SELF_ONLY" },
  hooks: { onSessionCreated?: (session: { publishId: string; uploadUrl: string }) => Promise<void> } = {}
): Promise<TikTokDirectPostResult> {
  if (!consent.explicitlyConfirmed) throw new Error("TikTok Direct Post requires explicit per-post user consent");
  if (!(video instanceof Blob) || video.size < 1024 || video.size > 100 * 1024 * 1024) {
    throw new Error("TikTok MP4 size is invalid");
  }
  const creator = await queryTikTokCreatorInfo();
  if (creator.creator_username !== consent.creatorUsername || consent.privacyLevel !== "SELF_ONLY") {
    throw new Error("TikTok creator identity or privacy consent changed; request fresh confirmation");
  }

  const totalChunkCount = Math.max(1, Math.ceil(video.size / CHUNK_BYTES));
  const chunkSize = Math.ceil(video.size / totalChunkCount);
  const initBody = await providerJson<TikTokEnvelope<{ publish_id?: string; upload_url?: string }>>(
    fetch,
    API + "/post/publish/video/init/",
    {
      method: "POST",
      headers: { Authorization: "Bearer " + accessToken(), "Content-Type": "application/json; charset=UTF-8" },
      body: JSON.stringify({
        post_info: {
          title: caption(meta),
          privacy_level: "SELF_ONLY",
          disable_duet: true,
          disable_comment: true,
          disable_stitch: true
        },
        source_info: {
          source: "FILE_UPLOAD",
          video_size: video.size,
          chunk_size: chunkSize,
          total_chunk_count: totalChunkCount
        }
      }),
      operation: "publish"
    },
    20_000
  );
  const initialized = assertOk(initBody);
  if (!initialized.publish_id || !initialized.upload_url) {
    throw new Error("TikTok did not return a publish ID and upload URL");
  }
  const uploadUrl = trustedUploadSessionUrl("tiktok", initialized.upload_url);
  // Persist the signed URL encrypted before any media bytes are sent.
  await hooks.onSessionCreated?.({ publishId: initialized.publish_id, uploadUrl });
  const uploaded = await uploadTikTokVideoChunks(uploadUrl, video);
  return uploaded.status === "uploaded"
    ? { status: "uploaded", publishId: initialized.publish_id }
    : { status: "needs_reconciliation", publishId: initialized.publish_id, reason: uploaded.reason };
}


export async function uploadTikTokVideoChunks(
  uploadUrlValue: string,
  video: Blob,
  startOffset = 0
): Promise<{ status: "uploaded" } | { status: "needs_reconciliation"; reason: string }> {
  if (!(video instanceof Blob) || video.size < 1024 || video.size > 100 * 1024 * 1024) {
    throw new Error("TikTok MP4 size is invalid");
  }
  if (!Number.isSafeInteger(startOffset) || startOffset < 0 || startOffset > video.size) {
    throw new Error("TikTok resume offset is invalid");
  }
  const uploadUrl = trustedUploadSessionUrl("tiktok", uploadUrlValue);
  const totalChunkCount = Math.max(1, Math.ceil(video.size / CHUNK_BYTES));
  const chunkSize = Math.ceil(video.size / totalChunkCount);
  if (startOffset !== video.size && startOffset % chunkSize !== 0) {
    return { status: "needs_reconciliation", reason: "TikTok reported a non-aligned upload offset; manual reconciliation is required" };
  }
  let offset = startOffset;
  try {
    while (offset < video.size) {
      const length = Math.min(chunkSize, video.size - offset);
      const chunk = video.slice(offset, offset + length, "video/mp4");
      const end = offset + length - 1;
      const response = await fetch(uploadUrl, {
        method: "PUT",
        headers: {
          "Content-Type": "video/mp4",
          "Content-Length": String(length),
          "Content-Range": "bytes " + offset + "-" + end + "/" + video.size
        },
        body: chunk,
        signal: AbortSignal.timeout(120_000)
      });
      const finalChunk = end === video.size - 1;
      if ((!finalChunk && response.status !== 206) || (finalChunk && response.status !== 201)) {
        return { status: "needs_reconciliation", reason: "TikTok chunk upload returned HTTP " + response.status + "; query status before retrying" };
      }
      offset += length;
    }
  } catch {
    return { status: "needs_reconciliation", reason: "TikTok upload transport outcome is unknown; query status before retrying" };
  }
  return { status: "uploaded" };
}

export type TikTokPublishStatus = {
  status: "PROCESSING_UPLOAD" | "PROCESSING_DOWNLOAD" | "SEND_TO_USER_INBOX" | "PUBLISH_COMPLETE" | "FAILED";
  failReason: string | null;
  uploadedBytes: number | null;
  postIds: string[];
};

/** Single bounded status read; callers enforce a persisted polling budget and cadence. */
export async function fetchTikTokPublishStatus(publishId: string): Promise<TikTokPublishStatus> {
  if (!publishId || publishId.length > 64) throw new Error("TikTok publish ID is invalid");
  const body = await providerJson<TikTokEnvelope<{
    status?: string;
    fail_reason?: string;
    uploaded_bytes?: number;
    publicaly_available_post_id?: Array<string | number>;
  }>>(fetch, API + "/post/publish/status/fetch/", {
    method: "POST",
    headers: { Authorization: "Bearer " + accessToken(), "Content-Type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ publish_id: publishId }),
    operation: "read"
  });
  const data = assertOk(body);
  const statuses = ["PROCESSING_UPLOAD", "PROCESSING_DOWNLOAD", "SEND_TO_USER_INBOX", "PUBLISH_COMPLETE", "FAILED"];
  if (!data.status || !statuses.includes(data.status)) throw new Error("TikTok returned an unsupported publish status");
  return {
    status: data.status as TikTokPublishStatus["status"],
    failReason: data.fail_reason || null,
    uploadedBytes: Number.isSafeInteger(data.uploaded_bytes) ? Number(data.uploaded_bytes) : null,
    postIds: Array.isArray(data.publicaly_available_post_id) ? data.publicaly_available_post_id.map(String) : []
  };
}
