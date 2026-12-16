import { createHash } from "node:crypto";

export type PublicationProvider = "youtube" | "tiktok" | "instagram";

export function normalizePublicationProvider(value: string): PublicationProvider {
  const normalized = value.trim().toLowerCase().replace(/[-_ ]/g, "");
  if (normalized === "youtube" || normalized === "youtubeshorts") return "youtube";
  if (normalized === "tiktok") return "tiktok";
  if (normalized === "instagram" || normalized === "instagramreels") return "instagram";
  throw new Error("Unsupported native publication provider");
}

export function publicationIdempotencyKey(input: {
  assetId: string;
  provider: string;
  integrationId: string;
}): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.assetId)) {
    throw new Error("Publication asset ID must be a UUID");
  }
  if (!input.integrationId || input.integrationId.trim() !== input.integrationId || input.integrationId.length > 200) {
    throw new Error("Publication integration ID is invalid");
  }
  const provider = normalizePublicationProvider(input.provider);
  const canonical = JSON.stringify([input.assetId.toLowerCase(), provider, input.integrationId]);
  const digest = createHash("sha256").update(canonical, "utf8").digest("hex");
  return "rf24:v1:" + digest;
}
