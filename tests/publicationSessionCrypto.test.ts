import assert from "node:assert/strict";
import test from "node:test";
import { decryptPublicationSessionUri, encryptPublicationSessionUri } from "../src/publicationSessionCrypto.ts";

const context = {
  assetId: "123e4567-e89b-12d3-a456-426614174000",
  provider: "youtube",
  idempotencyKey: "rf24:asset:youtube:integration"
};
const uri = "https://www.googleapis.com/upload/youtube/v3/videos?upload_id=opaque-session";

async function withKey(run: () => void) {
  const previous = process.env.PUBLICATION_SESSION_ENCRYPTION_KEY;
  process.env.PUBLICATION_SESSION_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  try { run(); }
  finally {
    if (previous === undefined) delete process.env.PUBLICATION_SESSION_ENCRYPTION_KEY;
    else process.env.PUBLICATION_SESSION_ENCRYPTION_KEY = previous;
  }
}

test("publication session URI is encrypted and round-trips with its bound context", async () => {
  await withKey(() => {
    const envelope = encryptPublicationSessionUri(uri, context);
    assert.equal(envelope.startsWith("v1."), true);
    assert.equal(envelope.includes("opaque-session"), false);
    assert.equal(decryptPublicationSessionUri(envelope, context), uri);
  });
});

test("publication session ciphertext cannot be moved to another asset/provider context", async () => {
  await withKey(() => {
    const envelope = encryptPublicationSessionUri(uri, context);
    assert.throws(() => decryptPublicationSessionUri(envelope, { ...context, assetId: "another-asset" }));
    assert.throws(() => decryptPublicationSessionUri(envelope, { ...context, provider: "tiktok" }));
  });
});

test("publication session ciphertext rejects tampering", async () => {
  await withKey(() => {
    const envelope = encryptPublicationSessionUri(uri, context);
    const parts = envelope.split(".");
    assert.equal(parts.length, 4);
    // Mutate a meaningful authentication-tag bit; the final base64url character
    // may contain unused padding bits and leave decoded bytes unchanged.
    const tag = parts[2];
    parts[2] = (tag[0] === "A" ? "B" : "A") + tag.slice(1);
    const changed = parts.join(".");
    assert.throws(() => decryptPublicationSessionUri(changed, context));
  });
});

test("publication session crypto fails closed without a valid server key", () => {
  const previous = process.env.PUBLICATION_SESSION_ENCRYPTION_KEY;
  delete process.env.PUBLICATION_SESSION_ENCRYPTION_KEY;
  try {
    assert.throws(() => encryptPublicationSessionUri(uri, context), /not configured/);
  } finally {
    if (previous !== undefined) process.env.PUBLICATION_SESSION_ENCRYPTION_KEY = previous;
  }
});

test("publication session crypto rejects non-HTTPS session URIs", async () => {
  await withKey(() => {
    assert.throws(() => encryptPublicationSessionUri("http://example.com/session", context), /HTTPS/);
  });
});
