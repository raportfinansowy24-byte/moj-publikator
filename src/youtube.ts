const env = (key: string) => (process.env[key] || "").trim();
const YOUTUBE_UPLOAD_SCOPE = "https://www.googleapis.com/auth/youtube.upload";
const YOUTUBE_UPLOAD_HOSTS = new Set(["www.googleapis.com", "youtube.googleapis.com"]);

export type YouTubeSocialMeta = {
  title: string;
  caption: string;
  hashtags: string[];
};

export type YouTubeUploadSession = {
  sessionUri: string;
  privacyStatus: "private";
};

export type YouTubeUploadResult =
  | { status: "uploaded"; videoId: string; privacyStatus: "private" }
  | { status: "needs_reconciliation"; reason: string };

function config() {
  const clientId = env("YOUTUBE_CLIENT_ID");
  const clientSecret = env("YOUTUBE_CLIENT_SECRET");
  const refreshToken = env("YOUTUBE_REFRESH_TOKEN");
  if (!clientId || !clientSecret || !refreshToken) {
    throw new Error("YouTube OAuth configuration is incomplete");
  }
  return { clientId, clientSecret, refreshToken };
}

async function accessToken(): Promise<string> {
  const credentials = config();
  const body = new URLSearchParams({
    client_id: credentials.clientId,
    client_secret: credentials.clientSecret,
    refresh_token: credentials.refreshToken,
    grant_type: "refresh_token"
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20_000)
  });
  const result = await response.json() as { access_token?: string };
  if (!response.ok || !result.access_token) {
    throw new Error("YouTube OAuth refresh failed (" + response.status + ")");
  }
  return result.access_token;
}

function validateMetadata(metadata: YouTubeSocialMeta): void {
  if (!metadata || typeof metadata.title !== "string" || !metadata.title.trim()
    || metadata.title.trim().length > 100
    || typeof metadata.caption !== "string" || !metadata.caption.trim()
    || !Array.isArray(metadata.hashtags)
    || !metadata.hashtags.every((tag) => typeof tag === "string")) {
    throw new Error("Existing YouTube social metadata is invalid");
  }
}

function validateVideo(video: Blob): void {
  if (!(video instanceof Blob) || video.size < 1024 || video.size > 100 * 1024 * 1024) {
    throw new Error("YouTube upload MP4 size is invalid");
  }
}

export async function startYouTubeResumableUpload(
  metadata: YouTubeSocialMeta,
  video: Blob
): Promise<YouTubeUploadSession> {
  validateMetadata(metadata);
  validateVideo(video);
  const token = await accessToken();
  const description = [metadata.caption.trim(), metadata.hashtags.join(" ")].filter(Boolean).join("\n\n");
  const body = {
    snippet: { title: metadata.title.trim(), description },
    // Never inherit YouTube's public default. This adapter is private-only.
    status: { privacyStatus: "private", selfDeclaredMadeForKids: false }
  };
  const url = new URL("https://www.googleapis.com/upload/youtube/v3/videos");
  url.searchParams.set("uploadType", "resumable");
  url.searchParams.set("part", "snippet,status");
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(video.size),
      "X-Upload-Content-Type": "video/mp4"
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000)
  });
  if (!response.ok) throw new Error("YouTube resumable session initialization failed (" + response.status + ")");
  const location = response.headers.get("location");
  if (!location) throw new Error("YouTube did not return a resumable session URI");
  const session = new URL(location);
  if (session.protocol !== "https:" || !YOUTUBE_UPLOAD_HOSTS.has(session.hostname)
    || !session.pathname.startsWith("/upload/youtube/v3/videos")) {
    throw new Error("YouTube returned an untrusted resumable session URI");
  }
  return { sessionUri: session.toString(), privacyStatus: "private" };
}

export async function uploadYouTubeResumableVideo(
  sessionUri: string,
  video: Blob
): Promise<YouTubeUploadResult> {
  validateVideo(video);
  const session = new URL(sessionUri);
  if (session.protocol !== "https:" || !YOUTUBE_UPLOAD_HOSTS.has(session.hostname)
    || !session.pathname.startsWith("/upload/youtube/v3/videos")) {
    throw new Error("Untrusted YouTube resumable session URI");
  }
  const token = await accessToken();
  let response: Response;
  try {
    response = await fetch(session, {
      method: "PUT",
      headers: { Authorization: "Bearer " + token, "Content-Type": "video/mp4" },
      body: video,
      signal: AbortSignal.timeout(120_000)
    });
  } catch {
    return { status: "needs_reconciliation", reason: "Upload transport outcome is unknown; reconcile the resumable session before retrying" };
  }
  if (response.status === 201) {
    const result = await response.json() as { id?: string; status?: { privacyStatus?: string } };
    if (!result.id || result.status?.privacyStatus !== "private") {
      return { status: "needs_reconciliation", reason: "YouTube upload response lacks a verified private video ID" };
    }
    return { status: "uploaded", videoId: result.id, privacyStatus: "private" };
  }
  if (response.status === 308 || response.status >= 500) {
    return { status: "needs_reconciliation", reason: "YouTube resumable upload is incomplete or transient; query session status before resuming" };
  }
  throw new Error("YouTube video upload failed (" + response.status + ")");
}
