import { providerJson } from "./providerHttp.ts";

type MetaEnvelope = { id?: string; status_code?: string; status?: string; error?: { message?: string; code?: number } };
const GRAPH_VERSION = (process.env.INSTAGRAM_GRAPH_API_VERSION || "v25.0").trim();

function config() {
  const token = (process.env.INSTAGRAM_ACCESS_TOKEN || "").trim();
  const userId = (process.env.INSTAGRAM_USER_ID || "").trim();
  if (!token || !userId || !/^\\d+$/.test(userId)) throw new Error("Instagram Graph API configuration is incomplete");
  return { token, userId };
}

function publicVideoUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("Instagram media URL is invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) {
    throw new Error("Instagram media URL must be HTTPS without credentials, port or fragment");
  }
  const allowedHosts = (process.env.INSTAGRAM_MEDIA_HOSTS || "").split(",").map((host) => host.trim().toLowerCase()).filter(Boolean);
  if (!allowedHosts.includes(url.hostname.toLowerCase())) {
    throw new Error("Instagram media URL host is not in the server allowlist");
  }
  return url.href;
}

function assertMeta<T extends MetaEnvelope>(body: T): T {
  if (!body || body.error) throw new Error("Instagram Graph API rejected the request");
  return body;
}

export type InstagramContainerState =
  | { status: "FINISHED" | "PUBLISHED"; containerId: string }
  | { status: "IN_PROGRESS" | "PENDING" | "ERROR" | "EXPIRED"; containerId: string; detail: string };

/**
 * Creates an Instagram Reels container. Requires explicit per-post consent and
 * a short-lived HTTPS media URL on a server-configured allowlisted host.
 * This helper is not wired to the RF24 runtime or scheduler.
 */
export async function createInstagramReelContainer(input: {
  videoUrl: string;
  caption: string;
  explicitlyConfirmed: boolean;
}): Promise<{ containerId: string }> {
  if (!input.explicitlyConfirmed) throw new Error("Instagram publishing requires explicit per-post user consent");
  if (!input.caption.trim() || input.caption.length > 2200) throw new Error("Instagram Reel caption is invalid");
  const { token, userId } = config();
  const mediaUrl = publicVideoUrl(input.videoUrl);
  const form = new URLSearchParams({
    media_type: "REELS",
    video_url: mediaUrl,
    caption: input.caption,
    share_to_feed: "false",
    access_token: token
  });
  const result = assertMeta(await providerJson<MetaEnvelope>(
    fetch,
    "https://graph.facebook.com/" + GRAPH_VERSION + "/" + userId + "/media",
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form, operation: "publish" },
    20_000
  ));
  if (!result.id) throw new Error("Instagram did not return a Reel container ID");
  return { containerId: result.id };
}

export async function getInstagramReelContainerStatus(containerId: string): Promise<InstagramContainerState> {
  if (!containerId || !/^[A-Za-z0-9_-]{1,128}$/.test(containerId)) throw new Error("Instagram container ID is invalid");
  const { token } = config();
  const url = new URL("https://graph.facebook.com/" + GRAPH_VERSION + "/" + containerId);
  url.searchParams.set("fields", "status_code,status");
  url.searchParams.set("access_token", token);
  const result = assertMeta(await providerJson<MetaEnvelope>(
    fetch, url, { method: "GET", operation: "read" }, 15_000
  ));
  const status = result.status_code;
  if (status === "FINISHED" || status === "PUBLISHED") return { status, containerId };
  if (status === "IN_PROGRESS" || status === "PENDING" || status === "ERROR" || status === "EXPIRED") {
    return { status, containerId, detail: String(result.status || status) };
  }
  throw new Error("Instagram returned an unsupported container status");
}

/** Publish is a separate side effect and must only be called after FINISHED is verified. */
export async function publishFinishedInstagramReel(input: {
  containerId: string;
  explicitlyConfirmed: boolean;
}): Promise<{ mediaId: string }> {
  if (!input.explicitlyConfirmed) throw new Error("Instagram publishing requires explicit per-post user consent");
  const state = await getInstagramReelContainerStatus(input.containerId);
  if (state.status !== "FINISHED") throw new Error("Instagram Reel container is not FINISHED");
  const { token, userId } = config();
  const form = new URLSearchParams({ creation_id: input.containerId, access_token: token });
  const result = assertMeta(await providerJson<MetaEnvelope>(
    fetch,
    "https://graph.facebook.com/" + GRAPH_VERSION + "/" + userId + "/media_publish",
    { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: form, operation: "publish" },
    20_000
  ));
  if (!result.id) throw new Error("Instagram did not confirm a published media ID");
  return { mediaId: result.id };
}
