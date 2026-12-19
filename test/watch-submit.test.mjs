// dispatch-watch.js on a codex pane: the typed wake-up line must really be SUBMITTED, not just typed.
// codex takes an Enter that comes right after fast typing as part of a paste. A fake composer in a throwaway tmux
// server swallows the first N Enters the same way. Needs tmux; skipped without it.
//   DISPATCH_TEST_WATCHER=<path> runs another copy of the watcher (e.g. an older one) as a control.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WATCHER = process.env.DISPATCH_TEST_WATCHER || join(ROOT, "skills/dispatch-worktree/scripts/dispatch-watch.js");
const skip = spawnSync("tmux", ["-V"]).status === 0 ? false : "tmux not installed";
const PROMPT = "Run the wake-up test line now, it is long enough to wrap over two rows of the pane, then reply to <who> ...";
let dir, srv, url, unread = 0, streams = [], seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a) => execFileSync("tmux", ["-S", join(dir, "sock"), ...a], { encoding: "utf8" });

const FAKE = `
const fs = require("fs"); let buf = "", swallow = +process.argv[2]; buf = process.argv[4] || "";
const draw = () => process.stdout.write("\\x1b[2J\\x1b[H history\\r\\n" + "\\u2500".repeat(60) + "\\r\\n\\u203a " +
  (buf || "\\x1b[2mAsk Codex to do anything\\x1b[0m") + "\\r\\n" + "\\u2500".repeat(60) + "\\r\\n  model\\r\\n");
process.stdin.setRawMode(true); process.stdin.on("data", (d) => { for (const c of d.toString()) {
  if (c === "\\r") { fs.appendFileSync(process.argv[3], "ENTER\\n"); if (swallow > 0) swallow--; else if (buf) { fs.appendFileSync(process.argv[3], "SUBMIT " + buf + "\\n"); buf = ""; } }
  else buf += c; } draw(); }); draw();`;

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), "dw-"));
  writeFileSync(join(dir, "fake.cjs"), FAKE);
  writeFileSync(join(dir, "tmux"), `#!/bin/sh\nexec tmux -S "${join(dir, "sock")}" "$@"\n`); chmodSync(join(dir, "tmux"), 0o755);
  srv = createServer((req, res) => {
    if (req.url.startsWith("/events")) { res.writeHead(200, { "content-type": "text/event-stream" }); res.write(": hi\n\n"); streams.push(res); return; }
    req.resume(); res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url.startsWith("/msg/recv") ? { count: unread } : { ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); url = `http://127.0.0.1:${srv.address().port}/events`;
});
after(() => { if (skip) return; try { tmux("kill-server"); } catch {} for (const s of streams) s.destroy(); srv.close(); rmSync(dir, { recursive: true, force: true }); });

// one fake codex pane + one watcher; returns the pane's log and the watcher's output
async function run({ swallow = 0, preset = "", event = true, ms = 9000 }) {
  const n = ++seq, log = join(dir, `log${n}`), s = `s${n}`; writeFileSync(log, "");
  writeFileSync(join(dir, `preset${n}`), preset);
  tmux("-f", "/dev/null", "new-session", "-d", "-s", s, "-x", "80", "-y", "20", `exec node ${join(dir, "fake.cjs")} ${swallow} ${log} "$(cat ${join(dir, `preset${n}`)})"`);
  await sleep(700);
  const pane = tmux("list-panes", "-t", s, "-F", "#{pane_id}").trim();
  writeFileSync(join(dir, "fleet.json"), JSON.stringify({ handles: { t: { pane, runtime: "codex" } } }));
  const before = streams.length;
  const w = spawn("node", [WATCHER], { env: { ...process.env, DISPATCH_URL: url, DISPATCH_TOKEN: "t", TMUX_TARGET: pane, DISPATCH_PROMPT: PROMPT,
    DISPATCH_TMUX: join(dir, "tmux"), DISPATCH_FLEET: join(dir, "fleet.json"), DISPATCH_REGISTRY: join(dir, "none.json"),
    DISPATCH_HUMAN_IDLE_MS: "0", DISPATCH_IDLE_POLL_MS: "200", DISPATCH_ENTER_DELAY_MS: "300", DISPATCH_SUBMIT_CHECK_MS: "400" } });
  let out = ""; w.stdout.on("data", (d) => (out += d)); w.stderr.on("data", (d) => (out += d));
  try {
    for (let i = 0; i < 50 && streams.length === before; i++) await sleep(50);
    if (event) streams.at(-1).write(`data: ${JSON.stringify({ type: "message_created", actor: "x", message: { id: `m${n}`, priority: "medium" } })}\n\n`);
    const t0 = Date.now();
    while (Date.now() - t0 < ms && !/SUBMIT/.test(readFileSync(log, "utf8"))) await sleep(100);
    await sleep(1200);      // anything typed or submitted twice would show up here
  } finally { w.kill(); tmux("kill-session", "-t", s); }
  const l = readFileSync(log, "utf8").trim().split("\n").filter(Boolean);
  return { submits: l.filter((x) => x.startsWith("SUBMIT")).map((x) => x.slice(7)), enters: l.filter((x) => x === "ENTER").length, out };
}

test("normal case: submitted exactly once, with one Enter", { skip }, async () => {
  const r = await run({}); assert.deepEqual(r.submits, [PROMPT], r.out); assert.equal(r.enters, 1);
});
test("codex swallows the first two Enters: still submitted, exactly once", { skip }, async () => {
  const r = await run({ swallow: 2 }); assert.deepEqual(r.submits, [PROMPT], r.out);
});
test("our own line left in the composer is submitted, not typed a second time", { skip }, async () => {
  const r = await run({ preset: PROMPT }); assert.deepEqual(r.submits, [PROMPT], r.out);
});
test("text a human typed is never submitted, alone or after our line", { skip }, async () => {
  for (const preset of ["a half-typed human line", PROMPT + " and some human words"]) {
    const r = await run({ preset, ms: 2500 }); assert.deepEqual(r.submits, [], r.out); assert.equal(r.enters, 0);
  }
});
test("a message that arrived while the watcher was down wakes the seat on connect", { skip }, async () => {
  unread = 1; try { const r = await run({ event: false }); assert.deepEqual(r.submits, [PROMPT], r.out); } finally { unread = 0; }
});
