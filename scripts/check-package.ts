import { spawnSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { existsSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
assert.deepEqual(manifest.peerDependencies, { ai: ">=6.0.303 <8.0.0" });
assert.equal(manifest.peerDependenciesMeta, undefined);
assert.equal(manifest.workspaces, undefined);
assert.deepEqual(manifest.publishConfig, { access: "public", tag: "preview" }, "Preview releases must never default to latest");
assert(!existsSync(join(root, "apps")), "Sample applications must live outside the SDK repository");
for (const dependencies of [manifest.dependencies, manifest.devDependencies]) {
  for (const [name, version] of Object.entries(dependencies)) {
    assert.match(String(version), /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/, `Dependency must be exactly pinned: ${name}`);
  }
}

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
  packages: Record<string, { resolved?: string; license?: string; link?: boolean; dev?: boolean }>;
};
assert.equal(lock.packages[""]?.license, "MIT");
for (const [path, entry] of Object.entries(lock.packages)) {
  assert(!entry.link, `Workspace link leaked into SDK lockfile: ${path}`);
  assert(!/(?:^|\/)(?:apps|next|pg|@types\/pg|redis|@ai-sdk\/mcp)(?:\/|$)/.test(path),
    `Application/driver dependency leaked into SDK lockfile: ${path}`);
  if (path.endsWith("/postcss")) assert.equal(entry.dev, true, "PostCSS may only be a Vitest/Vite development dependency");
}

for (const entry of ["client", "", "transport"]) {
  const result = spawnSync(process.execPath, [...entry === "transport" ? ["--conditions=browser"] : [], "--input-type=module", "-e",
    `import { registerHooks } from "node:module";
     registerHooks({resolve(specifier, context, next) {
       if (specifier === "node:sqlite") throw new Error("Eager SQLite import");
       const resolved = next(specifier, context);
       if (/\\/src\\/testing\\//.test(resolved.url))
         throw new Error("Testing graph leaked into public import");
       if (${JSON.stringify(entry)} === "transport" && resolved.url.startsWith("node:"))
         throw new Error("Node built-in leaked into browser transport");
       if (${JSON.stringify(entry)} === "client" && /\\/src\\/(agent|mcp|history)\\.js$|\\/src\\/testing\\//.test(resolved.url))
         throw new Error("Worker graph leaked into client");
       return resolved;
     }});
     await import("ai-sdk-azure-durable-task${entry ? `/${entry}` : ""}");`],
  { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /ExperimentalWarning/);
}
const consumer = spawnSync(process.execPath, ["fixtures/built-consumer/index.mjs"], { encoding: "utf8" });
assert.equal(consumer.status, 0, consumer.stderr);
console.log(consumer.stdout.trim());
const types = spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", "-p", "fixtures/built-consumer/tsconfig.json"], { encoding: "utf8" });
assert.equal(types.status, 0, types.stdout + types.stderr);
const pack = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["pack", "--dry-run", "--json"],
  { encoding: "utf8", shell: process.platform === "win32" });
assert.equal(pack.status, 0, pack.stderr);
// npm <= 11 prints an array; npm 12 prints an object keyed by package name.
type PackedFiles = { files: { path: string }[] };
const parsed = JSON.parse(pack.stdout) as PackedFiles[] | Record<string, PackedFiles>;
const packed = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
assert(packed, "npm pack --dry-run --json produced no package entry");
assert(packed.files.some(file => file.path === "dist/src/client-entry.js"));
assert(!packed.files.some(file => file.path.startsWith("node_modules/")));
const packedPaths = new Set(packed.files.map(file => file.path));
for (const path of [
  "README.md", "LICENSE", "CHANGELOG.md",
  "CONTRIBUTING.md",
  "docs/architecture.md", "docs/development.md", "docs/Hosted-DTS.md",
  "docs/getting-started.md", "docs/user-guide.md",
  "docs/limitations.md", "docs/operations.md", "docs/security-and-tenancy.md",
  "docs/support-matrix.md",
]) assert(packedPaths.has(path), `Required package document missing: ${path}`);
for (const [path, headings] of [
  ["README.md", ["Packages and installation", "Getting started", "Hosting models",
    "Deterministic multi-agent orchestrations", "Documentation", "Build and test"]],
  ["docs/getting-started.md", ["Prerequisites", "Step 1: Install packages",
    "Step 2: Start the Azure Durable Task Scheduler Emulator",
    "Step 3: Create your first durable agent",
    "Step 4: Add durable tools and a human-in-the-loop approval gate",
    "Step 5: Run a multi-turn conversational session",
    "Step 6: Inspect execution and token usage in the DTS Dashboard"]],
  ["docs/user-guide.md", ["Authoring durable agents", "Tool durability and execution policies",
    "Dependency injection and context", "Conversation state, sessions, and scaling limits",
    "Human-in-the-loop approvals and browser tools", "Multi-agent and custom orchestrations",
    "Reliable streaming and Next.js useChat", "In-flight versioning and migrations",
    "Unit and integration testing"]],
] as const) {
  const content = readFileSync(join(root, path), "utf8");
  for (const heading of headings) {
    assert(content.split(/\r?\n/).includes(`## ${heading}`),
      `Required documentation heading missing in ${path}: ${heading}`);
  }
}
const readme = readFileSync(join(root, "README.md"), "utf8");
assert(readme.startsWith(`# ${manifest.name}\n`)
  || readme.startsWith(`# ${manifest.name}\r\n`));
for (const path of ["docs/getting-started.md", "docs/user-guide.md"]) {
  assert(readme.includes(`](${path})`), `README must link to ${path}`);
}
for (const path of packedPaths) {
  assert(!/^docs\/(?:blog\/|presentation\/|verification\.md$)/.test(path),
    `Non-operational document leaked into package: ${path}`);
}
for (const path of ["README.md", "docs/getting-started.md",
  "docs/user-guide.md", "docs/support-matrix.md", "docs/verification.md"]) {
  const content = readFileSync(join(root, path), "utf8");
  assert(content.includes("Public Preview"), `Missing Public Preview positioning: ${path}`);
  assert(content.includes("General Availability"), `Missing pre-GA change policy: ${path}`);
}
const blogDirectory = join(root, "docs", "blog");
const blogPaths = readdirSync(blogDirectory, { recursive: true })
  .map(String).filter(path => path.endsWith(".md")).sort()
  .map(path => relative(root, join(blogDirectory, path)));
for (const path of [...new Set([...packedPaths].filter(path => path.endsWith(".md")).concat(blogPaths))]) {
  const content = readFileSync(join(root, path), "utf8");
  for (const match of content.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
    const target = match[1]!.split("#")[0]!;
    if (!target || /^(?:[a-z]+:|\/)/i.test(target)) continue;
    assert(existsSync(resolve(root, dirname(path), target)), `Broken documentation link in ${path}: ${target}`);
  }
}
const runnableFiles: string[] = [], runnableNames = new Set<string>();
try {
  for (const path of blogPaths) {
    const content = readFileSync(join(root, path), "utf8");
    const blocks = [...content.matchAll(/<!-- runnable:\s*([\w-]+)\s*-->\s*```ts\r?\n([\s\S]*?)\r?\n```/g)];
    assert.equal(blocks.length, [...content.matchAll(/<!--\s*runnable:/g)].length,
      `Every runnable marker must precede a complete TypeScript block: ${path}`);
    for (const [, name, code] of blocks) {
      assert(name && code);
      assert(!runnableNames.has(name), `Duplicate runnable block: ${name}`);
      runnableNames.add(name);
      // Root placement preserves repository-local imports such as "./src/index.js".
      const file = join(root, `.blog-check-${randomUUID()}-${name}.ts`);
      runnableFiles.push(file);
      writeFileSync(file, code);
    }
  }
  if (runnableFiles.length) {
    const compiled = spawnSync(process.execPath, [
      "node_modules/typescript/bin/tsc", "--noEmit", "--target", "ES2023",
      "--module", "NodeNext", "--moduleResolution", "NodeNext",
      "--lib", "ES2023,DOM,ESNext.Disposable", "--strict",
      "--noUncheckedIndexedAccess", "--skipLibCheck", ...runnableFiles,
    ], { cwd: root, encoding: "utf8", timeout: 120_000 });
    assert.equal(compiled.status, 0, `Runnable blog compilation failed:\n${compiled.stdout}${compiled.stderr}`);
    for (const file of runnableFiles) {
      const executed = spawnSync(process.execPath, ["--import", "tsx", file],
        { cwd: root, encoding: "utf8", timeout: 60_000 });
      assert.equal(executed.status, 0, `Runnable blog execution failed (${file}):\n${executed.stdout}${executed.stderr}`);
    }
  }
  console.log(`Blog links and ${runnableFiles.length} compiled/executed runnable blocks passed.`);
} finally {
  for (const file of runnableFiles) if (existsSync(file)) unlinkSync(file);
}
for (let number = 1; number <= 7; number++) {
  const prefix = `docs/decisions/${String(number).padStart(4, "0")}-`;
  assert([...packedPaths].some(path => path.startsWith(prefix)), `ADR ${number} missing`);
}
console.log("Minimal pinned SDK lockfile, Preview docs/links, import boundaries and npm pack --dry-run passed.");
