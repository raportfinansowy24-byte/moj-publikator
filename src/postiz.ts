export type PostizPlatform = "youtube" | "tiktok" | "instagram";

export type ExistingSocialMeta = {
  tiktok: { caption: string; hashtags: string[] };
  youtubeShorts: { title: string; caption: string; hashtags: string[] };
  instagramReels: { caption: string; hashtags: string[] };
};

export type PostizMedia = { id: string; path: string };

export type PostizIntegrationMap = Partial<Record<PostizPlatform, string>>;

const allowedTikTokPrivacy = new Set([
  "SELF_ONLY",
  "PUBLIC_TO_EVERYONE",
  "FOLLOWER_OF_CREATOR",
  "MUTUAL_FOLLOW_FRIENDS"
]);

function cleanHashtags(values: string[]): string {
  return values.map((value) => value.trim()).filter(Boolean)
    .map((value) => value.startsWith("#") ? value : "#" + value).join(" ");
}

function captionWithTags(caption: string, hashtags: string[]): string {
  return [caption.trim(), cleanHashtags(hashtags)].filter(Boolean).join("\n\n");
}

export function parsePostizIntegrations(raw: string): PostizIntegrationMap {
  if (!raw.trim()) throw new Error("POSTIZ_INTEGRATIONS is not configured");
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error("POSTIZ_INTEGRATIONS must be a JSON object"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("POSTIZ_INTEGRATIONS must be a JSON object");
  }
  const input = value as Record<string, unknown>;
  const result: PostizIntegrationMap = {};
  for (const platform of ["youtube", "tiktok", "instagram"] as const) {
    const id = input[platform];
    if (id === undefined || id === null || id === "") continue;
    if (typeof id !== "string" || id.trim() !== id || id.length > 200) {
      throw new Error("POSTIZ_INTEGRATIONS contains an invalid " + platform + " integration ID");
    }
    result[platform] = id;
  }
  for (const key of Object.keys(input)) {
    if (!["youtube", "tiktok", "instagram"].includes(key)) {
      throw new Error("POSTIZ_INTEGRATIONS contains an unsupported platform key");
    }
  }
  if (!Object.keys(result).length) throw new Error("POSTIZ_INTEGRATIONS has no supported platform IDs");
  return result;
}

export function normalizePostizBaseUrl(value: string, production = true): string {
  const raw = value.trim() || "https://api.postiz.com/public/v1";
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error("POSTIZ_API_URL is invalid"); }
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && !production))
    || url.username || url.password || url.search || url.hash) {
    throw new Error("POSTIZ_API_URL must be a secure HTTPS base URL without credentials, query or fragment");
  }
  let path = url.pathname.replace(/\/+$/, "");
  if (!path.endsWith("/public/v1")) path += "/public/v1";
  url.pathname = path;
  return url.origin + url.pathname;
}

export function isPostizPublicationEnabled(values: Record<string, string | undefined>): boolean {
  return values.POSTIZ_PUBLICATION_ENABLED === "true"
    && values.POSTIZ_AUTO_PUBLISH === "true"
    && values.SHORTS_PUBLICATION_ARMED === "true";
}

export function buildPostizPayload(input: {
  platform: PostizPlatform;
  integrationId: string;
  media: PostizMedia;
  metadata: ExistingSocialMeta;
  youtubeVisibility?: string;
  tiktokPrivacyLevel?: string;
  instagramType?: string;
  now?: string;
}): Record<string, unknown> {
  const { platform, integrationId, media, metadata } = input;
  if (!integrationId.trim()) throw new Error("Postiz integration ID is required");
  if (!media.id || !media.path) throw new Error("Postiz uploaded media reference is required");
  const mediaUrl = new URL(media.path);
  if (mediaUrl.protocol !== "https:" || mediaUrl.hostname !== "uploads.postiz.com" || !mediaUrl.pathname.toLowerCase().endsWith(".mp4")) {
    throw new Error("Postiz media path must be an HTTPS uploads.postiz.com MP4 URL");
  }
  let content = "";
  let settings: Record<string, unknown>;
  if (platform === "youtube") {
    const item = metadata.youtubeShorts;
    const visibility = input.youtubeVisibility || "private";
    if (!["private", "unlisted", "public"].includes(visibility)) throw new Error("POSTIZ_YOUTUBE_VISIBILITY is invalid");
    if (item.title.trim().length < 2 || item.title.trim().length > 100) throw new Error("YouTube title must contain 2–100 characters");
    content = captionWithTags(item.caption, item.hashtags);
    settings = {
      __type: "youtube",
      title: item.title.trim(),
      type: visibility,
      selfDeclaredMadeForKids: "no",
      tags: item.hashtags.map((tag) => tag.replace(/^#/, "").trim()).filter(Boolean).map((tag) => ({ value: tag, label: tag }))
    };
  } else if (platform === "tiktok") {
    const item = metadata.tiktok;
    const privacy = input.tiktokPrivacyLevel || "SELF_ONLY";
    if (!allowedTikTokPrivacy.has(privacy)) throw new Error("POSTIZ_TIKTOK_PRIVACY_LEVEL is invalid");
    content = captionWithTags(item.caption, item.hashtags);
    settings = {
      __type: "tiktok",
      title: metadata.youtubeShorts.title.slice(0, 90),
      privacy_level: privacy,
      duet: false,
      stitch: false,
      comment: false,
      autoAddMusic: "no",
      brand_content_toggle: false,
      brand_organic_toggle: false,
      content_posting_method: "DIRECT_POST"
    };
  } else {
    const item = metadata.instagramReels;
    const type = input.instagramType || "instagram";
    if (type !== "instagram" && type !== "instagram-standalone") throw new Error("POSTIZ_INSTAGRAM_TYPE is invalid");
    content = captionWithTags(item.caption, item.hashtags);
    settings = { __type: type, post_type: "post", is_trial_reel: false, collaborators: [] };
  }
  return {
    type: "now",
    date: input.now || new Date().toISOString(),
    shortLink: false,
    tags: [],
    posts: [{
      integration: { id: integrationId },
      value: [{ content, image: [{ id: media.id, path: media.path }] }],
      settings
    }]
  };
}


export function findUniquePostizPost(input: {
  posts: unknown;
  integrationId: string;
  content: string;
  createdAt: string;
  windowMs?: number;
}): { post: Record<string, any> | null; candidates: number } {
  const rows = Array.isArray(input.posts)
    ? input.posts
    : input.posts && typeof input.posts === "object" && Array.isArray((input.posts as any).posts)
      ? (input.posts as any).posts
      : [];
  const createdAt = Date.parse(input.createdAt);
  if (!Number.isFinite(createdAt)) return { post: null, candidates: 0 };
  const windowMs = input.windowMs ?? 10 * 60 * 1000;
  const matches = rows.filter((item: any) => {
    if (!item || typeof item !== "object") return false;
    const integration = typeof item.integration === "string" ? item.integration : item.integration?.id;
    const publishedAt = Date.parse(String(item.publishDate || ""));
    return integration === input.integrationId
      && item.content === input.content
      && Number.isFinite(publishedAt)
      && publishedAt >= createdAt - 2 * 60 * 1000
      && publishedAt <= createdAt + windowMs;
  });
  return matches.length === 1
    ? { post: matches[0], candidates: 1 }
    : { post: null, candidates: matches.length };
}


export function summarizePostizIntegrations(
  configured: PostizIntegrationMap,
  remote: unknown
): Array<{ platform: PostizPlatform; configured: boolean; connected: boolean; provider: string | null; name: string | null; disabled: boolean }> {
  const rows = Array.isArray(remote) ? remote : [];
  return (["youtube", "tiktok", "instagram"] as const)
    .filter((platform) => Boolean(configured[platform]))
    .map((platform) => {
      const match = rows.find((row: any) => row && row.id === configured[platform]);
      const provider = typeof match?.identifier === "string" ? match.identifier : null;
      const expectedProviders = platform === "instagram" ? ["instagram", "instagram-standalone"] : [platform];
      return {
        platform,
        configured: true,
        connected: Boolean(match) && provider !== null && expectedProviders.includes(provider),
        provider,
        name: typeof match?.name === "string" ? match.name : null,
        disabled: Boolean(match?.disabled)
      };
    });
}
