/**
 * Client for the Creator (Remix-Bankier-Flow-Studio-do-Pixabay) Publisher API.
 *
 * Endpoints on the creator:
 *   GET  /api/publisher/status                      (public, no key)
 *   GET  /api/publisher/shorts                      (Bearer PUBLISHER_API_KEY)
 *   GET  /api/publisher/shorts/:jobId/download      (Bearer)
 *   POST /api/publisher/shorts/:jobId/ack           (Bearer)
 *
 * Configuration (publisher side):
 *   CREATOR_BASE_URL       e.g. https://<creator>.up.railway.app
 *                          (or the railway.internal URL when both services
 *                          share a Railway project/private network)
 *   CREATOR_PUBLISHER_KEY  must match PUBLISHER_API_KEY on the creator
 *
 * Fail-closed: without base URL or key every authenticated call throws
 * CREATOR_NOT_CONFIGURED instead of silently talking to the wrong host.
 */

export type CreatorPublisherConfig = {
  baseUrl: string;
  apiKey: string;
};

export type CreatorShort = {
  jobId: string;
  title: string | null;
  availableOnDisk: boolean;
  downloadUrl: string | null;
  driveUrl: string | null;
  durationSec: number | null;
  published: { publishedAt: string; platform?: string; publishedUrl?: string } | null;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

export type CreatorPublisherList = {
  ok: boolean;
  count: number;
  includePublished: boolean;
  shorts: CreatorShort[];
};

export type CreatorDownload = {
  jobId: string;
  filename: string;
  bytes: ArrayBuffer;
  contentType: string;
};

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export function resolveCreatorPublisherConfig(
  env: Record<string, string | undefined> = process.env,
): CreatorPublisherConfig {
  return {
    baseUrl: (env.CREATOR_BASE_URL || "").trim().replace(/\/+$/, ""),
    apiKey: (env.CREATOR_PUBLISHER_KEY || "").trim(),
  };
}

export function isCreatorPublisherConfigured(config: CreatorPublisherConfig): boolean {
  return Boolean(config.baseUrl && config.apiKey);
}

function requireConfig(config: CreatorPublisherConfig): void {
  if (!config.baseUrl) throw new Error("CREATOR_NOT_CONFIGURED: CREATOR_BASE_URL is not set");
  if (!config.apiKey) throw new Error("CREATOR_NOT_CONFIGURED: CREATOR_PUBLISHER_KEY is not set");
}

function authHeaders(config: CreatorPublisherConfig): Record<string, string> {
  return { Authorization: `Bearer ${config.apiKey}` };
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const text = await res.text();
    return text ? text.slice(0, 300) : "";
  } catch {
    return "";
  }
}

export async function getCreatorPublisherStatus(
  config: CreatorPublisherConfig,
  fetchFn: FetchFn = fetch,
): Promise<Record<string, unknown>> {
  if (!config.baseUrl) throw new Error("CREATOR_NOT_CONFIGURED: CREATOR_BASE_URL is not set");
  const res = await fetchFn(`${config.baseUrl}/api/publisher/status`);
  if (!res.ok) {
    throw new Error(`Creator publisher status failed: HTTP ${res.status} ${await readErrorBody(res)}`.trim());
  }
  return (await res.json()) as Record<string, unknown>;
}

export async function listCreatorShorts(
  config: CreatorPublisherConfig,
  options: { includePublished?: boolean } = {},
  fetchFn: FetchFn = fetch,
): Promise<CreatorPublisherList> {
  requireConfig(config);
  const query = options.includePublished ? "?includePublished=1" : "";
  const res = await fetchFn(`${config.baseUrl}/api/publisher/shorts${query}`, {
    headers: authHeaders(config),
  });
  if (!res.ok) {
    throw new Error(`Creator publisher list failed: HTTP ${res.status} ${await readErrorBody(res)}`.trim());
  }
  return (await res.json()) as CreatorPublisherList;
}

export async function downloadCreatorShort(
  config: CreatorPublisherConfig,
  jobId: string,
  fetchFn: FetchFn = fetch,
): Promise<CreatorDownload> {
  requireConfig(config);
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(jobId)) {
    throw new Error(`Invalid creator jobId: ${jobId}`);
  }
  const res = await fetchFn(
    `${config.baseUrl}/api/publisher/shorts/${encodeURIComponent(jobId)}/download`,
    { headers: authHeaders(config) },
  );
  if (!res.ok) {
    throw new Error(`Creator download failed for ${jobId}: HTTP ${res.status} ${await readErrorBody(res)}`.trim());
  }
  const disposition = res.headers.get("content-disposition") || "";
  const match = disposition.match(/filename="?([^";]+)"?/i);
  return {
    jobId,
    filename: match?.[1] || `${jobId}.mp4`,
    bytes: await res.arrayBuffer(),
    contentType: res.headers.get("content-type") || "video/mp4",
  };
}

export async function ackCreatorShort(
  config: CreatorPublisherConfig,
  jobId: string,
  ack: { platform?: string; publishedUrl?: string; notes?: string },
  fetchFn: FetchFn = fetch,
): Promise<Record<string, unknown>> {
  requireConfig(config);
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(jobId)) {
    throw new Error(`Invalid creator jobId: ${jobId}`);
  }
  const res = await fetchFn(
    `${config.baseUrl}/api/publisher/shorts/${encodeURIComponent(jobId)}/ack`,
    {
      method: "POST",
      headers: { ...authHeaders(config), "Content-Type": "application/json" },
      body: JSON.stringify(ack),
    },
  );
  if (!res.ok) {
    throw new Error(`Creator ack failed for ${jobId}: HTTP ${res.status} ${await readErrorBody(res)}`.trim());
  }
  return (await res.json()) as Record<string, unknown>;
}
