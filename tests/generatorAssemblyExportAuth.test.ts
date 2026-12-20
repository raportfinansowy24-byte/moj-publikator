import assert from "node:assert/strict";
import testCase from "node:test";
import { generatorAssemblyExportHeaders } from "../src/shortsPipeline.ts";

testCase("generator assembly requests use the shared export-key header and fail closed when unset", () => {
  const previousKey = process.env.GENERATOR_ASSEMBLY_EXPORT_KEY;
  try {
    process.env.GENERATOR_ASSEMBLY_EXPORT_KEY = "test-generator-export-key";
    assert.deepEqual(generatorAssemblyExportHeaders("application/json"), {
      Accept: "application/json",
      "x-generator-assembly-export-key": "test-generator-export-key"
    });
    assert.deepEqual(generatorAssemblyExportHeaders("video/mp4"), {
      Accept: "video/mp4",
      "x-generator-assembly-export-key": "test-generator-export-key"
    });

    delete process.env.GENERATOR_ASSEMBLY_EXPORT_KEY;
    assert.throws(() => generatorAssemblyExportHeaders("application/json"), /export key is not configured/);
  } finally {
    if (previousKey === undefined) delete process.env.GENERATOR_ASSEMBLY_EXPORT_KEY;
    else process.env.GENERATOR_ASSEMBLY_EXPORT_KEY = previousKey;
  }
});
