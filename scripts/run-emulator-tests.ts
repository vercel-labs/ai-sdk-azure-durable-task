import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const result = spawnSync(process.execPath, [fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url)), "run", "tests/emulator.test.ts"], {
  stdio: "inherit", env: { ...process.env, DTS_ENDPOINT: "", DTS_HOSTED_ENDPOINT: "",
    DTS_EMULATOR: process.env.DTS_EMULATOR ?? "127.0.0.1:18080" },
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
