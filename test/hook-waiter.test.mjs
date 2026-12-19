// The async "Wait" Stop hook (cli/hook.sh Wait): one waiter per session.
// Each new waiter retires the previous one with SIGTERM; a retired waiter must
// exit 0 (newer Claude Code prints any non-zero async hook exit as
// "Stop hook failed"), while an unexpected SIGTERM still exits non-zero and a
// message still wakes the session with exit 2.
// Uses a tiny fake dispatch server, so it needs only python3 + bash.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HOOK = process.env.DISPATCH_TEST_HOOK || join(ROOT, "cli", "hook.sh"); // override to test another copy
let srv, url, home;
let pending = [];        // open /msg/wait responses
let waitCalls = 0;

before(async () => {
  home = mkdtempSync(join(tmpdir(), "dispatch-hook-test-"));
  srv = createServer((req, res) => {
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url.startsWith("/msg/wait")) { waitCalls++; pending.push(json); return; }
    if (req.url.startsWith("/hook/digest")) {
      return json({ server_time: "2026-01-01 00:00:00", unread: { total: 1, by_priority: { high: 1 },
        items: [{ id: "m1", from_user: "coord", type: "task", priority: "high", summary: "wake up" }] }, open_tasks: [] });
    }
    req.resume(); json({ ok: true });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${srv.address().port}`;
});

after(() => {
  for (const p of pending) try { p({ count: 0, messages: [] }); } catch {}
  srv.close();
  rmSync(home, { recursive: true, force: true });
});

const SESSION = "11111111-2222-3333-4444-555555555555";
const pidFile = () => join(home, "state", `tester-${SESSION}.wait.pid`);
const env = () => {
  const e = { ...process.env, DISPATCH_HOME: home, DISPATCH_URL: url, DISPATCH_TOKEN: "t", DISPATCH_HANDLE: "tester",
              DISPATCH_WAIT_TOTAL_S: "60" };
  delete e.TMUX_PANE;
  return e;
};

// Run a hook event the way Claude Code does: through a shell, stdin = hook JSON.
function runHook(event) {
  const p = spawn("bash", ["-c", `${HOOK} ${event}; exit $?`], { env: env(), stdio: ["pipe", "pipe", "pipe"] });
  p.stdin.end(JSON.stringify({ session_id: SESSION, hook_event_name: "Stop" }));
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  p.done = new Promise((r) => p.on("exit", (code, sig) => r({ code, sig, out, err })));
  return p;
}

async function until(fn, ms = 5000) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 25));
  }
}
const currentPid = () => (existsSync(pidFile()) ? Number(readFileSync(pidFile(), "utf8").trim()) : 0);

test("a replaced waiter exits 0 quietly; a message wakes the current one with exit 2", async () => {
  const a = runHook("Wait");
  await until(() => waitCalls === 1);
  const pidA = currentPid();
  assert.ok(pidA > 0);

  const b = runHook("Wait");
  const ra = await a.done;
  assert.equal(ra.code, 0, `replaced waiter must exit 0, got ${ra.code}/${ra.sig} stderr=${ra.err}`);
  assert.doesNotMatch(ra.err, /Terminated/);
  await until(() => waitCalls === 2);
  assert.notEqual(currentPid(), pidA);

  // a medium+ message arrives -> exactly the current waiter wakes, exit 2
  pending.shift(); // A's dead connection
  pending.shift()({ count: 1, messages: [{ id: "m1" }] });
  const rb = await b.done;
  assert.equal(rb.code, 2);
  assert.match(rb.out, /\[dispatch wake\]/);
  assert.match(readFileSync(join(home, "state", "wait.log"), "utf8"), /replaced -> exit 0/);
});

test("an unexpected SIGTERM on the current waiter still exits non-zero", async () => {
  pending = [];
  const before = waitCalls;
  const c = runHook("Wait");
  await until(() => waitCalls === before + 1);
  process.kill(currentPid(), "SIGTERM");
  const rc = await c.done;
  assert.notEqual(rc.code, 0, "a real kill must stay visible");
});

test("SessionEnd retires the waiter with exit 0", async () => {
  pending = [];
  const before = waitCalls;
  const d = runHook("Wait");
  await until(() => waitCalls === before + 1);
  const end = runHook("SessionEnd");
  const [rd, re] = await Promise.all([d.done, end.done]);
  assert.equal(re.code, 0);
  assert.equal(rd.code, 0, `stderr=${rd.err}`);
  assert.equal(currentPid(), 0);
});
