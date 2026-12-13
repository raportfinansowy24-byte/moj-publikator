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
