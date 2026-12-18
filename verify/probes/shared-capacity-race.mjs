// Two-process contention probe for SharedCapacity. Both children start at
// the same instant; exactly one may acquire the single slot.
// usage: node verify/probes/shared-capacity-race.mjs <root> [key]

import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = process.argv[2];
if (!root) throw new Error("root required");
const worker = join(dirname(fileURLToPath(import.meta.url)), "shared-capacity-worker.mjs");

function once(mode = "hold") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [worker, root, "race", mode], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buffer = "";
    let settled = false;
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      const line = buffer.split("\n")[0];
      if (!line || settled) return;
      try {
        settled = true;
        resolve({ child, message: JSON.parse(line) });
      } catch {
        reject(new Error(`bad worker output: ${line}`));
      }
    });
    child.on("error", reject);
    child.on("exit", () => {
      if (!settled) reject(new Error("worker exited before reporting"));
    });
  });
}

const first = once();
const second = once();
const results = await Promise.all([first, second]);
const states = results.map(({ message }) => message.state).sort();
process.stdout.write(`${JSON.stringify({ states })}\n`);
for (const { child } of results) child.kill("SIGTERM");
process.exit(states[0] === "acquired" && states[1] === "busy" ? 0 : 1);
