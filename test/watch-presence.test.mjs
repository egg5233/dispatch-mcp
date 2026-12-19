// dispatch-watch.js presence gate on a claude pane: a fresh "busy" holds the wake, but a "busy" older than
// DISPATCH_PRESENCE_TRUST_S is not trusted alone and the screen decides (T-20261219-09: a session whose hooks
// could not reach the server left presence at busy, and the watcher held every wake for hours).
// A fake pane in a throwaway tmux server; needs tmux, skipped without it.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WATCHER = process.env.DISPATCH_TEST_WATCHER || join(ROOT, "skills/dispatch-worktree/scripts/dispatch-watch.js");
const skip = spawnSync("tmux", ["-V"]).status === 0 ? false : "tmux not installed";
const PROMPT = "wake-up line";
let dir, srv, url, presence = {}, streams = [], seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a) => execFileSync("tmux", ["-S", join(dir, "sock"), ...a], { encoding: "utf8" });

// argv: busy(0|1) log. Draws a claude-like screen; records what is typed and every Enter.
const FAKE = `
const fs = require("fs"); const busy = process.argv[2] === "1"; let buf = "";
const draw = () => process.stdout.write("\\x1b[2J\\x1b[H history\\r\\n" + (busy ? "* Working (esc to interrupt)\\r\\n" : "\\r\\n") +
  "\\u2500".repeat(60) + "\\r\\n\\u276f " + buf + "\\r\\n" + "\\u2500".repeat(60) + "\\r\\n");
process.stdin.setRawMode(true); process.stdin.on("data", (d) => { for (const c of d.toString()) {
  if (c === "\\r") { fs.appendFileSync(process.argv[3], "SUBMIT " + buf + "\\n"); buf = ""; } else buf += c; } draw(); }); draw();`;

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), "dwp-"));
  writeFileSync(join(dir, "fake.cjs"), FAKE);
  writeFileSync(join(dir, "tmux"), `#!/bin/sh\nexec tmux -S "${join(dir, "sock")}" "$@"\n`); chmodSync(join(dir, "tmux"), 0o755);
  srv = createServer((req, res) => {
    if (req.url.startsWith("/events")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": hi\n\n"); streams.push(res); return; }
    req.resume(); res.writeHead(200, { "content-type": "application/json" });
    if (req.url.startsWith("/presence/me")) return res.end(JSON.stringify(presence));
    res.end(JSON.stringify(req.url.startsWith("/msg/recv") ? { count: 1 } : { ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); url = `http://127.0.0.1:${srv.address().port}/events`;
});
after(() => { if (skip) return; try { tmux("kill-server"); } catch {} for (const s of streams) s.destroy(); srv.close(); rmSync(dir, { recursive: true, force: true }); });

async function run({ busyScreen, ageS, ms = 4000 }) {
  presence = { state: "busy", age_s: ageS, fresh: true };
  const n = ++seq, log = join(dir, `log${n}`), s = `s${n}`; writeFileSync(log, "");
  tmux("-f", "/dev/null", "new-session", "-d", "-s", s, "-x", "80", "-y", "20", `exec node ${join(dir, "fake.cjs")} ${busyScreen ? 1 : 0} ${log}`);
  await sleep(700);
  const pane = tmux("list-panes", "-t", s, "-F", "#{pane_id}").trim();
  writeFileSync(join(dir, "fleet.json"), JSON.stringify({ handles: { t: { pane, runtime: "claude" } } }));
  const before = streams.length;
  const w = spawn("node", [WATCHER], { env: { ...process.env, DISPATCH_URL: url, DISPATCH_TOKEN: "t", TMUX_TARGET: pane, DISPATCH_PROMPT: PROMPT,
    DISPATCH_TMUX: join(dir, "tmux"), DISPATCH_FLEET: join(dir, "fleet.json"), DISPATCH_REGISTRY: join(dir, "none.json"),
    DISPATCH_EXPECT_CMD: "node", DISPATCH_HUMAN_IDLE_MS: "0", DISPATCH_IDLE_POLL_MS: "200", DISPATCH_HOOK_GRACE_MS: "300",
    DISPATCH_PRESENCE_TRUST_S: "900" } });
  let out = ""; w.stdout.on("data", (d) => (out += d)); w.stderr.on("data", (d) => (out += d));
  try {
    for (let i = 0; i < 50 && streams.length === before; i++) await sleep(50);
    streams.at(-1).write(`data: ${JSON.stringify({ type: "message_created", actor: "x", message: { id: `m${n}`, priority: "medium" } })}\n\n`);
    await sleep(ms);
  } finally { w.kill(); }
  return { log: readFileSync(log, "utf8"), out };
}

test("fresh busy presence holds the wake", { skip }, async () => {
  const r = await run({ busyScreen: false, ageS: 60 });
  assert.equal(r.log, "", r.out);
  assert.match(r.out, /presence busy \(busy 60s ago, hooks mid-turn\)/);
});

test("stale busy presence + idle screen: the wake is typed", { skip }, async () => {
  const r = await run({ busyScreen: false, ageS: 2000 });
  assert.match(r.log, new RegExp(`SUBMIT ${PROMPT}`), r.out);
  assert.match(r.out, /not trusted alone/);
});

test("stale busy presence + busy screen: still no keystroke", { skip }, async () => {
  const r = await run({ busyScreen: true, ageS: 2000 });
  assert.equal(r.log, "", r.out);
  assert.match(r.out, /agent busy \(interrupt hint visible\)/);
});
