// Test/probe worker for SharedCapacity cross-process behaviour.
// usage: node shared-capacity-worker.mjs <root> <key> [hold|exit]

import { SharedCapacity } from "../../src/shared-capacity.mjs";

const [root, key = "cross-proc", mode = "hold"] = process.argv.slice(2);
const capacity = new SharedCapacity({ root, name: "test-cap" });
const acquired = capacity.tryAcquire({ owner: `worker:${process.pid}`, ttl_ms: 60_000 });

if (!acquired.acquired) {
  process.stdout.write(`${JSON.stringify({ state: "busy" })}\n`);
  process.exit(2);
}

process.stdout.write(`${JSON.stringify({
  state: "acquired", lease_id: acquired.lease.lease_id, pid: process.pid,
})}\n`);

const finish = () => {
  capacity.release(acquired.lease);
  process.exit(0);
};
process.on("SIGTERM", finish);
process.on("SIGINT", finish);

if (mode === "exit") finish();
else setInterval(() => {}, 1_000);
