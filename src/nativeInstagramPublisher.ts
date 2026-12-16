import { publicationIdempotencyKey } from "./publicationIdentity.ts";
import {
  createInstagramReelContainer,
  getInstagramReelContainerStatus,
  publishFinishedInstagramReel,
  type InstagramContainerState
} from "./instagram.ts";

export type InstagramPublicationRow = {
  id: string;
  status: "publishing" | "published" | "failed" | "needs_reconciliation";
  idempotency_key: string;
  provider_container_id?: string | null;
  provider_publish_id?: string | null;
  provider_publish_started_at?: string | null;
};

export type NativeInstagramResult =
  | { status: "published"; publicationId: string; containerId: string; mediaId: string }
  | { status: "needs_reconciliation"; publicationId: string; containerId: string | null; reason: string }
  | { status: "already_published"; publicationId: string; containerId: string | null; mediaId: string | null };

type Persistence = {
  findByIdempotencyKey(key: string): Promise<InstagramPublicationRow | null>;
  createWriteAhead(input: { assetId: string; integrationId: string; idempotencyKey: string }): Promise<InstagramPublicationRow>;
  saveContainer(publicationId: string, containerId: string): Promise<void>;
  markPublishStarted(publicationId: string, containerId: string): Promise<void>;
  markPublished(publicationId: string, containerId: string, mediaId: string): Promise<void>;
  markFailed(publicationId: string, containerId: string, reason: string): Promise<void>;
  markNeedsReconciliation(publicationId: string, containerId: string | null, reason: string): Promise<void>;
};

type Provider = {
  create(input: { videoUrl: string; caption: string; explicitlyConfirmed: boolean }): Promise<{ containerId: string }>;
  status(containerId: string): Promise<InstagramContainerState>;
  publish(input: { containerId: string; explicitlyConfirmed: boolean }): Promise<{ mediaId: string }>;
};

const defaultProvider: Provider = {
  create: createInstagramReelContainer,
  status: getInstagramReelContainerStatus,
  publish: publishFinishedInstagramReel
};

async function publishFinishedContainer(
  row: InstagramPublicationRow,
  containerId: string,
  persistence: Persistence,
  provider: Provider
): Promise<NativeInstagramResult> {
  const state = await provider.status(containerId);
  if (state.status !== "FINISHED") {
    const reason = "Instagram Reel container is not ready to publish; current status: " + state.status;
    await persistence.markNeedsReconciliation(row.id, containerId, reason);
    return { status: "needs_reconciliation", publicationId: row.id, containerId, reason };
  }
  // Durable write-ahead marker before the media_publish side effect prevents replay
  // if the HTTP response is lost after Meta has accepted the publish request.
  await persistence.markPublishStarted(row.id, containerId);
  try {
    const published = await provider.publish({ containerId, explicitlyConfirmed: true });
    await persistence.markPublished(row.id, containerId, published.mediaId);
    return { status: "published", publicationId: row.id, containerId, mediaId: published.mediaId };
  } catch {
    const reason = "Instagram media_publish outcome is unknown; do not replay automatically";
    await persistence.markNeedsReconciliation(row.id, containerId, reason);
    return { status: "needs_reconciliation", publicationId: row.id, containerId, reason };
  }
}

/** Instagram write-ahead state machine. media_publish is called at most once per durable row. */
export async function publishApprovedInstagramReel(input: {
  assetId: string;
  integrationId: string;
  videoUrl: string;
  caption: string;
  approvalStillMatches: boolean;
  platformConsentMatches: boolean;
  reconcileOnly?: boolean;
}, persistence: Persistence, provider: Provider = defaultProvider): Promise<NativeInstagramResult> {
  if (!input.approvalStillMatches) throw new Error("Instagram publication requires an unchanged approved MP4 and metadata");
  if (!input.platformConsentMatches) throw new Error("Instagram publication requires explicit per-platform consent from the approver");
  const key = publicationIdempotencyKey({ assetId: input.assetId, provider: "instagram", integrationId: input.integrationId });
  const existing = await persistence.findByIdempotencyKey(key);
  if (!existing && input.reconcileOnly) throw new Error("No existing Instagram publication attempt is available to reconcile");
  if (existing) {
    if (existing.status === "published") {
      return {
        status: "already_published",
        publicationId: existing.id,
        containerId: existing.provider_container_id || null,
        mediaId: existing.provider_publish_id || null
      };
    }
    const containerId = existing.provider_container_id || null;
    if (!containerId || existing.provider_publish_started_at) {
      return {
        status: "needs_reconciliation",
        publicationId: existing.id,
        containerId,
        reason: "An Instagram publish side effect may already have started; manual reconciliation is required"
      };
    }
    return publishFinishedContainer(existing, containerId, persistence, provider);
  }

  const row = await persistence.createWriteAhead({
    assetId: input.assetId,
    integrationId: input.integrationId,
    idempotencyKey: key
  });
  let containerId: string | null = null;
  try {
    const created = await provider.create({
      videoUrl: input.videoUrl,
      caption: input.caption,
      explicitlyConfirmed: true
    });
    containerId = created.containerId;
    await persistence.saveContainer(row.id, containerId);
    return await publishFinishedContainer(row, containerId, persistence, provider);
  } catch {
    const reason = "Instagram container creation or durable state storage has an unknown outcome";
    await persistence.markNeedsReconciliation(row.id, containerId, reason);
    return { status: "needs_reconciliation", publicationId: row.id, containerId, reason };
  }
}
