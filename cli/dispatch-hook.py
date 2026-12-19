#!/usr/bin/env python3
"""Claude Code hook body for the dispatch bus (called by hook.sh <event>).

Behaviour per event (spec: DISPATCH-V2-SPEC.md §P1.4):
  SessionStart      digest of unread + open tasks → additionalContext
  UserPromptSubmit  presence=busy; digest → additionalContext; record turn start
  PreToolUse        immediate unread → additionalContext with full text
                    (sender --force → deny the tool call ONCE, unless the call
                    is itself dispatch-recv)
  PostToolUse       immediate unread → additionalContext (full text first time,
                    one-line reminder afterwards)
  Stop              presence=turn_end; unread medium+ → block with summary;
                    open task whose state CHANGED since the seat's last report
                    (a task added, closed, re-statused or acked) and no report
                    this turn → block ("report first"); an unchanged open task
                    no longer forces a [STATE] report every turn (T-20261219-09;
                    a silent idle stall is caught by dispatch-idle-watchdog).
                    DISPATCH_STOP_REPORT=every restores the old every-turn rule.
                    stop_hook_active=true → always allow
  Notification      idle_prompt → presence=idle
  SessionEnd        presence=offline
  Wait              (B′ experiment; run as an async Stop hook with asyncRewake)
                    long-poll /msg/wait?priority=medium+ until a message lands →
                    print the digest and exit 2 so Claude Code re-wakes the
                    session; exit 0 quietly at the deadline (DISPATCH_WAIT_TOTAL_S,
                    default 600). One waiter per session (pid file).

Every server call has a ≤2s timeout; if the server is down we exit 0 silently.
"""
import json
import os
import signal
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.realpath(__file__)))
import dispatchlib as D  # noqa: E402

HTTP_TIMEOUT = float(os.environ.get("DISPATCH_HOOK_TIMEOUT", "2"))
STATE_DIR = os.path.join(D.CFG, "state")
RECV_HINT = "~/.dispatch/dispatch-recv"


def out(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False))
    sys.stdout.flush()


def state_path(handle, session_id):
    return os.path.join(STATE_DIR, "%s-%s.json" % (handle, (session_id or "nosession")[:36]))


def load_state(handle, session_id):
    try:
        with open(state_path(handle, session_id), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {"injected": {}, "denied": {}, "turn_start": None, "blocked_turn": None}


def save_state(handle, session_id, st):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = state_path(handle, session_id) + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(st, f)
        os.replace(tmp, state_path(handle, session_id))
    except OSError:
        pass


def presence(tok, state, session_name):
    try:
        D.http("POST", "/presence", {"state": state, "session": session_name}, token=tok, timeout=min(HTTP_TIMEOUT, 1.5))
    except D.DispatchError:
        pass


def wake(tok, method, ids, detail=None):
    """Fire-and-forget delivery record for the dashboard (P2)."""
    try:
        D.http("POST", "/wake", {"method": method, "message_ids": list(ids)[:50], "detail": detail}, token=tok, timeout=min(HTTP_TIMEOUT, 1.5))
    except D.DispatchError:
        pass


def digest(tok, since=None):
    q = "/hook/digest"
    if since:
        q += "?since=" + since.replace(" ", "%20")
    try:
        st, d = D.http("GET", q, token=tok, timeout=HTTP_TIMEOUT)
    except D.DispatchError:
        return None
    if st != 200 or not d:
        return None
    return d


def fmt_item(i):
    pri = i["priority"].upper() if i["priority"] in ("high", "immediate") else i["priority"]
    flags = []
    if i.get("force"):
        flags.append("[FORCE]")
    if i.get("task_id"):
        flags.append("[%s]" % i["task_id"])
    if i.get("ack") == "yes" or (i.get("ack") == "auto" and i["priority"] in ("high", "immediate")):
        flags.append("[ACK!]")
    return "  %s  %s→you  %s  %s  %s%s" % (
        i["id"], i["from_user"], i["type"], pri, (" ".join(flags) + "  ") if flags else "", i["summary"])


def digest_text(d, handle, header="[dispatch]"):
    u = d["unread"]
    by = u["by_priority"]
    parts = []
    lines = []
    if u["total"]:
        counts = " · ".join("%s %d" % (k, by.get(k, 0)) for k in ("immediate", "high", "medium", "low") if by.get(k))
        lines.append("%s %d unread message(s) for %s (%s). Read them: %s" % (header, u["total"], handle, counts, RECV_HINT))
        for i in u["items"][:15]:
            lines.append(fmt_item(i))
        if u["total"] > 15:
            lines.append("  … %d more (dispatch-recv shows them)" % (u["total"] - 15))
    if d.get("open_tasks"):
        ts = []
        for t in d["open_tasks"]:
            tag = t["status"]
            if t.get("ack_required") and not t.get("acked_at"):
                tag += ", ACK REQUIRED — dispatch-send %s --type ack --re %s \"...\"" % (t["from_user"], t.get("thread_id") or t["id"])
            ts.append("  %s  %s  (%s)" % (t["id"], t["title"], tag))
        lines.append("%s open task(s) assigned to %s — report progress with dispatch-send <from> --type report --state <done|continuing|waiting|blocked> --re <task id> \"...\":" % (header, handle))
        lines.extend(ts)
    if d.get("unacked_required"):
        for m in d["unacked_required"]:
            lines.append("%s message %s from %s still needs your ack: dispatch-send %s --type ack --re %s \"...\"" % (header, m["id"], m["from_user"], m["from_user"], m["id"]))
    return "\n".join(lines)


def immediate_text(d, full_ids):
    """Full text of immediate messages (first time) or a one-line reminder."""
    lines = []
    for m in d.get("immediate") or []:
        if m["id"] in full_ids:
            lines.append("[dispatch IMMEDIATE] %s from %s%s — handle this before anything else, then run %s to mark it read:" % (
                m["id"], m["from_user"], " (FORCE)" if m.get("force") else "", RECV_HINT))
            lines.append(m["body"])
            for a in m.get("attachments") or []:
                lines.append("  📎 %s" % (a.get("path") if isinstance(a, dict) else a))
        else:
            lines.append("[dispatch IMMEDIATE] %s from %s is still unread — run %s now." % (m["id"], m["from_user"], RECV_HINT))
    return "\n".join(lines)


# ── Stop: report only on a change (T-20261219-09) ──────────────────────
# Per HANDLE (not per session: a /clear or a fresh session must not re-demand
# a report): the open-task signature as of the seat's last report.

def _report_path(handle):
    return os.path.join(STATE_DIR, "%s.report-sig.json" % handle)


def task_sig(d):
    return sorted("%s:%s:%s" % (t["id"], t.get("status"), "acked" if t.get("acked_at") else "-")
                  for t in d.get("open_tasks") or [])


def _load_report(handle):
    try:
        with open(_report_path(handle), encoding="utf-8") as f:
            r = json.load(f)
        return r if isinstance(r, dict) else None
    except (OSError, ValueError):
        return None


def note_report(handle, d, force=False):
    """Record the current task signature when the seat reported since we last looked (or on first sight)."""
    rec = _load_report(handle)
    if not force and rec is not None and rec.get("last_report_at") == d.get("last_report_at") and not d.get("reported_since"):
        return rec
    rec = {"last_report_at": d.get("last_report_at"), "sig": task_sig(d), "at": time.time()}
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = _report_path(handle) + ".tmp%d" % os.getpid()
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(rec, f)
        os.replace(tmp, _report_path(handle))
    except OSError:
        pass
    return rec


def task_state_changed(handle, d):
    if os.environ.get("DISPATCH_STOP_REPORT") == "every":
        return True
    rec = _load_report(handle)
    if rec is None or rec.get("last_report_at") != d.get("last_report_at"):
        note_report(handle, d, force=True)   # first sight, or a report we have not seen yet: that is the baseline
        return False
    return task_sig(d) != rec.get("sig")


def task_change_text(handle, d):
    if os.environ.get("DISPATCH_STOP_REPORT") == "every":
        return "every-turn rule"
    old = set((_load_report(handle) or {}).get("sig") or [])
    new = set(task_sig(d))
    parts = ["new/changed: " + ", ".join(sorted(new - old))] if new - old else []
    if old - new:
        parts.append("gone/was: " + ", ".join(sorted(old - new)))
    return "; ".join(parts) or "changed"


def main():
    event = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        inp = json.load(sys.stdin)
    except ValueError:
        inp = {}
    if not isinstance(inp, dict):
        inp = {}
    # argv wins: an async "Wait" hook is configured under the Stop event, so
    # its stdin says hook_event_name=Stop. Only fall back to the JSON field
    # when no argument was given.
    event = event or inp.get("hook_event_name") or ""
    handle, tok = D.identity()
    if not tok:
        return  # not a fleet pane — stay silent
    session_id = inp.get("session_id") or ""
    sess = D.session_for_pane(os.environ.get("TMUX_PANE", ""))
    session_name = sess["name"] if sess else None
    st = load_state(handle, session_id)

    if event == "SessionStart":
        d = digest(tok)
        st["session_start"] = (d or {}).get("server_time")
        st["turn_start"] = st["session_start"]
        st["injected"] = {}
        st["denied"] = {}
        save_state(handle, session_id, st)
        if d and (d["unread"]["total"] or d.get("open_tasks") or d.get("unacked_required")):
            out({"hookSpecificOutput": {"hookEventName": "SessionStart",
                                       "additionalContext": digest_text(d, handle)}})
        return

    if event == "UserPromptSubmit":
        presence(tok, "busy", session_name)
        d = digest(tok)
        if d:
            st["turn_start"] = d.get("server_time")
            st["blocked_turn"] = None
        save_state(handle, session_id, st)
        if d and (d["unread"]["total"] or d.get("unacked_required")):
            out({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit",
                                       "additionalContext": digest_text(d, handle)}})
        return

    if event in ("PreToolUse", "PostToolUse"):
        d = digest(tok)
        if not d or not d.get("immediate"):
            return
        tool = inp.get("tool_name") or ""
        cmd = ""
        ti = inp.get("tool_input")
        if isinstance(ti, dict):
            cmd = str(ti.get("command") or "")
        is_recv = tool == "Bash" and "dispatch-recv" in cmd
        injected = st.setdefault("injected", {})
        denied = st.setdefault("denied", {})
        first = [m["id"] for m in d["immediate"] if m["id"] not in injected]
        if first:
            wake(tok, "hook", first, event + " immediate")
        text = immediate_text(d, set(first))
        for m in d["immediate"]:
            injected[m["id"]] = injected.get(m["id"], 0) + 1
        forced_new = [m for m in d["immediate"] if m.get("force") and m["id"] not in denied]
        save_state(handle, session_id, st)
        if event == "PreToolUse" and forced_new and not is_recv:
            for m in forced_new:
                denied[m["id"]] = time.time()
            save_state(handle, session_id, st)
            out({"hookSpecificOutput": {
                "hookEventName": "PreToolUse",
                "permissionDecision": "deny",
                "permissionDecisionReason": "Blocked by dispatch: a FORCE-priority message must be handled first.\n" + text}})
            return
        out({"hookSpecificOutput": {"hookEventName": event, "additionalContext": text}})
        return

    if event == "Stop":
        if inp.get("stop_hook_active"):
            presence(tok, "turn_end", session_name)
            return  # we already blocked once this stop; never loop
        turn_start = st.get("turn_start")
        d = digest(tok, since=turn_start)
        if not d:
            return
        if st.get("blocked_turn") and st["blocked_turn"] == turn_start:
            return  # belt and braces: one block per turn
        by = d["unread"]["by_priority"]
        n_med_plus = by.get("medium", 0) + by.get("high", 0) + by.get("immediate", 0)
        reason = None
        if n_med_plus:
            reason = ("%d unread dispatch message(s) at medium+ priority. Run `%s --priority medium+` first, act on them, "
                      "and report to coord with dispatch-send before stopping.\n%s" % (n_med_plus, RECV_HINT, digest_text(d, handle)))
        elif d.get("open_tasks") and turn_start and d.get("reported_since") is False and task_state_changed(handle, d):
            reason = ("You hold %d open dispatch task(s), their state changed since your last report (%s), and you have "
                      "not sent a report this turn. Before stopping, run "
                      "`~/.dispatch/dispatch-send coord --type report --state <done|continuing|waiting|blocked> --re <task id> \"[STATE] what you did + current state\"`.\n%s"
                      % (len(d["open_tasks"]), task_change_text(handle, d), digest_text(d, handle)))
        else:
            note_report(handle, d)
        if reason:
            st["blocked_turn"] = turn_start
            save_state(handle, session_id, st)
            # The block continues the turn: the agent stays BUSY, and the
            # unread messages are now in its hands (handling window on the
            # server keeps the watcher and the waiter off them).
            wake(tok, "hook", [i["id"] for i in d["unread"]["items"] if i["priority"] != "low"], "Stop block")
            presence(tok, "busy", session_name)
            # Documented block signal for Stop: exit 2, stderr = reason. The JSON
            # form on stdout is kept for older builds that parse it.
            out({"decision": "block", "reason": reason})
            sys.stderr.write(reason + "\n")
            sys.stderr.flush()
            sys.exit(2)
        presence(tok, "turn_end", session_name)
        return

    if event == "Notification":
        nt = inp.get("notification_type") or inp.get("matcher") or ""
        msg = str(inp.get("message") or "")
        if nt == "idle_prompt" or "waiting for your input" in msg.lower():
            presence(tok, "idle", session_name)
        return

    if event == "SessionEnd":
        presence(tok, "offline", session_name)
        _kill_waiter(handle, session_id)
        return

    if event == "Wait":
        wait_loop(tok, handle, session_id)
        return


def _waiter_pid_path(handle, session_id):
    return os.path.join(STATE_DIR, "%s-%s.wait.pid" % (handle, (session_id or "nosession")[:36]))


def _read_waiter_pid(handle, session_id):
    try:
        with open(_waiter_pid_path(handle, session_id)) as f:
            return int(f.read().strip() or 0)
    except (OSError, ValueError):
        return 0


def _kill_waiter(handle, session_id, retire=True):
    """SIGTERM the session's waiter. With retire=True the pid file is removed
    FIRST, so the waiter's SIGTERM handler sees it was retired on purpose and
    exits 0 (no "Stop hook failed" line in the pane)."""
    pid = _read_waiter_pid(handle, session_id)
    if retire:
        try:
            os.remove(_waiter_pid_path(handle, session_id))
        except OSError:
            pass
    if pid and pid != os.getpid():
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            pass


def wait_loop(tok, handle, session_id):
    """B′: block until a medium+ message is unread, then exit 2 with the digest."""
    total = float(os.environ.get("DISPATCH_WAIT_TOTAL_S", "600"))
    min_pri = os.environ.get("DISPATCH_WAIT_PRIORITY", "medium")
    log = os.path.join(STATE_DIR, "wait.log")

    def logln(msg):
        try:
            with open(log, "a") as f:
                f.write("%s %s %s pid=%d %s\n" % (time.strftime("%H:%M:%S"), handle, (session_id or "-")[:8], os.getpid(), msg))
        except OSError:
            pass

    me = os.getpid()

    def on_term(signum, frame):
        # Retired on purpose (a newer waiter took the pid file, or SessionEnd
        # removed it): a normal end, exit 0 so Claude Code does not print
        # "Stop hook failed / Terminated". Any other SIGTERM is unexpected and
        # keeps the default 128+15, so a real kill still shows in the pane.
        if _read_waiter_pid(handle, session_id) != me:
            logln("replaced -> exit 0")
            os._exit(0)
        logln("SIGTERM while still the current waiter -> exit 143")
        os._exit(128 + signal.SIGTERM)

    signal.signal(signal.SIGTERM, on_term)
    # Take the pid file BEFORE signalling the old waiter, so when its handler
    # runs it already sees a different pid there.
    old = _read_waiter_pid(handle, session_id)
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        tmp = _waiter_pid_path(handle, session_id) + ".tmp%d" % me
        with open(tmp, "w") as f:
            f.write(str(me))
        os.replace(tmp, _waiter_pid_path(handle, session_id))
    except OSError:
        pass
    if old and old != me:
        try:
            os.kill(old, signal.SIGTERM)
        except OSError:
            pass
    logln("wait start total=%ss min=%s" % (total, min_pri))
    deadline = time.time() + total
    while time.time() < deadline:
        chunk = int(min(280, max(1, deadline - time.time())))
        try:
            st, d = D.http("GET", "/msg/wait?priority=%s%%2B&timeout=%d" % (min_pri, chunk), token=tok, timeout=chunk + 5)
        except D.DispatchError as e:
            logln("server error: %s — sleeping 10s" % e)
            time.sleep(10)
            continue
        if st != 200 or not d:
            logln("bad response %s" % st)
            time.sleep(5)
            continue
        if d.get("count"):
            dg = digest(tok) or {"unread": {"total": d["count"], "by_priority": {}, "items": []}, "open_tasks": []}
            text = digest_text(dg, handle, header="[dispatch wake]") or "[dispatch wake] %d new message(s) — run %s" % (d["count"], RECV_HINT)
            logln("message arrived (%d) -> exit 2" % d["count"])
            wake(tok, "wait-rewake", [m["id"] for m in d.get("messages") or []], "async Stop hook exit 2")
            sys.stdout.write(text + "\n")
            sys.stderr.write(text + "\n")
            sys.stdout.flush()
            sys.stderr.flush()
            sys.exit(2)
    logln("deadline reached -> exit 0")


if __name__ == "__main__":
    try:
        main()
    except Exception:
        pass  # never fail the agent
    sys.exit(0)
