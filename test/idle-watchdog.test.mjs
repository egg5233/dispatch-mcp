// cli/dispatch-idle-watchdog: one poke into an IDLE pane whose seat has old medium+ mail, one low info to coord,
// one medium escalation if that did not help; never a keystroke into a busy pane. Fake panes in a throwaway tmux
// server, a stub dispatch server. Needs tmux; skipped without it. T-20261219-09.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli");
const skip = spawnSync("tmux", ["-V"]).status === 0 ? false : "tmux not installed";
let dir, srv, port, inbox = {}, sent = [], seq = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmux = (...a) => execFileSync("tmux", ["-S", join(dir, "sock"), ...a], { encoding: "utf8" });
const utc = (agoS) => new Date(Date.now() - agoS * 1000).toISOString().replace("T", " ").slice(0, 19);

// argv: busy(0|1) log. A claude-like screen; logs what is submitted.
const FAKE = `
const fs = require("fs"); const busy = process.argv[2] === "1"; let buf = "";
const draw = () => process.stdout.write("\\x1b[2J\\x1b[H history\\r\\n" + (busy ? "* Working (esc to interrupt)\\r\\n" : "\\r\\n") +
  "\\u2500".repeat(60) + "\\r\\n\\u276f " + buf + "\\r\\n" + "\\u2500".repeat(60) + "\\r\\n");
process.stdin.setRawMode(true); process.stdin.on("data", (d) => { for (const c of d.toString()) {
  if (c === "\\r") { fs.appendFileSync(process.argv[3], "SUBMIT " + buf + "\\n"); buf = ""; } else buf += c; } draw(); }); draw();`;

before(async () => {
  if (skip) return;
  dir = mkdtempSync(join(tmpdir(), "diw-"));
  writeFileSync(join(dir, "fake.cjs"), FAKE);
  symlinkSync(process.execPath, join(dir, "claude"));          // pane_current_command = "claude"
  writeFileSync(join(dir, "tmux"), `#!/bin/sh\nexec tmux -S "${join(dir, "sock")}" "$@"\n`); chmodSync(join(dir, "tmux"), 0o755);
  srv = createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      const tok = (req.headers.authorization || "").replace("Bearer ", "");
      if (req.url.startsWith("/msg/recv")) return res.end(JSON.stringify({ count: (inbox[tok] || []).length, messages: inbox[tok] || [] }));
      if (req.url.startsWith("/msg/send")) { sent.push({ from: tok, ...JSON.parse(body) }); return res.end(JSON.stringify({ id: "x", delivered: true })); }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r)); port = srv.address().port;
});
after(() => { if (skip) return; try { tmux("kill-server"); } catch {} srv.close(); rmSync(dir, { recursive: true, force: true }); });

async function pane(busy, cmd = join(dir, "claude")) {
  const n = ++seq, log = join(dir, `log${n}`), s = `s${n}`; writeFileSync(log, "");
  tmux("-f", "/dev/null", "new-session", "-d", "-s", s, "-x", "100", "-y", "20", `exec ${cmd} ${join(dir, "fake.cjs")} ${busy ? 1 : 0} ${log}`);
  await sleep(700);
  return { id: tmux("list-panes", "-t", s, "-F", "#{pane_id}").trim(), log };
}

async function watchdog(handles, extra = []) {
  writeFileSync(join(dir, "fleet.json"), JSON.stringify({ handles }));
  // async: the stub server lives in this process and must keep answering while the watchdog runs
  const w = spawn("python3", [join(CLI, "dispatch-idle-watchdog"), "--once", "--state", join(dir, "state.json"), "--verbose", ...extra], {
    env: { ...process.env, DISPATCH_HOME: dir, DISPATCH_URL: `http://127.0.0.1:${port}`, DISPATCH_TMUX: join(dir, "tmux"),
      DISPATCH_TOKEN: "sender", DISPATCH_HANDLE: "ctx-monitor", TMUX_PANE: "", IDLE_WATCHDOG_HUMAN_IDLE_S: "0" } });
  let out = ""; w.stdout.on("data", (d) => (out += d)); w.stderr.on("data", (d) => (out += d));
  const code = await new Promise((r) => w.on("close", r));
  assert.equal(code, 0, out);
  assert.doesNotMatch(out, /unread check failed|pass failed/, out);
  return out;
}
const msg = (id, agoS) => ({ id, from_user: "coord", priority: "medium", created_at: utc(agoS) });

test("idle pane + old mail: one poke, one low info to coord; no second poke; escalation once it did not help", { skip }, async () => {
  rmSync(join(dir, "state.json"), { force: true }); sent = [];
  const p = await pane(false);
  const fleet = { seat: { token: "tseat", runtime: "claude", pane: p.id } };
  inbox = { tseat: [msg("m1", 900)] };
  const o1 = await watchdog(fleet);
  await sleep(500);
  assert.match(readFileSync(p.log, "utf8"), /^SUBMIT Run ~\/\.dispatch\/dispatch-recv: 1 unread medium\+ message\(s\), oldest m1 from coord, 15 min/m, o1);
  assert.equal(sent.length, 1); assert.equal(sent[0].to, "coord"); assert.equal(sent[0].priority, "low"); assert.equal(sent[0].from, "sender");
  await watchdog(fleet);                                        // same oldest message: no second poke, no second info
  await sleep(300);
  assert.equal(readFileSync(p.log, "utf8").split("\n").filter(Boolean).length, 1);
  assert.equal(sent.length, 1);
  await watchdog(fleet, ["--min-age", "1"]);                    // still unread and idle after the poke -> escalate
  assert.equal(sent.length, 2); assert.equal(sent[1].priority, "medium"); assert.match(sent[1].body, /still idle .* after the poke/);
  await watchdog(fleet, ["--min-age", "1"]);
  assert.equal(sent.length, 2, "one escalation only");
});

test("busy pane: never typed into, nothing sent", { skip }, async () => {
  rmSync(join(dir, "state.json"), { force: true }); sent = [];
  const p = await pane(true);
  inbox = { tbusy: [msg("m2", 3600)] };
  const o = await watchdog({ busy: { token: "tbusy", runtime: "claude", pane: p.id } });
  await sleep(300);
  assert.equal(readFileSync(p.log, "utf8"), "", o); assert.equal(sent.length, 0);
});

test("young mail or no mail: nothing", { skip }, async () => {
  rmSync(join(dir, "state.json"), { force: true }); sent = [];
  const p = await pane(false);
  inbox = { tyoung: [msg("m3", 30)] };
  await watchdog({ young: { token: "tyoung", runtime: "claude", pane: p.id } });
  await sleep(300);
  assert.equal(readFileSync(p.log, "utf8"), ""); assert.equal(sent.length, 0);
});

test("agent not running in the pane: no keystroke; one medium escalation after --min-age blocked", { skip }, async () => {
  rmSync(join(dir, "state.json"), { force: true }); sent = [];
  const p = await pane(false, process.execPath);               // pane_current_command = node, the seat expects claude
  inbox = { tdead: [msg("m4", 900)] };
  const fleet = { dead: { token: "tdead", runtime: "claude", pane: p.id } };
  await watchdog(fleet, ["--min-age", "2"]);
  assert.equal(sent.length, 0);
  await sleep(2500);
  await watchdog(fleet, ["--min-age", "2"]);
  assert.equal(readFileSync(p.log, "utf8"), "");
  assert.equal(sent.length, 1); assert.equal(sent[0].priority, "medium"); assert.match(sent[0].body, /agent not running/);
});
