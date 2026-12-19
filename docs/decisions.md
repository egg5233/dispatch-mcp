# Decisions needed — page, curator CLI, Telegram notice

Agents never block on the human. When a question is genuinely the human's (money, a rule they set,
publishing), the agent takes the reversible default, keeps working, and raises the question to its
coordinator with `dispatch-send coord`. The **coordinator is the single curator**: it turns the
question into an item on the dashboard page **`/decisions`**. The human answers there; the answer comes
back to the coordinator as a dispatch message (`[DECISION ANSWERED] …`, priority high) and is stored on
the item verbatim with a timestamp.

Only coordinators can create or change items (every project's `coordinator`, or the comma list in the
server setting `decision_curators`). Any handle can read them.

## Curator how-to (`dispatch-decision`)

```bash
# file a question (the title is the only text that goes to Telegram)
dispatch-decision create \
  --title "Rent a second GPU box for the sweep?" \
  --question "kernel-x wants a second box to halve the sweep (2 days → 1 day)." \
  --why "spends money" \
  --option "Rent one more|+\$45/day, done tomorrow" \
  --option "Stay on one box|done in 2 days, no extra cost" \
  --recommend B --rationale "the result is not needed before Friday" \
  --default "B: stay on one box" --default-at "tomorrow 09:00" \
  --burning "box idle 40% while waiting" \
  --raised-by kernel-x --evidence /path/to/sweep-plan.md
# → D-20261204-01 open URGENT …   (urgent by default when --burning or --blocked is given)

dispatch-decision list                    # open items  (--status answered|superseded|expired|closed|all)
dispatch-decision show D-20261204-01      # everything, incl. the verbatim answer and the event log
dispatch-decision update D-20261204-01 --default-at "12-05 18:00"     # --option replaces ALL options
dispatch-decision supersede D-20261204-01 --option "Rent one more|+\$30/day" --note "price changed"
                                          # new item = copy of the old one + these flags; old → superseded
dispatch-decision supersede D-20261204-01 --by D-20261204-02          # point at an item you already made
dispatch-decision close D-20261204-01 --expired --note "no answer; default B applied"
dispatch-decision close D-20261204-01 --note "moot: the sweep was cancelled"
dispatch-decision notify-test             # Telegram test message
```

- Text flags accept `@file` (`--question @/path/q.md`). Evidence is an absolute path on the server host
  (the page shows the file read-only, first 2 MiB) or an http(s) link.
- Statuses: `open` → `answered` (by the human), `superseded`, `expired` (unanswered, the default was
  applied) or `closed` (withdrawn / moot). Only `open` items can be edited or answered.
- When an answer arrives, act on it, then close the loop with the agent that raised it.
- `--no-notify` on create/supersede skips Telegram (tests).

## Telegram (optional)

On every NEW item (create, or supersede that creates the replacement) the server sends one line:
`🔴 URGENT decision needed: <title> (<id>)` or `🟡 Decision needed: …`, plus a link to the page if
`dashboard_url` is set. Nothing else about the item is sent.

Configuration is host-local and never in this repo: `~/.dispatch/telegram.json` (or
`$DISPATCH_TELEGRAM_CONFIG`), mode 600, read at send time (no restart needed):

```json
{ "bot_token": "<from @BotFather>", "chat_id": "<your chat id>", "dashboard_url": "http://<host>:7900" }
```

`dashboard_url` may be the dashboard root or its `/decisions` page. Optional keys: `"enabled": false` to pause, `"api_base"` for a local Bot API server.
The result of each notice is on the item (`dispatch-decision show` → `telegram: sent … / FAILED: …`).
