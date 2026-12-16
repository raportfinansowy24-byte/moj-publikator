import { publicationIdempotencyKey } from "./publicationIdentity.ts";
import { encryptPublicationSessionUri } from "./publicationSessionCrypto.ts";
import { startYouTubeResumableUpload, uploadYouTubeResumableVideo, type YouTubeSocialMeta } from "./youtube.ts";

export type NativePublicationState = {
  id: string;
  status: "publishing" | "published" | "failed" | "needs_reconciliation";
  idempotency_key: string;
  upload_session_ciphertext?: string | null;
  provider_publish_id?: string | null;
};

export type NativeYouTubeResult =
  | { status: "published"; publicationId: string; videoId: string }
  | { status: "needs_reconciliation"; publicationId: string; reason: string }
  | { status: "already_published"; publicationId: string; videoId: string | null };

type Dependencies = {
  findByIdempotencyKey(key: string): Promise<NativePublicationState | null>;
  createWriteAhead(input: { assetId: string; integrationId: string; idempotencyKey: string }): Promise<NativePublicationState>;
  saveEncryptedSession(publicationId: string, ciphertext: string): Promise<void>;
  markPublished(publicationId: string, videoId: string): Promise<void>;
  markNeedsReconciliation(publicationId: string, reason: string): Promise<void>;
  startUpload(metadata: YouTubeSocialMeta, video: Blob): Promise<{ sessionUri: string; privacyStatus: "private" }>;
  upload(sessionUri: string, video: Blob): Promise<
    | { status: "uploaded"; videoId: string; privacyStatus: "private" }
    | { status: "needs_reconciliation"; reason: string }
  >;
  encryptSession(uri: string, context: { assetId: string; provider: string; idempotencyKey: string }): string;
};

const defaultDependencies: Pick<Dependencies, "startUpload" | "upload" | "encryptSession"> = {
  startUpload: startYouTubeResumableUpload,
  upload: uploadYouTubeResumableVideo,
  encryptSession: encryptPublicationSessionUri
};

/**
 * YouTube write-ahead state machine. The durable publication row must be created
 * before the provider upload session is initialized. Existing ambiguous rows are
 * never replayed automatically.
 */
export async function publishApprovedYouTube(input: {
  assetId: string;
  integrationId: string;
  metadata: YouTubeSocialMeta;
  video: Blob;
  approvalStillMatches: boolean;
}, persistence: Pick<Dependencies,
  "findByIdempotencyKey" | "createWriteAhead" | "saveEncryptedSession" | "markPublished" | "markNeedsReconciliation"
>, provider: Pick<Dependencies, "startUpload" | "upload" | "encryptSession"> = defaultDependencies): Promise<NativeYouTubeResult> {
  if (!input.approvalStillMatches) throw new Error("YouTube publication requires an unchanged approved MP4 and metadata");
  if (!(input.video instanceof Blob) || input.video.size < 1024 || input.video.size > 100 * 1024 * 1024) {
    throw new Error("YouTube publication MP4 size is invalid");
  }

  const idempotencyKey = publicationIdempotencyKey({
    assetId: input.assetId,
    provider: "youtube",
    integrationId: input.integrationId
  });
  const existing = await persistence.findByIdempotencyKey(idempotencyKey);
  if (existing) {
    if (existing.status === "published") {
      return { status: "already_published", publicationId: existing.id, videoId: existing.provider_publish_id || null };
    }
    return {
      status: "needs_reconciliation",
      publicationId: existing.id,
      reason: "A durable YouTube publication attempt already exists; reconcile it instead of replaying the upload"
    };
  }

  // This insert must enforce a unique idempotency_key in the database.
  const row = await persistence.createWriteAhead({
    assetId: input.assetId,
    integrationId: input.integrationId,
    idempotencyKey
  });

  let sessionUri: string;
  try {
    const session = await provider.startUpload(input.metadata, input.video);
    if (session.privacyStatus !== "private") throw new Error("YouTube upload session is not private");
    sessionUri = session.sessionUri;
    const ciphertext = provider.encryptSession(sessionUri, {
      assetId: input.assetId,
      provider: "youtube",
      idempotencyKey
    });
    // Persist the encrypted session before sending any video bytes.
    await persistence.saveEncryptedSession(row.id, ciphertext);
  } catch {
    const reason = "YouTube upload session initialization or durable session storage has an unknown outcome";
    await persistence.markNeedsReconciliation(row.id, reason);
    return { status: "needs_reconciliation", publicationId: row.id, reason };
  }

  try {
    const result = await provider.upload(sessionUri, input.video);
    if (result.status !== "uploaded" || result.privacyStatus !== "private") {
      const reason = result.status === "needs_reconciliation"
        ? result.reason
        : "YouTube did not confirm a private upload";
      await persistence.markNeedsReconciliation(row.id, reason);
      return { status: "needs_reconciliation", publicationId: row.id, reason };
    }
    await persistence.markPublished(row.id, result.videoId);
    return { status: "published", publicationId: row.id, videoId: result.videoId };
  } catch {
    const reason = "YouTube upload outcome is unknown; reconcile the persisted resumable session before retrying";
    await persistence.markNeedsReconciliation(row.id, reason);
    return { status: "needs_reconciliation", publicationId: row.id, reason };
  }
}
