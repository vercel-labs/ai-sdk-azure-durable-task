import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { transpileModule, ModuleKind, ScriptTarget } from "typescript";

const sourcePath = process.argv[2];
if (!sourcePath) throw new Error("Usage: tsx scripts/run-review-probe.ts <review-probe.mts>");
const root = fileURLToPath(new URL("../", import.meta.url));
const source = (await readFile(sourcePath, "utf8")).replace(
  /^const R = .*;$/m, `const R = ${JSON.stringify(pathToFileURL(root).href.replace(/\/$/, ""))};`,
).replace("`${R}/node_modules/ai/dist/index.mjs`", JSON.stringify(import.meta.resolve("ai")))
  .replace("`${R}/node_modules/ai/dist/test/index.mjs`", JSON.stringify(import.meta.resolve("ai/test")));
const { outputText } = transpileModule(source, {
  compilerOptions: { module: ModuleKind.ESNext, target: ScriptTarget.ES2023 },
});
await import(`data:text/javascript;base64,${Buffer.from(outputText).toString("base64")}`);
