import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, readdirSync, realpathSync, lstatSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { artifactOutputDirectory } from "./artifact-options.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const registry = process.env.npm_config_registry ?? "https://registry.npmjs.org/";
const outputDirectory = artifactOutputDirectory(process.argv.slice(2), process.env, root);
const packageName = "ai-sdk-azure-durable-task";
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  name: string; version: string; dependencies: Record<string, string>; publishConfig: { access: string; tag: string };
};
assert.deepEqual(manifest.publishConfig, { access: "public", tag: "preview" });
type Lock = { packages: Record<string, { version?: string }> };
const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8")) as Lock;
const aiVersion = process.argv.find(arg => arg.startsWith("--ai-version="))?.split("=")[1] ?? version(lock, "ai");
assert(["6.0.303", "7.0.172"].includes(aiVersion), "Select a qualified AI SDK version");
if (outputDirectory) {
  mkdirSync(outputDirectory, { recursive: true });
  assert.equal(readdirSync(outputDirectory).length, 0, "Artifact output directory must be empty; never reuse an old candidate");
}
function version(source: Lock, name: string): string {
  const value = source.packages[`node_modules/${name}`]?.version;
  assert(value, `Missing exact lockfile version: ${name}`); return value;
}
mkdirSync(join(root, ".work"), { recursive: true });
const scratch = mkdtempSync(join(root, ".work", "durable-artifact-"));
const artifactDirectory = outputDirectory ?? join(scratch, "artifact"), consumer = join(scratch, "consumer");
if (!outputDirectory) mkdirSync(artifactDirectory);
mkdirSync(consumer);
const env: NodeJS.ProcessEnv = { ...process.env, npm_config_registry: registry };
delete env.NODE_PATH; delete env.NODE_OPTIONS; delete env.NODE_NO_WARNINGS;
const checks: string[] = [];
function run(label: string, executable: string, args: string[], cwd = consumer): { stdout: string; stderr: string } {
  for (let attempt = 1; attempt <= 5; attempt++) {
    const result = spawnSync(executable, args, { cwd, env, encoding: "utf8", timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
    if (result.error) throw new Error(`${label} could not execute`, { cause: result.error });
    const combined = `${result.stdout}\n${result.stderr}`;
    if (result.status !== 0 && attempt < 5 && /429 Too Many Requests|RequestBlockedException/i.test(combined)) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 12_000);
      continue;
    }
    assert.equal(result.status, 0, `${label} failed:\n${result.stdout}\n${result.stderr}`);
    checks.push(label); console.log(`PASS ${label}`);
    return { stdout: result.stdout, stderr: result.stderr };
  }
  throw new Error(`${label} exhausted retries`);
}
const npmCli = process.env.npm_execpath;
assert(npmCli, "Run via npm run qualify:artifact so the npm CLI is explicit");
const npm = (label: string, args: string[], cwd?: string) => run(label, process.execPath, [npmCli, ...args], cwd);
const digest = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
function treeDigest(directory: string): string {
  const entries: string[] = [];
  function visit(path: string): void {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, "en"))) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) visit(file);
      else { assert(entry.isFile(), `Unexpected non-file in dist: ${file}`); entries.push(`${relative(directory, file).split(sep).join("/")}:${digest(readFileSync(file))}`); }
    }
  }
  visit(directory); return digest(entries.join("\n"));
}
try {
  type Packed = {
    name: string; version: string; filename: string; files: { path: string }[];
  };
  const packedResult = JSON.parse(npm("npm pack", ["pack", "--json", "--pack-destination", artifactDirectory], root).stdout) as Packed[] | Record<string, Packed>;
  const packed = Array.isArray(packedResult) ? packedResult : Object.values(packedResult);
  assert.equal(packed.length, 1); const artifact = packed[0]!;
  assert.equal(artifact.name, packageName); assert.equal(artifact.version, manifest.version);
  assert(!artifact.files.some(file => file.path === "docs/verification.md"), "Exclude the mutable qualification ledger to avoid a self-referential tarball hash");
  assert(!artifact.files.some(file => file.path.startsWith("node_modules/")), "Do not bundle checkout dependencies");
  const tarball = join(artifactDirectory, artifact.filename), sha256 = digest(readFileSync(tarball));
  writeFileSync(join(consumer, ".npmrc"), `registry=${registry}\n`);
  npm("fresh npm init", ["init", "-y"]);
  const project = JSON.parse(readFileSync(join(consumer, "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(consumer, "package.json"), JSON.stringify({ ...project, private: true, type: "module" }, null, 2));
  assert.equal(npm("consumer registry", ["config", "get", "registry"]).stdout.trim(), registry);
  const tools = ["ai", "zod", "typescript", "@types/node", "@types/json-schema", "@types/google-protobuf"];
  npm("fresh tarball and locked peer/toolchain install", [
    "install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", tarball,
    ...tools.map(name => `${name}@${name === "ai" ? aiVersion : version(lock, name)}`),
  ]);
  const installed = join(consumer, "node_modules", ...packageName.split("/"));
  assert(!lstatSync(installed).isSymbolicLink(), "Package must not be a workspace link");
  assert(realpathSync(installed).startsWith(`${realpathSync(consumer)}${sep}`), "Package must resolve inside independent consumer");
  const distSha256 = treeDigest(join(root, "dist", "src"));
  assert.equal(treeDigest(join(installed, "dist", "src")), distSha256, "Installed exported files differ from packed build");
  const installedLock = JSON.parse(readFileSync(join(consumer, "package-lock.json"), "utf8")) as Lock;
  for (const path of Object.keys(installedLock.packages)) {
    assert(!/(?:^|\/)(?:pg|@types\/pg|redis|@ai-sdk\/mcp|next|postcss)(?:\/|$)/.test(path),
      `Driver or application dependency installed in independent consumer: ${path}`);
  }
  npm("fresh consumer npm audit", ["audit"]);
  const versions: Record<string, string> = Object.fromEntries([...new Set([...tools, ...Object.keys(manifest.dependencies)])]
    .map(name => [name, version(installedLock, name)] as const));
  for (const name of tools) assert.equal(versions[name], name === "ai" ? aiVersion : version(lock, name));
  writeFileSync(join(consumer, "tsconfig.json"), JSON.stringify({ compilerOptions: {
    target: "ES2023", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noImplicitAny: true,
    noUncheckedIndexedAccess: true, skipLibCheck: false, noEmit: true, lib: ["ES2023", "DOM", "ESNext.Disposable"],
  }, include: ["consumer.ts"] }, null, 2));
  writeFileSync(join(consumer, "consumer.ts"), `
import * as root from "${packageName}";
import { createDurableClient, type DTSClient } from "${packageName}/client";
import { defineDurableAgent, createWorker, type WorkerOptions } from "${packageName}/worker";
import { createInMemoryHarness, scriptedModel, text } from "${packageName}/testing";
import { DurableChatTransport } from "${packageName}/transport";
import { SqliteHistoryStore } from "${packageName}/stores/sqlite";
import { PostgresHistoryStore, type PgPoolLike } from "${packageName}/stores/postgres";
import { RedisStreamBroker, type RedisClientLike } from "${packageName}/streaming/redis";
import type { ChatTransport, UIMessage } from "ai";
import { z } from "zod";
// @ts-expect-error the test harness is not part of the root API
import { createInMemoryHarness as invalidRootHarness } from "${packageName}";
void invalidRootHarness;
type IsAny<T> = 0 extends (1 & T) ? true : false;
export async function declarations(sdk: DTSClient) {
  const agent = defineDurableAgent({
    name: "packed_types", model: scriptedModel(() => text("typed")),
    depsFactory: (input: { tenant: string }) => ({ tenant: input.tenant }),
    tools: bind => ({ lookup: bind({
      inputSchema: z.object({ query: z.string() }), execute: (_input, { deps }) => deps.tenant,
    }) }),
  });
  const handle = await agent.client(sdk).start("valid", { depsInput: { tenant: "pilot" } });
  const result = await handle.waitForResult();
  const input: { query: string } | undefined = result.toolCalls[0]?.input;
  const output: string = result.output;
  const noLooseOutput: IsAny<typeof result.output> = false;
  const response: Promise<Response> = handle.toUIMessageStreamResponse();
  // @ts-expect-error required dependency input must survive packing
  agent.client(sdk).start("missing");
  // @ts-expect-error wrong dependency input must remain rejected
  agent.client(sdk).start("wrong", { depsInput: { tenant: 42 } });
  // @ts-expect-error approval tokens remain required
  createDurableClient(sdk, { name: "packed_types" }).approvePending("run", { approved: true });
  const rootAgent: typeof root.DurableAgent = root.DurableAgent;
  const transport: ChatTransport<UIMessage> = new DurableChatTransport();
  void input; void output; void response; void noLooseOutput; void rootAgent; void transport; void createInMemoryHarness;
}
export function stores(sqlite: SqliteHistoryStore, pool: PgPoolLike, client: RedisClientLike) {
  const postgres = new PostgresHistoryStore({ pool, namespace: "app", tenantId: "tenant" });
  const redis = new RedisStreamBroker({ client, namespace: "app", tenantId: "tenant" });
  const mcp = new root.MCPClientPool(async () => ({ tools: async () => ({}), close: async () => {} }));
  const histories: root.HistoryStore[] = [sqlite, postgres];
  const publisher: root.StreamPublisher = redis;
  const health: Promise<void> = postgres.probe();
  return { histories, publisher, health, mcp };
}
export function worker(options: WorkerOptions) {
  const service = createWorker(options), start: Promise<void> = service.start(), stop: Promise<void> = service.stop();
  const port: number | undefined = service.address()?.port;
  return { start, stop, port };
}
`);
  run("strict installed declarations (all eight exports)", process.execPath, [join(consumer, "node_modules", "typescript", "bin", "tsc"), "-p", consumer]);
  writeFileSync(join(consumer, "runtime.mjs"), `
import assert from "node:assert/strict";
import { defineDurableAgent } from "${packageName}";
import { createDurableClient } from "${packageName}/client";
import { createWorker } from "${packageName}/worker";
import { createInMemoryHarness, scriptedModel, text } from "${packageName}/testing";
import { DurableChatTransport } from "${packageName}/transport";
import { SqliteHistoryStore } from "${packageName}/stores/sqlite";
import { PostgresHistoryStore } from "${packageName}/stores/postgres";
import { RedisStreamBroker } from "${packageName}/streaming/redis";
for (const value of [createWorker, DurableChatTransport, SqliteHistoryStore, PostgresHistoryStore, RedisStreamBroker]) assert.equal(typeof value, "function");
const h = createInMemoryHarness();
const agent = defineDurableAgent({ name: "packed_runtime", model: scriptedModel(() => text("packed artifact works")) });
agent.register(h.worker); await h.worker.start();
try { assert.equal((await createDurableClient(h.client, { name: "packed_runtime" }).run("hello")).output, "packed artifact works"); }
finally { await h.close(); }
console.log("Independent packed harness run passed.");
`);
  const runtime = run("installed runtime harness", process.execPath, ["runtime.mjs"]);
  assert.doesNotMatch(runtime.stderr, /ExperimentalWarning|SQLite is an experimental feature/);
  const client = run("client import boundary / no SQLite warning", process.execPath, ["--input-type=module", "-e", `
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "node:sqlite") throw new Error("Eager SQLite import");
  const result = next(specifier, context);
  if (/\\/dist\\/src\\/(agent|worker|mcp|history)\\.js$|\\/dist\\/src\\/testing\\//.test(result.url)) throw new Error("Worker graph leaked into client");
  return result;
} });
await import("${packageName}/client");
`]);
  assert.doesNotMatch(client.stderr, /ExperimentalWarning|SQLite is an experimental feature/);
  run("browser-condition transport / no Node dependency", process.execPath, ["--conditions=browser", "--input-type=module", "-e", `
import { registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, next) {
  const result = next(specifier, context);
  if (result.url.startsWith("node:")) throw new Error("Node built-in in browser transport: " + result.url);
  return result;
} });
const { DurableChatTransport } = await import("${packageName}/transport");
new DurableChatTransport();
`]);
  const sourceHead = run("source identity", "git", ["rev-parse", "HEAD"], root).stdout.trim();
  const report = { schemaVersion: 1, qualifiedAt: process.env.QUALIFICATION_DATETIME ?? new Date().toISOString(), package: manifest.name, version: manifest.version, tarball: artifact.filename,
    sha256, distSha256, sourceHead, sourceLockSha256: digest(readFileSync(join(root, "package-lock.json"))),
    publishConfig: manifest.publishConfig, registry,
    build: { id: process.env.GITHUB_RUN_ID, repository: process.env.GITHUB_REPOSITORY,
      sourceBranch: process.env.GITHUB_REF },
    node: process.version, npm: npm("npm version", ["--version"]).stdout.trim(), versions, checks };
  if (!outputDirectory) {
  const verification = join(root, "docs", "verification.md"), before = readFileSync(verification, "utf8");
  const start = "<!-- independent-artifact:start -->", end = "<!-- independent-artifact:end -->";
  const section = `${start}
## Independent artifact qualification

Executed \`npm run qualify:artifact\` on Node ${report.node}, npm ${report.npm}.
Public Preview qualification; APIs/support may change or be retired before General Availability.
Fresh standalone \`npm init -y\` consumer under \`.work/\`; registry \`${registry}\`.
Installed the actual tarball, exact lockfile AI SDK/Zod peers and declaration
toolchain, with install scripts disabled. No workspace link or checkout
TypeScript/compiler was used. The consumer has its own dependency tree.
Postgres, Redis and MCP imports compile/run without their driver packages installed.

| Provenance | Recorded value |
|---|---|
| Package | \`${manifest.name}@${manifest.version}\` |
| Artifact | \`${artifact.filename}\` |
| SHA-256 | \`${sha256}\` |
| Exported dist/src tree SHA-256 | \`${distSha256}\` |
| Source HEAD before qualification/evidence commit | \`${sourceHead}\` |
| Source package-lock SHA-256 | \`${report.sourceLockSha256}\` |

| Installed dependency/tool | Exact version |
|---|---|
${Object.entries(versions).map(([name, value]) => `| \`${name}\` | \`${value}\` |`).join("\n")}

| Independent check | Result |
|---|---|
| All eight public exports | Strict NodeNext consumer compiles; skipLibCheck=false, noImplicitAny=true; required input/token and root-harness negatives enforced |
| Real packed installation | Installed package is not a symlink; entire exported dist/src tree matches the packed checkout build |
| Runtime | Native in-memory harness completes; client/worker/transport/store entry imports succeed |
| Client boundary | No SQLite load or experimental warning; no agent/worker/MCP/testing graph |
| Browser condition | Transport constructs with a resolver rejecting every Node built-in |
| Dependency footprint | No pg, @types/pg, redis, @ai-sdk/mcp, Next.js or PostCSS in the fresh consumer; npm audit passes |
| Ledger independence | Repacking after updating this ledger produces the identical tarball SHA-256 |

The command retains the exact tarball, \`SHA256SUMS\` and \`qualification.json\`
in the artifact directory printed on stdout; it removes its disposable consumer.
Use those exact files for [local package installation](development.md#local-package-installation),
not a differently repacked artifact. This command does not publish to npm.
Only this mutable ledger is excluded from npm packing to prevent its SHA-256
record from changing the artifact it describes; all other packaged docs remain.
This is packed-artifact evidence, not hosted Azure, provider, HA or official SDK
support certification. Release tag/signature state is documented separately.
${end}`;
  assert.equal(before.includes(start), before.includes(end), "Incomplete artifact ledger markers");
  const updated = before.includes(start)
    ? `${before.slice(0, before.indexOf(start))}${section}${before.slice(before.indexOf(end) + end.length)}`
    : before.replace("# Verification evidence", `# Verification evidence\n\n${section}\n`);
  const newline = before.includes("\r\n") ? "\r\n" : "\n";
  writeFileSync(verification, updated.replace(/\r?\n/g, newline));
  const repack = join(scratch, "repack"); mkdirSync(repack);
  try {
    npm("identical tarball after ledger update", ["pack", "--json", "--pack-destination", repack], root);
    assert.equal(digest(readFileSync(join(repack, artifact.filename))), sha256, "Qualification ledger changed the artifact");
  } finally { rmSync(repack, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
  }
  writeFileSync(join(artifactDirectory, "qualification.json"), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(artifactDirectory, "SHA256SUMS"), `${sha256}  ${artifact.filename}\n`);
  console.log(`QUALIFIED ${tarball}\nSHA256 ${sha256}\nMANIFEST ${join(artifactDirectory, "qualification.json")}`);
} finally {
  rmSync(consumer, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  if (outputDirectory) rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}
