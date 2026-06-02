import { expect, test } from "bun:test";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readTranscript, saveTranscript } from "../src/storage/local";

test("saveTranscript writes restrictive permissions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "respawn-perms-test-"));
  const transcriptPath = join(dir, "session.jsonl");
  const storePath = join(dir, "store");
  await writeFile(transcriptPath, "transcript\n");

  const savedPath = await saveTranscript(transcriptPath, storePath);

  expect((await stat(savedPath)).mode & 0o777).toBe(0o600);
  expect((await stat(storePath)).mode & 0o777).toBe(0o700);
  expect(await readTranscript(savedPath)).toBe("transcript\n");
  await rm(dir, { recursive: true, force: true });
});
