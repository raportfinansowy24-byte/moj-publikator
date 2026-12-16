import { publicationIdempotencyKey } from "./publicationIdentity.ts";
import { encryptPublicationSessionUri } from "./publicationSessionCrypto.ts";
import {
  fetchTikTokPublishStatus,
  startTikTokPrivateDirectPost,
  type TikTokPublishStatus
} from "./tiktok.ts";

export type TikTokPublicationRow = {
  id: string;
  status: "publishing" | "published" | "failed" | "needs_reconciliation";
  idempotency_key: string;
  provider_upload_id?: string | null;
  provider_publish_id?: string | null;
};

export type NativeTikTokResult =
  | { status: "published"; publicationId: string; publishId: string; postId: string | null }
  | { status: "needs_reconciliation"; publicationId: string; publishId: string | null; reason: string }
  | { status: "failed"; publicationId: string; publishId: string; reason: string }
  | { status: "already_published"; publicationId: string; publishId: string | null; postId: string | null };

type Persistence = {
  findByIdempotencyKey(key: string): Promise<TikTokPublicationRow | null>;
  createWriteAhead(input: { assetId: string; integrationId: string; idempotencyKey: string }): Promise<TikTokPublicationRow>;
  saveEncryptedSession(publicationId: string, publishId: string, ciphertext: string): Promise<void>;
  markPublished(publicationId: string, publishId: string, postId: string | null): Promise<void>;
  markFailed(publicationId: string, publishId: string, reason: string): Promise<void>;
  markNeedsReconciliation(publicationId: string, publishId: string | null, reason: string): Promise<void>;
};

type Provider = {
  start(
    metadata: { caption: string; hashtags: string[] },
    video: Blob,
    consent: { explicitlyConfirmed: boolean; creatorUsername: string; privacyLevel: "SELF_ONLY" },
    hooks: { onSessionCreated(session: { publishId: string; uploadUrl: string }): Promise<void> }
  ): Promise<{ status: "uploaded"; publishId: string } | { status: "needs_reconciliation"; publishId: string; reason: string }>;
  status(publishId: string): Promise<TikTokPublishStatus>;
  encryptSession(uri: string, context: { assetId: string; provider: string; idempotencyKey: string }): string;
};

const defaultProvider: Provider = {
  start: startTikTokPrivateDirectPost,
  status: fetchTikTokPublishStatus,
  encryptSession: encryptPublicationSessionUri
};

/** Durable TikTok write-ahead publisher. Never replays an existing attempt. */
export async function publishApprovedTikTok(input: {
  assetId: string;
  integrationId: string;
  metadata: { caption: string; hashtags: string[] };
  video: Blob;
  approvalStillMatches: boolean;
  platformConsentMatches: boolean;
  creatorUsername: string;
}, persistence: Persistence, provider: Provider = defaultProvider): Promise<NativeTikTokResult> {
  if (!input.approvalStillMatches) throw new Error("TikTok publication requires an unchanged approved MP4 and metadata");
  if (!input.platformConsentMatches) throw new Error("TikTok publication requires explicit per-platform consent from the approver");
  const key = publicationIdempotencyKey({ assetId: input.assetId, provider: "tiktok", integrationId: input.integrationId });
  const existing = await persistence.findByIdempotencyKey(key);
  if (existing) {
    if (existing.status === "published") {
      return {
        status: "already_published",
        publicationId: existing.id,
        publishId: existing.provider_upload_id || null,
        postId: existing.provider_publish_id || null
      };
    }
    return {
      status: "needs_reconciliation",
      publicationId: existing.id,
      publishId: existing.provider_upload_id || null,
      reason: "A durable TikTok attempt already exists; query its provider status instead of replaying"
    };
  }

  const row = await persistence.createWriteAhead({
    assetId: input.assetId,
    integrationId: input.integrationId,
    idempotencyKey: key
  });
  let publishId: string | null = null;
  try {
    const upload = await provider.start(input.metadata, input.video, {
      explicitlyConfirmed: true,
      creatorUsername: input.creatorUsername,
      privacyLevel: "SELF_ONLY"
    }, {
      async onSessionCreated(session) {
        publishId = session.publishId;
        const ciphertext = provider.encryptSession(session.uploadUrl, {
          assetId: input.assetId,
          provider: "tiktok",
          idempotencyKey: key
        });
        // Persist both the provider operation ID and encrypted upload URL before media bytes.
        await persistence.saveEncryptedSession(row.id, session.publishId, ciphertext);
      }
    });
    publishId = upload.publishId;
    if (upload.status !== "uploaded") {
      await persistence.markNeedsReconciliation(row.id, publishId, upload.reason);
      return { status: "needs_reconciliation", publicationId: row.id, publishId, reason: upload.reason };
    }
    const status = await provider.status(publishId);
    if (status.status === "PUBLISH_COMPLETE") {
      const postId = status.postIds[0] || null;
      await persistence.markPublished(row.id, publishId, postId);
      return { status: "published", publicationId: row.id, publishId, postId };
    }
    if (status.status === "FAILED") {
      const reason = status.failReason || "TikTok reported a failed publish";
      await persistence.markFailed(row.id, publishId, reason);
      return { status: "failed", publicationId: row.id, publishId, reason };
    }
    const reason = "TikTok processing is not complete; current status: " + status.status;
    await persistence.markNeedsReconciliation(row.id, publishId, reason);
    return { status: "needs_reconciliation", publicationId: row.id, publishId, reason };
  } catch {
    const reason = "TikTok operation outcome is unknown; inspect the durable publish ID and encrypted upload session before any retry";
    await persistence.markNeedsReconciliation(row.id, publishId, reason);
    return { status: "needs_reconciliation", publicationId: row.id, publishId, reason };
  }
}
