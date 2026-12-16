const env = (key: string) => (process.env[key] || "").trim();

export type DriveArchiveResult = {
  fileId: string;
  metadataFileId: string;
  name: string;
  webViewLink: string | null;
  checksumSha256: string;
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
  const body = new URLSearchParams({ client_id: clientId, client_secret: clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body, signal: AbortSignal.timeout(20_000)
  });
  const result = await response.json() as { access_token?: string; expires_in?: number };
  if (!response.ok || !result.access_token) throw new Error("Google Drive OAuth refresh failed (" + response.status + ")");
  cachedToken = { value: result.access_token, expiresAt: Date.now() + Math.max(60, Number(result.expires_in || 3600)) * 1000 };
  return cachedToken.value;
}

function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

type DriveFile = { id: string; name: string; webViewLink?: string; appProperties?: Record<string, string> };

async function findDriveFile(token: string, folderId: string, jobId: string, type: "video" | "metadata"): Promise<DriveFile | null> {
  const typeFilter = type === "video" ? "mimeType = 'video/mp4'" : "mimeType = 'application/json'";
  const extra = type === "metadata" ? " and appProperties has { key='rf24ArchiveType' and value='metadata' }" : "";
  const q = "trashed = false and " + typeFilter + " and '" + escapeDriveQuery(folderId) + "' in parents and appProperties has { key='rf24JobId' and value='" + escapeDriveQuery(jobId) + "' }" + extra;
  const response = await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(q) + "&fields=files(id,name,webViewLink,appProperties)&pageSize=100", {
    headers: { Authorization: "Bearer " + token }, signal: AbortSignal.timeout(20_000)
  });
  if (!response.ok) throw new Error("Google Drive " + type + " lookup failed (" + response.status + ")");
  const result = await response.json() as { files?: DriveFile[] };
  const files = result.files || [];
  if (files.length > 1) throw new Error("Google Drive archive conflict: multiple " + type + " files exist for source job " + jobId);
  return files[0] || null;
}

async function uploadMultipart(token: string, metadata: Record<string, unknown>, mimeType: string, bytes: Uint8Array, timeoutMs: number): Promise<{ id?: string; name?: string; webViewLink?: string }> {
  const boundary = "rf24_" + crypto.randomUUID().replace(/-/g, "");
  const prefix = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(metadata) + "\r\n--" + boundary + "\r\nContent-Type: " + mimeType + "\r\n\r\n";
  const suffix = "\r\n--" + boundary + "--";
  const encoder = new TextEncoder();
  const first = encoder.encode(prefix), last = encoder.encode(suffix);
  const body = new Uint8Array(first.length + bytes.length + last.length);
  body.set(first, 0); body.set(bytes, first.length); body.set(last, first.length + bytes.length);
  const response = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,webViewLink", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "multipart/related; boundary=" + boundary },
    body, signal: AbortSignal.timeout(timeoutMs)
  });
  const created = await response.json() as { id?: string; name?: string; webViewLink?: string };
  if (!response.ok || !created.id) throw new Error("Google Drive " + mimeType + " upload failed (" + response.status + ")");
  return created;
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
  const videoBytes = new Uint8Array(await input.video.arrayBuffer());
  const digest = await crypto.subtle.digest("SHA-256", videoBytes);
  const checksumSha256 = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
  let videoFile = await findDriveFile(token, folderId, input.jobId, "video");
  let metadataFile = await findDriveFile(token, folderId, input.jobId, "metadata");
  const alreadyArchived = Boolean(videoFile && metadataFile);

  if (videoFile?.appProperties?.rf24Sha256 && videoFile.appProperties.rf24Sha256 !== checksumSha256) {
    throw new Error("Google Drive archive conflict: existing MP4 checksum differs for source job " + input.jobId);
  }
  if (!videoFile) {
    const created = await uploadMultipart(token, {
      name: input.filename, parents: [folderId], mimeType: "video/mp4",
      appProperties: { rf24JobId: input.jobId, rf24ArchiveVersion: "2", rf24Sha256: checksumSha256 },
      description: "RaportFinansowy24 Shorts archive. Original source MP4; checksum SHA-256 is recorded in appProperties."
    }, "video/mp4", videoBytes, 180_000);
    videoFile = { id: created.id!, name: created.name || input.filename, webViewLink: created.webViewLink };
  }

  // Repair a partial archive: a previous attempt may have uploaded the MP4 but failed before its JSON sidecar.
  if (!metadataFile) {
    const metadataName = input.filename.replace(/\.mp4$/i, ".metadata.json");
    const sidecar = new TextEncoder().encode(JSON.stringify({
      jobId: input.jobId, sourceFilename: input.filename, checksumSha256, metadata: input.metadata
    }, null, 2));
    const created = await uploadMultipart(token, {
      name: metadataName, parents: [folderId], mimeType: "application/json",
      appProperties: { rf24JobId: input.jobId, rf24ArchiveType: "metadata", rf24ArchiveVersion: "2", rf24Sha256: checksumSha256 }
    }, "application/json", sidecar, 30_000);
    metadataFile = { id: created.id!, name: created.name || metadataName };
  }

  return {
    fileId: videoFile.id, metadataFileId: metadataFile.id, name: videoFile.name,
    webViewLink: videoFile.webViewLink || null, checksumSha256, alreadyArchived
  };
}
