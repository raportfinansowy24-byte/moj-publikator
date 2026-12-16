import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const ALGORITHM = "aes-256-gcm";
const VERSION = "v1";

function encryptionKey(): Buffer {
  const configured = (process.env.PUBLICATION_SESSION_ENCRYPTION_KEY || "").trim();
  if (!configured) throw new Error("Publication session encryption key is not configured");

  const key = /^[a-f0-9]{64}$/i.test(configured)
    ? Buffer.from(configured, "hex")
    : Buffer.from(configured, "base64");

  if (key.length !== 32) {
    throw new Error("Publication session encryption key must decode to exactly 32 bytes");
  }
  return key;
}

function associatedData(context: { assetId: string; provider: string; idempotencyKey: string }): Buffer {
  if (!context.assetId || !context.provider || !context.idempotencyKey) {
    throw new Error("Publication session encryption context is incomplete");
  }
  return Buffer.from([context.assetId, context.provider, context.idempotencyKey].join(":"), "utf8");
}

export function encryptPublicationSessionUri(
  sessionUri: string,
  context: { assetId: string; provider: string; idempotencyKey: string }
): string {
  const parsed = new URL(sessionUri);
  if (parsed.protocol !== "https:") throw new Error("Publication session URI must use HTTPS");

  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGORITHM, encryptionKey(), iv);
  cipher.setAAD(associatedData(context));
  const ciphertext = Buffer.concat([cipher.update(sessionUri, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return [
    VERSION,
    iv.toString("base64url"),
    tag.toString("base64url"),
    ciphertext.toString("base64url")
  ].join(".");
}

export function decryptPublicationSessionUri(
  envelope: string,
  context: { assetId: string; provider: string; idempotencyKey: string }
): string {
  const parts = envelope.split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("Publication session ciphertext envelope is invalid or unsupported");
  }

  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const ciphertext = Buffer.from(parts[3], "base64url");
  if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error("Publication session ciphertext envelope is malformed");
  }

  const decipher = createDecipheriv(ALGORITHM, encryptionKey(), iv);
  decipher.setAAD(associatedData(context));
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");

  const parsed = new URL(plaintext);
  if (parsed.protocol !== "https:") throw new Error("Decrypted publication session URI is invalid");
  return plaintext;
}
