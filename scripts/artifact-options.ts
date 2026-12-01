import { strict as assert } from "node:assert";
import { resolve } from "node:path";

export function artifactOutputDirectory(args: string[], env: NodeJS.ProcessEnv, root: string): string | undefined {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === "--output-dir") {
      const value = args[++index];
      assert(value && !value.startsWith("--"), "--output-dir requires a directory");
      values.push(value);
    } else if (arg.startsWith("--output-dir=")) {
      const value = arg.slice("--output-dir=".length);
      assert(value, "--output-dir requires a directory");
      values.push(value);
    }
  }
  assert(values.length <= 1, "Specify --output-dir only once");
  const selected = values[0] ?? env.ARTIFACT_OUTPUT_DIR;
  assert(selected !== "", "ARTIFACT_OUTPUT_DIR must not be empty");
  return selected === undefined ? undefined : resolve(root, selected);
}
