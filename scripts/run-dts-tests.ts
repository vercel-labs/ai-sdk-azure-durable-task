import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const endpoint = process.env.DTS_ENDPOINT || process.env.DTS_HOSTED_ENDPOINT;
if (!endpoint || new URL(endpoint).protocol !== "https:") {
  throw new Error("test:dts requires DTS_ENDPOINT (or DTS_HOSTED_ENDPOINT) with an HTTPS Azure Managed DTS endpoint. No emulator fallback.");
}
if (process.env.DTS_CREDENTIAL && !["default", "azure-cli"].includes(process.env.DTS_CREDENTIAL)) {
  throw new Error("DTS_CREDENTIAL must be default or azure-cli");
}
const result = spawnSync(process.execPath, [
  fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url)),
  "run", "tests/emulator.test.ts", "tests/hosted.test.ts", "--reporter=verbose",
], {
  stdio: "inherit",
  env: { ...process.env, DTS_EMULATOR: "", DTS_ENDPOINT: endpoint, DTS_HOSTED_ENDPOINT: endpoint },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
