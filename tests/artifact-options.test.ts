import { expect, it } from "vitest";
import { resolve } from "node:path";
import { artifactOutputDirectory } from "../scripts/artifact-options.js";

it("selects explicit artifact output over the environment, relative to the checkout", () => {
  const root = process.cwd();
  expect(artifactOutputDirectory(["--output-dir", ".work/drop"], { ARTIFACT_OUTPUT_DIR: "ignored" }, root))
    .toBe(resolve(root, ".work/drop"));
  expect(artifactOutputDirectory(["--output-dir=.work/drop"], {}, root)).toBe(resolve(root, ".work/drop"));
  expect(artifactOutputDirectory([], { ARTIFACT_OUTPUT_DIR: ".work/env-drop" }, root)).toBe(resolve(root, ".work/env-drop"));
  expect(artifactOutputDirectory([], {}, root)).toBeUndefined();
  expect(() => artifactOutputDirectory([], { ARTIFACT_OUTPUT_DIR: "" }, root)).toThrow();
});

it.each([["--output-dir"], ["--output-dir", "--ai-version=6.0.303"], ["--output-dir="],
  ["--output-dir=a", "--output-dir=b"]])("rejects ambiguous or missing artifact output: %j", (...args) => {
  expect(() => artifactOutputDirectory(args, {}, process.cwd())).toThrow();
});
