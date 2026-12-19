// "Decisions needed" — a curated list of questions only the human can answer.
//
// Agents never block on the user: they take a reversible default, keep working, and raise
// the question to their coordinator. The coordinator (the single curator) files it here
// with `dispatch-decision create`. The human reads the item on the dashboard page
// /decisions, picks an option or types an answer, and the answer goes back to the curator
// as a dispatch message, stored verbatim with a timestamp.
//
// Optional Telegram notice on every NEW item: one line (title only) plus a link. The bot
// token and chat id live in a host-local file, never in this repo:
//   $DISPATCH_TELEGRAM_CONFIG, default ~/.dispatch/telegram.json, mode 600:
//   {"bot_token": "...", "chat_id": "...", "dashboard_url": "http://<host>:7900", "api_base": "https://api.telegram.org"}
// The file is read at send time, so creating or editing it needs no server restart.

import express from "express";
import { readFileSync, statSync, existsSync, openSync, readSync, closeSync } from "fs";
import { homedir } from "os";
import { join, basename, isAbsolute } from "path";
import { localDateStamp, toDisplayTz } from "./tz.js";

export const DECISION_STATUSES = ["open", "answered", "superseded", "expired", "closed"];
const TEXT_MAX = 4000;          // any one text field
const ANSWER_MAX = 4000;        // the human's free text (stored verbatim)
const MSG_MAX = 1500;           // dispatch body limit (server BODY_MAX_CHARS)
const EVIDENCE_MAX_BYTES = 2 << 20;

const FIELDS = ["title", "question", "why_user", "recommend", "rationale", "default_action", "default_at",
  "blocked", "burning", "raised_by", "project"];

export function mountDecisions(app, deps) {
  const { db, requireJwt, httpIdentity, handleSend, listProjects, getSetting, projectOf } = deps;

  db.exec(`
    CREATE TABLE IF NOT EXISTS decisions (
      id TEXT PRIMARY KEY,
      project TEXT,
      title TEXT NOT NULL,
      question TEXT NOT NULL,
      why_user TEXT,
      options TEXT NOT NULL DEFAULT '[]',
      recommend TEXT,
      rationale TEXT,
      default_action TEXT,
      default_at TEXT,
      blocked TEXT,
      burning TEXT,
      urgent INTEGER NOT NULL DEFAULT 0,
      raised_by TEXT,
      curator TEXT NOT NULL,
      evidence TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'open',
      status_note TEXT,
      supersedes TEXT,
      superseded_by TEXT,
      answer_choice TEXT,
      answer_text TEXT,
      answered_by TEXT,
      answered_at TEXT,
      answer_msg_id TEXT,
      notified_at TEXT,
      notify_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_decisions_status ON decisions(status, created_at);
    CREATE TABLE IF NOT EXISTS decision_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      decision_id TEXT NOT NULL,
      at TEXT NOT NULL DEFAULT (datetime('now')),
      actor TEXT,
      action TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_decision_events ON decision_events(decision_id, id);
  `);

  const st = {
    get: db.prepare(`SELECT * FROM decisions WHERE id = ?`),
    byStatus: db.prepare(`SELECT * FROM decisions WHERE status = ? ORDER BY urgent DESC, created_at ASC`),
    recent: db.prepare(`SELECT * FROM decisions ORDER BY created_at DESC LIMIT ?`),
    countOpen: db.prepare(`SELECT COUNT(*) AS n, SUM(urgent) AS u FROM decisions WHERE status = 'open'`),
    lastIdOfDay: db.prepare(`SELECT id FROM decisions WHERE id LIKE ? ORDER BY CAST(substr(id, 12) AS INTEGER) DESC LIMIT 1`),
    event: db.prepare(`INSERT INTO decision_events (decision_id, actor, action, detail) VALUES (?, ?, ?, ?)`),
    events: db.prepare(`SELECT * FROM decision_events WHERE decision_id = ? ORDER BY id ASC`),
  };

  // ── helpers ──────────────────────────────────────────────────────
  function curators() {
    const s = getSetting("decision_curators");
    if (s) return s.split(",").map((x) => x.trim()).filter(Boolean);
    return [...new Set(listProjects().map((p) => p.coordinator).filter(Boolean))];
  }
  function isCurator(h) { return curators().includes(h); }

  function clip(v, max = TEXT_MAX) {
    if (v === undefined || v === null) return null;
    const s = String(v).trim();
    if (!s) return null;
    return [...s].length > max ? null : s;   // caller rejects over-long input explicitly
  }
  function tooLong(v, max = TEXT_MAX) { return v != null && [...String(v)].length > max; }

  function normOptions(raw) {
    if (raw === undefined || raw === null) return { value: undefined };
    if (!Array.isArray(raw)) return { error: "options must be an array" };
    const out = [];
    const seen = new Set();
    raw.forEach((o, i) => {
      if (typeof o === "string") o = { label: o };
      const key = String(o.key || String.fromCharCode(65 + i)).trim().toUpperCase();
      out.push({ key, label: String(o.label || "").trim(), consequence: String(o.consequence || "").trim() });
      seen.add(key);
    });
    if (seen.size !== out.length) return { error: "option keys must be unique" };
    if (out.some((o) => !o.label)) return { error: "every option needs a label" };
    if (out.some((o) => tooLong(o.label, 500) || tooLong(o.consequence, 2000))) return { error: "option label ≤ 500, consequence ≤ 2000 chars" };
    return { value: out };
  }
  function normEvidence(raw) {
    if (raw === undefined || raw === null) return { value: undefined };
    if (!Array.isArray(raw)) return { error: "evidence must be an array of absolute paths or http(s) URLs" };
    const out = [];
    for (const e of raw) {
      const s = String(e || "").trim();
      if (!s) continue;
      if (!/^https?:\/\//.test(s) && !isAbsolute(s)) return { error: `evidence '${s}' must be an absolute path or an http(s) URL` };
      out.push(s);
    }
    return { value: out };
  }

  function nextId() {
    const day = localDateStamp();
    const last = st.lastIdOfDay.get(`D-${day}-%`);
    const n = last ? parseInt(last.id.slice(11), 10) + 1 : 1;
    return `D-${day}-${String(n).padStart(2, "0")}`;
  }

  function present(row) {
    if (!row) return null;
    return {
      ...row,
      urgent: !!row.urgent,
      options: JSON.parse(row.options || "[]"),
      evidence: JSON.parse(row.evidence || "[]"),
      created_at_display: toDisplayTz(row.created_at),
      updated_at_display: toDisplayTz(row.updated_at),
      answered_at_display: row.answered_at ? toDisplayTz(row.answered_at) : null,
      notified_at_display: row.notified_at ? toDisplayTz(row.notified_at) : null,
    };
  }

  // Validate the editable fields of a create/update body. Returns {error} or {set: {...}}.
  function readFields(b, { creating }) {
    const set = {};
    for (const f of FIELDS) {
      if (b[f] === undefined) continue;
      if (tooLong(b[f])) return { error: `${f} is longer than ${TEXT_MAX} characters` };
      set[f] = clip(b[f]);
    }
    if (set.title !== undefined && set.title && [...set.title].length > 200) return { error: "title ≤ 200 characters" };
    const opts = normOptions(b.options);
    if (opts.error) return { error: opts.error };
    if (opts.value !== undefined) set.options = JSON.stringify(opts.value);
    const ev = normEvidence(b.evidence);
    if (ev.error) return { error: ev.error };
    if (ev.value !== undefined) set.evidence = JSON.stringify(ev.value);
    if (b.urgent !== undefined && b.urgent !== null) set.urgent = b.urgent ? 1 : 0;
    if (creating) {
      if (!set.title) return { error: "title is required" };
      if (!set.question) return { error: "question is required" };
      // urgent defaults to "a rental is burning or work is blocked"
      if (set.urgent === undefined) set.urgent = set.burning || set.blocked ? 1 : 0;
    }
    const optList = set.options !== undefined ? JSON.parse(set.options) : null;
    if (set.recommend && optList && optList.length && !optList.some((o) => o.key === String(set.recommend).toUpperCase())) {
      return { error: `recommend '${set.recommend}' is not one of the option keys` };
    }
    if (set.recommend) set.recommend = String(set.recommend).toUpperCase();
    return { set };
  }

  function insertItem(set, curator) {
    const id = nextId();
    const row = { project: projectOf(curator), why_user: null, options: "[]", recommend: null, rationale: null,
      default_action: null, default_at: null, blocked: null, burning: null, urgent: 0, raised_by: null,
      evidence: "[]", supersedes: null, ...set, id, curator };
    db.prepare(`INSERT INTO decisions (id, project, title, question, why_user, options, recommend, rationale,
                  default_action, default_at, blocked, burning, urgent, raised_by, curator, evidence, supersedes)
                VALUES (@id, @project, @title, @question, @why_user, @options, @recommend, @rationale,
                  @default_action, @default_at, @blocked, @burning, @urgent, @raised_by, @curator, @evidence, @supersedes)`).run(row);
    st.event.run(id, curator, "create", JSON.stringify({ title: row.title, urgent: !!row.urgent, supersedes: row.supersedes }));
    return st.get.get(id);
  }

  function updateItem(id, set, actor, action = "update") {
    const keys = Object.keys(set);
    if (!keys.length) return st.get.get(id);
    db.prepare(`UPDATE decisions SET ${keys.map((k) => `${k} = @${k}`).join(", ")}, updated_at = datetime('now') WHERE id = @id`)
      .run({ ...set, id });
    st.event.run(id, actor, action, JSON.stringify(set));
    return st.get.get(id);
  }

  // ── Telegram ─────────────────────────────────────────────────────
  function tgConfigPath() { return process.env.DISPATCH_TELEGRAM_CONFIG || join(homedir(), ".dispatch", "telegram.json"); }
  function tgConfig() {
    const p = tgConfigPath();
    if (!existsSync(p)) return { error: `no Telegram config at ${p}` };
    try {
      const c = JSON.parse(readFileSync(p, "utf-8"));
      if (!c.bot_token || !c.chat_id) return { error: `${p} needs bot_token and chat_id` };
      if (c.enabled === false) return { error: `Telegram disabled in ${p} (enabled=false)` };
      return { cfg: c };
    } catch (e) {
      return { error: `${p}: ${e.message}` };
    }
  }
  function itemLink(cfg, id) {
    if (!cfg.dashboard_url) return "";
    // dashboard_url may be the dashboard root or the /decisions page itself
    return String(cfg.dashboard_url).replace(/\/+$/, "").replace(/\/decisions$/, "") + "/decisions" + (id ? "#" + encodeURIComponent(id) : "");
  }
  async function tgSend(text) {
    const { cfg, error } = tgConfig();
    if (error) return { ok: false, error };
    const base = String(cfg.api_base || "https://api.telegram.org").replace(/\/+$/, "");
    try {
      const r = await fetch(`${base}/bot${cfg.bot_token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: cfg.chat_id, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(15000),
      });
      const b = await r.json().catch(() => ({}));
      if (!r.ok || !b.ok) return { ok: false, error: `Telegram HTTP ${r.status}: ${String(b.description || "").slice(0, 200)}` };
      return { ok: true, message_id: b.result && b.result.message_id };
    } catch (e) {
      // never echo the request URL: it carries the bot token
      return { ok: false, error: `Telegram send failed: ${e.name === "TimeoutError" ? "timeout" : (e.cause && e.cause.code) || e.name}` };
    }
  }
  // One line, the title only — nothing else about the project, no hosts, no secrets.
  function notifyNew(item) {
    const { cfg } = tgConfig();
    const link = cfg ? itemLink(cfg, item.id) : "";
    const text = `${item.urgent ? "🔴 URGENT decision needed" : "🟡 Decision needed"}: ${item.title} (${item.id})${link ? "\n" + link : ""}`;
    tgSend(text).then((r) => {
      updateItem(item.id, r.ok ? { notified_at: new Date().toISOString().replace("T", " ").slice(0, 19), notify_error: null }
        : { notify_error: r.error }, "server", r.ok ? "notified" : "notify_failed");
      if (!r.ok) console.error(`[decisions] notify ${item.id}: ${r.error}`);
    });
  }

  // ── bearer API (the curator CLI) ─────────────────────────────────
  const json = express.json({ limit: "256kb" });
  function curatorOnly(req, res) {
    const who = httpIdentity(req, res);
    if (!who) return null;
    if (!isCurator(who)) {
      res.status(403).json({ error: `only a curator may change decisions (curators: ${curators().join(", ")}); agents raise questions to their coordinator` });
      return null;
    }
    return who;
  }
  function openOr409(res, row) {
    if (!row) { res.status(404).json({ error: "no such decision" }); return false; }
    if (row.status !== "open") { res.status(409).json({ error: `${row.id} is ${row.status}, not open` }); return false; }
    return true;
  }

  app.get("/decision/list", (req, res) => {
    if (!httpIdentity(req, res)) return;
    const s = String(req.query.status || "open");
    const rows = s === "all" ? st.recent.all(parseInt(req.query.limit || "100", 10) || 100) : st.byStatus.all(s);
    res.json({ status: s, curators: curators(), decisions: rows.map(present) });
  });

  app.get("/decision/:id", (req, res) => {
    if (!httpIdentity(req, res)) return;
    const row = st.get.get(req.params.id);
    if (!row) return res.status(404).json({ error: "no such decision" });
    res.json({ ...present(row), events: st.events.all(row.id).map((e) => ({ ...e, at_display: toDisplayTz(e.at) })) });
  });

  app.post("/decision/create", json, (req, res) => {
    const who = curatorOnly(req, res);
    if (!who) return;
    const b = req.body || {};
    const r = readFields(b, { creating: true });
    if (r.error) return res.status(400).json({ error: r.error });
    const item = insertItem(r.set, who);
    if (b.notify !== false) notifyNew(present(item));
    res.json({ ok: true, decision: present(item), notify: b.notify !== false });
  });

  app.post("/decision/:id/update", json, (req, res) => {
    const who = curatorOnly(req, res);
    if (!who) return;
    const row = st.get.get(req.params.id);
    if (!openOr409(res, row)) return;
    const r = readFields(req.body || {}, { creating: false });
    if (r.error) return res.status(400).json({ error: r.error });
    if (r.set.title === null || r.set.question === null) return res.status(400).json({ error: "title and question cannot be emptied" });
    res.json({ ok: true, decision: present(updateItem(row.id, r.set, who)) });
  });

  // supersede <id>: either point at an existing item (by=<id>) or create the replacement here.
  app.post("/decision/:id/supersede", json, (req, res) => {
    const who = curatorOnly(req, res);
    if (!who) return;
    const row = st.get.get(req.params.id);
    if (!openOr409(res, row)) return;
    const b = req.body || {};
    let repl;
    if (b.by) {
      repl = st.get.get(String(b.by));
      if (!repl) return res.status(404).json({ error: `no such decision ${b.by}` });
      if (repl.id === row.id) return res.status(400).json({ error: "an item cannot supersede itself" });
      updateItem(repl.id, { supersedes: row.id }, who, "link_supersedes");
    } else {
      // the replacement starts as a copy of the old item, with the body's fields on top
      const base = present(row);
      const merged = { title: base.title, question: base.question, why_user: base.why_user, options: base.options,
        recommend: base.recommend, rationale: base.rationale, default_action: base.default_action, default_at: base.default_at,
        blocked: base.blocked, burning: base.burning, raised_by: base.raised_by, project: base.project, evidence: base.evidence,
        urgent: base.urgent, ...b };
      const r = readFields(merged, { creating: true });
      if (r.error) return res.status(400).json({ error: r.error });
      repl = insertItem({ ...r.set, supersedes: row.id }, who);
      if (b.notify !== false) notifyNew(present(repl));
    }
    const old = updateItem(row.id, { status: "superseded", superseded_by: repl.id, status_note: clip(b.note) }, who, "supersede");
    res.json({ ok: true, superseded: present(old), decision: present(st.get.get(repl.id)) });
  });

  app.post("/decision/:id/close", json, (req, res) => {
    const who = curatorOnly(req, res);
    if (!who) return;
    const row = st.get.get(req.params.id);
    if (!row) return res.status(404).json({ error: "no such decision" });
    const b = req.body || {};
    const status = String(b.status || "closed");
    if (!["closed", "expired"].includes(status)) return res.status(400).json({ error: "close status must be closed or expired" });
    if (!["open", "answered"].includes(row.status)) return res.status(409).json({ error: `${row.id} is ${row.status}` });
    if (status === "expired" && row.status !== "open") return res.status(409).json({ error: "only an open item can expire (its default applies)" });
    res.json({ ok: true, decision: present(updateItem(row.id, { status, status_note: clip(b.note) }, who, status === "expired" ? "expire" : "close")) });
  });

  app.post("/decision/notify-test", json, async (req, res) => {
    const who = curatorOnly(req, res);
    if (!who) return;
    const { cfg, error } = tgConfig();
    if (error) return res.status(400).json({ ok: false, error, config_path: tgConfigPath() });
    const r = await tgSend(`✅ dispatch decisions: Telegram test${cfg.dashboard_url ? "\n" + itemLink(cfg, "") : ""}`);
    res.status(r.ok ? 200 : 502).json(r);
  });

  // ── dashboard (JWT) ─────────────────────────────────────────────
  app.get("/api/decision-items", requireJwt, (req, res) => {
    const s = String(req.query.status || "open");
    const rows = s === "all" ? st.recent.all(200) : st.byStatus.all(s);
    const c = st.countOpen.get();
    res.json({ status: s, open: c.n || 0, urgent: c.u || 0, decisions: rows.map(present) });
  });

  app.get("/api/decision-items/:id/events", requireJwt, (req, res) => {
    res.json({ events: st.events.all(req.params.id).map((e) => ({ ...e, at_display: toDisplayTz(e.at) })) });
  });

  // Read an evidence FILE listed on the item (only those exact paths, read-only, ≤ 2 MiB shown).
  app.get("/api/decision-items/:id/evidence/:n", requireJwt, (req, res) => {
    const row = st.get.get(req.params.id);
    if (!row) return res.status(404).json({ error: "no such decision" });
    const ev = JSON.parse(row.evidence || "[]")[parseInt(req.params.n, 10)];
    if (!ev || /^https?:\/\//.test(ev)) return res.status(404).json({ error: "no such evidence file" });
    let s;
    try { s = statSync(ev); } catch { return res.status(404).json({ error: `${ev} no longer exists` }); }
    if (!s.isFile()) return res.status(400).json({ error: `${ev} is not a regular file` });
    const n = Math.min(s.size, EVIDENCE_MAX_BYTES);
    const buf = Buffer.alloc(n);
    const fd = openSync(ev, "r");
    try { readSync(fd, buf, 0, n, 0); } finally { closeSync(fd); }
    res.set("Content-Disposition", `inline; filename="${basename(ev).replace(/"/g, "")}"`);
    res.set("X-Content-Type-Options", "nosniff");
    res.type("text/plain; charset=utf-8").send(buf.toString("utf-8") + (s.size > n ? `\n\n… [truncated: ${s.size} bytes, first ${n} shown]` : ""));
  });

  // The human answers: an option key and/or free text. Stored verbatim, sent to the curator.
  app.post("/api/decision-items/:id/answer", requireJwt, express.json({ limit: "64kb" }), (req, res) => {
    const row = st.get.get(req.params.id);
    if (!row) return res.status(404).json({ error: "找不到這個決策項目" });
    if (row.status !== "open") return res.status(409).json({ error: `${row.id} 已是 ${row.status}，請重新整理頁面` });
    const b = req.body || {};
    const options = JSON.parse(row.options || "[]");
    const choice = b.choice ? String(b.choice).trim().toUpperCase() : null;
    const text = typeof b.text === "string" && b.text.trim() ? b.text : null;   // verbatim: no trim stored
    if (!choice && !text) return res.status(400).json({ error: "請選一個選項或輸入回覆" });
    if (choice && !options.some((o) => o.key === choice)) return res.status(400).json({ error: `沒有選項 ${choice}` });
    if (text && [...text].length > ANSWER_MAX) return res.status(400).json({ error: `回覆最多 ${ANSWER_MAX} 字` });
    const opt = choice ? options.find((o) => o.key === choice) : null;
    const who = req.user.handle;
    const answeredAt = new Date().toISOString().replace("T", " ").slice(0, 19);

    const head = `[DECISION ANSWERED] ${row.id} ${row.title}\n` +
      (opt ? `choice: ${opt.key} — ${opt.label}${row.recommend ? (opt.key === row.recommend ? " (= recommendation)" : ` (recommendation was ${row.recommend})`) : ""}\n` : "choice: (none, free text only)\n");
    const tail = `\n(answered on the dashboard by ${who} at ${toDisplayTz(answeredAt)}; full item: dispatch-decision show ${row.id})`;
    let body = head + (text ? `answer (verbatim):\n${text}` : "") + tail;
    if ([...body].length > MSG_MAX) {
      const room = MSG_MAX - [...head].length - [...tail].length - 80;
      body = head + `answer (verbatim, first ${room} chars; the full text is stored on the item):\n` + [...text].slice(0, room).join("") + "…" + tail;
    }
    const sent = handleSend(who, { to: row.curator, type: "info", priority: "high", body });
    if (sent.status !== 200) return res.status(502).json({ error: `答案已收到但無法送給 ${row.curator}: ${sent.body && sent.body.error}` });
    const item = updateItem(row.id, { status: "answered", answer_choice: choice, answer_text: text, answered_by: who,
      answered_at: answeredAt, answer_msg_id: sent.body.id }, who, "answer");
    res.json({ ok: true, decision: present(item), message_id: sent.body.id, to: row.curator });
  });

  const pageHtml = readFileSync(join(deps.srcDir, "decisions.html"), "utf-8");
  app.get("/decisions", requireJwt, (req, res) => res.type("html").send(pageHtml));

  return { notifyNew, tgSend, curators };
}
