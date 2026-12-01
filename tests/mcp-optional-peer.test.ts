import { expect, it } from "vitest";
import { readFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { MCPClientPool } from "../src/mcp.js";

it("imports the package and uses caller-created MCP without an adapter dependency", async () => {
  const pool = new MCPClientPool(async () => ({ tools: async () => ({}), close: async () => {} }));
  expect(await pool.listTools()).toEqual([]);
  await pool.close();
});

it("keeps only ai as a peer and qualifies SDK 7 with a single provider graph", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(manifest.dependencies["@ai-sdk/mcp"]).toBeUndefined();
  expect(manifest.peerDependencies).toEqual({ ai: ">=6.0.303 <8.0.0" });
  expect(manifest.peerDependenciesMeta).toBeUndefined();
  expect(manifest.devDependencies["@ai-sdk/mcp"]).toBeUndefined();
  const require = createRequire(import.meta.url);
  const sdk = JSON.parse(readFileSync(require.resolve("ai/package.json"), "utf8"));
  if (!sdk.version.startsWith("7.")) return;
  const versions = new Map<string, Set<string>>([["@ai-sdk/provider", new Set()], ["@ai-sdk/provider-utils", new Set()]]);
  const visited = new Set<string>();
  const visit = (modules: string): void => {
    if (!existsSync(modules)) return;
    const real = realpathSync(modules);
    if (visited.has(real)) return;
    visited.add(real);
    for (const [name, found] of versions) {
      const path = join(modules, name, "package.json");
      if (existsSync(path)) found.add(JSON.parse(readFileSync(path, "utf8")).version);
    }
    for (const name of readdirSync(modules)) {
      if (name.startsWith(".")) continue;
      const packages = name.startsWith("@") ? readdirSync(join(modules, name)).map(child => join(modules, name, child)) : [join(modules, name)];
      for (const path of packages) visit(join(path, "node_modules"));
    }
  };
  visit(join(process.cwd(), "node_modules"));
  for (const [name, found] of versions) expect([...found], name).toHaveLength(1);
});
