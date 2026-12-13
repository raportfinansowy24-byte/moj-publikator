const env = (key: string) => (process.env[key] || "").trim();

export type DriveArchiveResult = {
  fileId: string;
  name: string;
  webViewLink: string | null;
  alreadyArchived: boolean;
};

let cachedToken: { value: string; expiresAt: number } | null = null;

function requiredDriveConfig() {
  const clientId = env("GOOGLE_DRIVE_CLIENT_ID");
  const clientSecret = env("GOOGLE_DRIVE_CLIENT_SECRET");
  const refreshToken = env("GOOGLE_DRIVE_REFRESH_TOKEN");
  const folderId = env("GOOGLE_DRIVE_FOLDER_ID");
  if (!clientId || !clientSecret || !refreshToken || !folderId) {
    throw new Error("Google Drive OAuth or folder configuration is incomplete");
  }
  return { clientId, clientSecret, refreshToken, folderId };
}

async function accessToken(): Promise<string> {
  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return cachedToken.value;
  const { clientId, clientSecret, refreshToken } = requiredDriveConfig();
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: "refresh_token"
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20_000)
  });
  const result = await response.json() as { access_token?: string; expires_in?: number };
  if (!response.ok || !result.access_token) throw new Error("Google Drive OAuth refresh failed (" + response.status + ")");
  cachedToken = { value: result.access_token, expiresAt: Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000 };
  return cachedToken.value;
}

function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

export async function archiveShortToGoogleDrive(input: {
  jobId: string;
  filename: string;
  video: Blob;
  metadata: Record<string, unknown>;
}): Promise<DriveArchiveResult> {
  const { folderId } = requiredDriveConfig();
  if (!input.jobId || !/^[a-zA-Z0-9._-]+$/.test(input.jobId)) throw new Error("Invalid source job ID");
  if (!input.filename.toLowerCase().endsWith(".mp4") || input.video.size < 1024) throw new Error("Invalid MP4 archive input");

  const token = await accessToken();
  const q = "trashed = false and mimeType = 'video/mp4' and '" + escapeDriveQuery(folderId) + "' in parents and appProperties has { key='rf24JobId' and value='" + escapeDriveQuery(input.jobId) + "' }";
  const lookup = await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(q) + "&fields=files(id,name,webViewLink)&pageSize=1", {
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(20_000)
  });
  if (!lookup.ok) throw new Error("Google Drive archive lookup failed (" + lookup.status + ")");
  const existing = await lookup.json() as { files?: Array<{ id: string; name: string; webViewLink?: string }> };
  if (existing.files?.[0]) {
    const file = existing.files[0];
    return { fileId: file.id, name: file.name, webViewLink: file.webViewLink || null, alreadyArchived: true };
  }

  const boundary = "rf24_" + crypto.randomUUID().replace(/-/g, "");
  const metadata = {
    name: input.filename,
    parents: [folderId],
    mimeType: "video/mp4",
    appProperties: { rf24JobId: input.jobId, rf24ArchiveVersion: "1" },
    description: "RaportFinansowy24 Shorts archive. Original generator metadata is stored in appProperties and accompanying JSON metadata file."
  };
  const metadataPart = JSON.stringify(metadata);
  const prefix = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + metadataPart + "\r\n--" + boundary + "\r\nContent-Type: video/mp4\r\n\r\n";
  const suffix = "\r\n--" + boundary + "--";
  const videoBytes = new Uint8Array(await input.video.arrayBuffer());
  const bodyBytes = new Uint8Array(new TextEncoder().encode(prefix).length + videoBytes.length + new TextEncoder().encode(suffix).length);
  let offset = 0;
  const first = new TextEncoder().encode(prefix);
  const last = new TextEncoder().encode(suffix);
  bodyBytes.set(first, offset); offset += first.length;
  bodyBytes.set(videoBytes, offset); offset += videoBytes.length;
  bodyBytes.set(last, offset);
  const upload = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary },
    body: bodyBytes,
    signal: AbortSignal.timeout(180_000)
  });
  const created = await upload.json() as { id?: string; name?: string; webViewLink?: string };
  if (!upload.ok || !created.id) throw new Error("Google Drive MP4 upload failed (" + upload.status + ")");

  const metadataName = input.filename.replace(/\.mp4$/i, ".metadata.json");
  const metadataBody = new Blob([JSON.stringify({ jobId: input.jobId, sourceFilename: input.filename, metadata: input.metadata }, null, 2)], { type: "application/json" });
  const metadataBoundary = "rf24meta_" + crypto.randomUUID().replace(/-/g, "");
  const metadataPrefix = "--" + metadataBoundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify({ name: metadataName, parents: [folderId], mimeType: "application/json", appProperties: { rf24JobId: input.jobId, rf24ArchiveType: "metadata" } }) + "\r\n--" + metadataBoundary + "\r\nContent-Type: application/json\r\n\r\n";
  const metadataSuffix = "\r\n--" + metadataBoundary + "--";
  const metadataBytes = new Uint8Array(await metadataBody.arrayBuffer());
  const metaPrefixBytes = new TextEncoder().encode(metadataPrefix);
  const metaSuffixBytes = new TextEncoder().encode(metadataSuffix);
  const multipart = new Uint8Array(metaPrefixBytes.length + metadataBytes.length + metaSuffixBytes.length);
  multipart.set(metaPrefixBytes, 0); multipart.set(metadataBytes, metaPrefixBytes.length); multipart.set(metaSuffixBytes, metaPrefixBytes.length + metadataBytes.length);
  const metaUpload = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + metadataBoundary },
    body: multipart,
    signal: AbortSignal.timeout(30_000)
  });
  if (!metaUpload.ok) throw new Error("Google Drive metadata sidecar upload failed (" + metaUpload.status + "); MP4 file ID " + created.id + " requires reconciliation");
  return { fileId: created.id, name: created.name || input.filename, webViewLink: created.webViewLink || null, alreadyArchived: false };
}
