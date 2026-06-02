import { spawn } from "node:child_process";

export type RunCommand = (cmd: string, args: string[]) => Promise<string>;

export const runCommand: RunCommand = (cmd, args) =>
  new Promise((resolve, reject) => {
    const proc = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    proc.on("error", reject);
    proc.on("close", (exitCode) => {
      if (exitCode !== 0) {
        reject(
          new Error(
            `${cmd} ${args.join(" ")} failed with exit ${exitCode}: ${stderr.trim()}`,
          ),
        );
        return;
      }
      resolve(stdout);
    });
  });
