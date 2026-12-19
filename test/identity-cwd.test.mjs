// dispatchlib.identity() step 4: a Claude Code session with no $TMUX_PANE (hosted by the background daemon)
// resolves the claude seat whose fleet.json cwd contains its project dir. T-20261219-09.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli");
let home, root;

before(() => {
  home = mkdtempSync(join(tmpdir(), "dic-"));
  root = join(home, "w");
  for (const d of ["a", "a/sub", "a/inner", "b", "shared", "orph"]) mkdirSync(join(root, d), { recursive: true });
  const h = (pane, cwd, runtime = "claude") => ({ token: `tok-${cwd}`, pane, runtime, cwd: join(root, cwd) });
  writeFileSync(join(home, "fleet.json"), JSON.stringify({ handles: {
    seatA: h("%1", "a"), seatInner: h("%2", "a/inner"), seatB: h("%3", "b", "codex"),
    s1: h("%4", "shared"), s2: h("%5", "shared"), gone: h("orphan:gone", "orph"),
  } }));
});
after(() => rmSync(home, { recursive: true, force: true }));

function who(cwd, env = {}) {
  const base = { ...process.env, DISPATCH_HOME: home };
  for (const k of ["TMUX_PANE", "DISPATCH_TOKEN", "DISPATCH_HANDLE", "CLAUDE_PROJECT_DIR", "CLAUDECODE", "DISPATCH_NO_CWD_IDENTITY"]) delete base[k];
  const r = spawnSync("python3", ["-c", "import sys; sys.path.insert(0, sys.argv[1]); import dispatchlib as D; print(D.identity()[0] or '-')", CLI],
    { cwd: join(root, cwd), env: { ...base, ...env }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

test("seat dir and its subdirs resolve inside Claude Code", () => {
  assert.equal(who("a", { CLAUDECODE: "1" }), "seatA");
  assert.equal(who("a/sub", { CLAUDECODE: "1" }), "seatA");
  assert.equal(who("a/inner", { CLAUDECODE: "1" }), "seatInner");     // longest match wins
  assert.equal(who("b", { CLAUDE_PROJECT_DIR: join(root, "a") }), "seatA"); // project dir beats cwd
});

test("never guesses outside Claude Code, for non-claude seats, ties, orphans or when disabled", () => {
  assert.equal(who("a"), "-");
  assert.equal(who("b", { CLAUDECODE: "1" }), "-");
  assert.equal(who("shared", { CLAUDECODE: "1" }), "-");
  assert.equal(who("orph", { CLAUDECODE: "1" }), "-");
  assert.equal(who("a", { CLAUDECODE: "1", DISPATCH_NO_CWD_IDENTITY: "1" }), "-");
});

test("a tmux pane still wins over the directory", () => {
  assert.equal(who("a", { CLAUDECODE: "1", TMUX_PANE: "%3" }), "seatB");
});
