import assert from "node:assert/strict";
import test from "node:test";
import { archiveShortToGoogleDrive } from "../src/googleDrive.ts";

const envKeys = ["GOOGLE_DRIVE_CLIENT_ID","GOOGLE_DRIVE_CLIENT_SECRET","GOOGLE_DRIVE_REFRESH_TOKEN","GOOGLE_DRIVE_FOLDER_ID"];
async function withEnv(values: Record<string,string|null>, run:()=>Promise<void>) {
  const previous = new Map<string,string|undefined>();
  for (const [key,value] of Object.entries(values)) { previous.set(key,process.env[key]); if(value===null) delete process.env[key]; else process.env[key]=value; }
  try { await run(); } finally { for(const [key,value] of previous){ if(value===undefined) delete process.env[key]; else process.env[key]=value; } }
}
test("Drive archive fails closed when OAuth or folder config is absent", async () => {
  await withEnv(Object.fromEntries(envKeys.map(k=>[k,null])), async () => {
    await assert.rejects(() => archiveShortToGoogleDrive({jobId:"job-1",filename:"short.mp4",video:new Blob([new Uint8Array(2048)]),metadata:{}}), /configuration is incomplete/);
  });
});
test("Drive archive validates source job and MP4 size before network calls", async () => {
  await withEnv({GOOGLE_DRIVE_CLIENT_ID:"x",GOOGLE_DRIVE_CLIENT_SECRET:"x",GOOGLE_DRIVE_REFRESH_TOKEN:"x",GOOGLE_DRIVE_FOLDER_ID:"folder"}, async () => {
    await assert.rejects(() => archiveShortToGoogleDrive({jobId:"../escape",filename:"short.mp4",video:new Blob([new Uint8Array(2048)]),metadata:{}}), /Invalid source job ID/);
    await assert.rejects(() => archiveShortToGoogleDrive({jobId:"job-1",filename:"short.mp4",video:new Blob([new Uint8Array(10)]),metadata:{}}), /Invalid MP4 archive input/);
  });
});

test("Drive retry repairs a missing metadata sidecar without uploading the MP4 twice", async () => {
  await withEnv({
    GOOGLE_DRIVE_CLIENT_ID:"client", GOOGLE_DRIVE_CLIENT_SECRET:"secret",
    GOOGLE_DRIVE_REFRESH_TOKEN:"refresh", GOOGLE_DRIVE_FOLDER_ID:"folder"
  }, async () => {
    const originalFetch = globalThis.fetch;
    const bytes = new Uint8Array(2048);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const expectedHash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    let videoExists = false;
    let metadataExists = false;
    let videoUploads = 0;
    let metadataUploads = 0;
    let failFirstMetadataUpload = true;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "https://oauth2.googleapis.com/token") {
        return Response.json({ access_token:"test-access-token", expires_in:3600 });
      }
      if (url.startsWith("https://www.googleapis.com/drive/v3/files?")) {
        const query = new URL(url).searchParams.get("q") || "";
        if (query.includes("rf24ArchiveType")) {
          return Response.json({ files: metadataExists ? [{ id:"meta-1", name:"short.metadata.json" }] : [] });
        }
        return Response.json({ files: videoExists ? [{
          id:"video-1", name:"short.mp4", webViewLink:"https://drive.google.test/video-1",
          appProperties:{ rf24JobId:"job-1", rf24Sha256:expectedHash }
        }] : [] });
      }
      if (url.startsWith("https://www.googleapis.com/upload/drive/v3/files?")) {
        const bodyText = new TextDecoder().decode(init?.body as Uint8Array);
        if (bodyText.includes("Content-Type: video/mp4")) {
          videoUploads++;
          videoExists = true;
          return Response.json({ id:"video-1", name:"short.mp4", webViewLink:"https://drive.google.test/video-1" });
        }
        metadataUploads++;
        if (failFirstMetadataUpload) {
          failFirstMetadataUpload = false;
          return Response.json({ error:"temporary failure" }, { status:500 });
        }
        metadataExists = true;
        return Response.json({ id:"meta-1", name:"short.metadata.json" });
      }
      throw new Error("Unexpected fetch URL: " + url);
    }) as typeof fetch;
    try {
      const video = new Blob([bytes], { type:"video/mp4" });
      const input = { jobId:"job-1", filename:"short.mp4", video, metadata:{ title:"Existing title" } };
      await assert.rejects(() => archiveShortToGoogleDrive(input), /application\/json upload failed/);
      const result = await archiveShortToGoogleDrive(input);
      assert.equal(result.fileId, "video-1");
      assert.equal(result.metadataFileId, "meta-1");
      assert.equal(result.alreadyArchived, false);
      assert.equal(videoUploads, 1);
      assert.equal(metadataUploads, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
