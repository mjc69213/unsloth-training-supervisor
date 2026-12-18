// Structure-only peek at host JSON streams: no message text is printed.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const out = process.argv[2] || "out";
const cases = process.argv.slice(3);
for (const name of cases) {
  const file = join(out, `${name}.stream.jsonl`);
  if (!existsSync(file)) { console.log(`${name}: missing`); continue; }
  const events = readFileSync(file, "utf8").trim().split(/\r?\n/).filter(Boolean).map(line => {
    try { return JSON.parse(line); } catch { return { type: "unparseable" }; }
  });
  console.log(`\n## ${name} events=${events.length}`);
  const types = {};
  for (const e of events) types[e.type || "?"] = (types[e.type || "?"] || 0) + 1;
  console.log("types", JSON.stringify(types));
  for (const e of events) {
    if (/ttsr|tool|error/i.test(e.type || "") || e.error || e.isError) {
      const shape = { type: e.type };
      for (const key of Object.keys(e)) {
        if (key === "message" || key === "content" || key === "partial") continue;
        if (key === "type") continue;
        const value = e[key];
        shape[key] = typeof value === "string" ? (value.length > 120 ? `str(${value.length})` : value) : value;
      }
      console.log(JSON.stringify(shape));
    }
  }
  const messages = events.filter(e => e.message && /message_(start|end)$/.test(e.type || ""));
  console.log("message_events", messages.length, "roles", JSON.stringify([...new Set(messages.map(e => e.message?.role))]));
}
