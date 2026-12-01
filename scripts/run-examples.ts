import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const files = readdirSync(join(root, "examples")).filter(name => /^0[1-8]_.*\.ts$/.test(name)).sort();
if (files.length !== 8) throw new Error(`Expected eight examples; found ${files.length}`);
for (const file of files) {
  const child = spawn(process.execPath, ["--import", "tsx", join(root, "examples", file), ...process.argv.slice(2)], { stdio: "inherit", cwd: root });
  const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
  const code = await new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
  clearTimeout(timer);
  if (code !== 0) throw new Error(`${file} failed with exit code ${code}`);
}
console.log(`All ${files.length} standalone examples passed.`);
