import { expect, test, beforeAll } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const bundle = join(root, "dist", "cli.mjs");

beforeAll(() => {
  const build = spawnSync("bun", ["run", "build"], { cwd: root, stdio: "ignore" });
  if (build.status !== 0) throw new Error("build failed");
});

test("the published bundle runs under plain node without bun", () => {
  const result = spawnSync("node", [bundle, "version"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("respawn-session");
});

test("the node bundle routes commands without a bun runtime", () => {
  const result = spawnSync("node", [bundle, "help"], { encoding: "utf8" });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain("respawn init");
});
