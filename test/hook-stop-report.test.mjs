// Stop hook (cli/hook.sh Stop): unread medium+ mail always blocks; an open task blocks only when its state changed
// since the seat's last report (T-20261219-09). Before, every turn of a seat holding a task was blocked for a
// [STATE] report. A tiny fake dispatch server; needs only python3 + bash.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = process.env.DISPATCH_TEST_HOOK || join(ROOT, "cli", "hook.sh");
let srv, url, home, digest;
const SESSION = "11111111-2222-3333-4444-666666666666";

before(async () => {
  home = mkdtempSync(join(tmpdir(), "dispatch-stop-test-"));
  srv = createServer((req, res) => {
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(req.url.startsWith("/hook/digest") ? digest : { ok: true }));
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); rmSync(home, { recursive: true, force: true }); });

function hook(event, extraEnv = {}) {
  const env = { ...process.env, DISPATCH_HOME: home, DISPATCH_URL: url, DISPATCH_TOKEN: "t", DISPATCH_HANDLE: "seat", ...extraEnv };
  delete env.TMUX_PANE;
  const p = spawn("bash", ["-c", `${HOOK} ${event}; exit $?`], { env, stdio: ["pipe", "pipe", "pipe"] });
  p.stdin.end(JSON.stringify({ session_id: SESSION, hook_event_name: event }));
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
  return new Promise((r) => p.on("exit", (code) => r({ code, out, err })));
}

const task = (id, status = "open", acked = false) => ({ id, title: id, from_user: "coord", status, acked_at: acked ? "x" : null });
const D = ({ tasks = [], unread = 0, lastReport = "2026-01-01 00:00:00", reportedSince = false }) => ({
  server_time: "2026-01-01 01:00:00",
  unread: { total: unread, by_priority: unread ? { medium: unread } : {}, items: unread ? [{ id: "m1", from_user: "coord", type: "info", priority: "medium", summary: "x" }] : [] },
  open_tasks: tasks, last_report_at: lastReport, reported_since: reportedSince,
});

// one turn: UserPromptSubmit records the turn start, then Stop
async function turn(d, env) { digest = d; await hook("UserPromptSubmit", env); return hook("Stop", env); }

test("unchanged open task: no block; a new task, a status change or a closed one: block until reported", async () => {
  const t1 = task("T-1");
  assert.equal((await turn(D({ tasks: [t1] }))).code, 0, "first sight is the baseline");
  assert.equal((await turn(D({ tasks: [t1] }))).code, 0, "unchanged: no forced report");
  const r = await turn(D({ tasks: [t1, task("T-2")] }));
  assert.equal(r.code, 2); assert.match(r.err, /state changed since your last report \(new\/changed: T-2:open:-\)/);
  assert.equal((await turn(D({ tasks: [t1, task("T-2")] }))).code, 2, "still unreported: blocks again next turn");
  assert.equal((await turn(D({ tasks: [t1, task("T-2")], lastReport: "2026-01-01 00:30:00", reportedSince: true }))).code, 0, "reported this turn");
  assert.equal((await turn(D({ tasks: [t1, task("T-2")], lastReport: "2026-01-01 00:30:00" }))).code, 0, "after the report: quiet");
  assert.equal((await turn(D({ tasks: [t1, task("T-2", "in_progress")], lastReport: "2026-01-01 00:30:00" }))).code, 2, "status change");
  assert.equal((await turn(D({ tasks: [t1, task("T-2", "in_progress")], lastReport: "2026-01-01 00:40:00" }))).code, 0, "a report seen late is a baseline");
  assert.equal((await turn(D({ tasks: [t1], lastReport: "2026-01-01 00:40:00" }))).code, 2, "a task closed by coord");
});

test("unread medium+ mail always blocks, task change or not", async () => {
  const r = await turn(D({ tasks: [task("T-9")], unread: 1, lastReport: "2026-01-01 02:00:00" }));
  assert.equal(r.code, 2); assert.match(r.err, /1 unread dispatch message\(s\) at medium\+/);
});

test("DISPATCH_STOP_REPORT=every restores the every-turn rule", async () => {
  const d = D({ tasks: [task("T-3")], lastReport: "2026-01-01 03:00:00" });
  assert.equal((await turn(d)).code, 0);   // baseline (default rule)
  const r = await turn(d, { DISPATCH_STOP_REPORT: "every" });
  assert.equal(r.code, 2); assert.match(r.err, /every-turn rule/);
});
