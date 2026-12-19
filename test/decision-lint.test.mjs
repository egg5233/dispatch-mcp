// dispatch-decision lint (T-20261219-09): an item whose option labels begin with an option key, whose --recommend
// is not an option, or whose --default does not name an option is refused before anything is sent; a good item is
// printed back as the page shows it. A tiny fake server; needs only python3.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "cli", "dispatch-decision");
let srv, url, home, posts = [], item = null;

before(async () => {
  home = mkdtempSync(join(tmpdir(), "ddl-"));
  srv = createServer((req, res) => {
    let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      if (req.method === "POST") {
        const b = JSON.parse(body || "{}"); posts.push({ url: req.url, b });
        const opts = (b.options || item?.options || []).map((o, i) => ({ key: (o.key || String.fromCharCode(65 + i)).toUpperCase(), label: o.label, consequence: o.consequence || "" }));
        item = { id: "D-1", status: "open", title: b.title || item?.title, question: b.question || item?.question || "", options: opts,
          recommend: b.recommend ?? item?.recommend ?? null, default_action: b.default_action ?? item?.default_action ?? null, evidence: [],
          curator: "coord", created_at_display: "2026-12-19 09:00:00+08", events: [] };
        return res.end(JSON.stringify({ decision: item }));
      }
      res.end(JSON.stringify(item || {}));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${srv.address().port}`;
});
after(() => { srv.close(); rmSync(home, { recursive: true, force: true }); });

function cli(...args) {
  const env = { ...process.env, DISPATCH_HOME: home, DISPATCH_URL: url, DISPATCH_TOKEN: "t", DISPATCH_HANDLE: "coord" };
  delete env.TMUX_PANE;
  const p = spawn("python3", [CLI, ...args], { env });
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d)); p.stderr.on("data", (d) => (err += d));
  return new Promise((r) => p.on("close", (code) => r({ code, out, err })));
}
const base = ["create", "--title", "T", "--question", "Q?", "--no-notify"];

test("D-20261219-01 shape (A labelled B, B labelled A) is refused, nothing sent", async () => {
  posts = [];
  const r = await cli(...base, "--option", "B|keep", "--option", "A|switch", "--default", "B");
  assert.equal(r.code, 2); assert.equal(posts.length, 0);
  assert.match(r.err, /option A's label 'B' begins with option key B/);
  assert.match(r.err, /option B's label 'A' begins with option key A/);
});

test("own key, bracketed key and 'Option X' prefixes are refused; words that merely start with the letter pass", async () => {
  posts = [];
  for (const lab of ["A. keep", "(B) x", "Option B", "選項 B"]) {
    const r = await cli(...base, "--option", `${lab}|c`, "--option", "Other|d");
    assert.equal(r.code, 2, lab); assert.match(r.err, /begins with/, lab);
  }
  assert.equal(posts.length, 0);
  const ok = await cli(...base, "--option", "All recommended|c", "--option", "Answer item by item|d", "--option", "A rerun|e",
    "--option", "B-tier GPUs|f", "--recommend", "a", "--default", "B: wait");
  assert.equal(ok.code, 0, ok.err); assert.equal(posts.length, 1);
});

test("--recommend and --default must name an option; --default-free allows a non-option default", async () => {
  posts = [];
  let r = await cli(...base, "--option", "Keep|c", "--option", "Switch|d", "--recommend", "C");
  assert.equal(r.code, 2); assert.match(r.err, /--recommend 'C' is not an option key \(A, B\)/);
  r = await cli(...base, "--option", "Keep|c", "--option", "Switch|d", "--default", "Nothing rented");
  assert.equal(r.code, 2); assert.match(r.err, /--default 'Nothing rented' does not begin with an option key/);
  r = await cli(...base, "--option", "Keep|c", "--option", "Switch|d", "--default", "C：later");
  assert.equal(r.code, 2);
  assert.equal(posts.length, 0);
  r = await cli(...base, "--option", "Keep|c", "--option", "Switch|d", "--default", "Nothing rented", "--default-free");
  assert.equal(r.code, 0, r.err); assert.equal(posts.length, 1);
  assert.equal(posts[0].b["default-free"], undefined, "the CLI-only flag is not sent");
});

test("a good item is printed as the page shows it", async () => {
  const r = await cli(...base, "--option", "Keep gate o|stay", "--option", "Switch to gate p|move", "--recommend", "B", "--default", "A");
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^ {2}A\. Keep gate o {2}→ stay$/m);
  assert.match(r.out, /^ {2}B\. Switch to gate p {2}→ move$/m);
  assert.match(r.out, /^recommend: {2}B$/m);
  assert.match(r.out, /^default: {4}A$/m);
});

test("update with only --default is checked against the item's existing options", async () => {
  posts = [];
  let r = await cli("update", "D-1", "--default", "C");
  assert.equal(r.code, 2); assert.match(r.err, /\(A, B\)/); assert.equal(posts.length, 0);
  r = await cli("update", "D-1", "--default", "B");
  assert.equal(r.code, 0, r.err); assert.equal(posts.length, 1);
});
