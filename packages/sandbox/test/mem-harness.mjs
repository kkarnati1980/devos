// Child process for the AT6 memory test (Codex PR360-r2 pre-review): the model route with a sink upstream, reporting its
// peak resident memory (VmHWM) when asked. Not a test file itself.
import http from "node:http";
import fs from "node:fs";
import { modelServer } from "../dist/index.js";

let maxSeen = 0;
// The sink upstream runs in this process, so its memory counts toward VmHWM too: the check is stricter than the real
// proxy (whose upstream is remote). A failure here is never fixed by raising the bound without measuring the route alone.
const sink = http.createServer((q, r) => {
  let n = 0;
  q.on("data", (d) => { n += d.length; });
  q.on("end", () => { maxSeen = Math.max(maxSeen, n); r.end("{}"); });
});
sink.listen(0, "127.0.0.1", () => {
  const up = sink.address().port;
  const s = modelServer({
    runId: "11111111-2222-4333-8444-555555555555", token: "A".repeat(43), modelKey: "test-key-not-real-0000", log: () => {}, lookup: async () => ["93.184.216.34"],
    modelRequest: (path, headers) => http.request({ host: "127.0.0.1", port: up, method: "POST", path, headers }),
  });
  s.listen(0, "127.0.0.1", () => process.send({ port: s.address().port }));
});
process.on("message", () => {
  const m = fs.readFileSync("/proc/self/status", "utf8").match(/VmHWM:\s+(\d+)\s+kB/);
  process.send({ hwmMb: m ? Number(m[1]) / 1024 : -1, maxSeen });
});
