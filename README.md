# opencode-powerline

A Tokyo Night **powerline** status line for [OpenCode](https://opencode.ai) v2's TUI.

It merges three things:

- **The look of a powerline chain** — segments with background colours,
  powerline arrows, Nerd Font icons, and the Tokyo Night palette, in the
  segment style [powerlevel10k](https://github.com/romkatv/powerlevel10k)
  made familiar;
- **The information [`@rashidrazak/opencode-status-line`](https://github.com/rashidrazak/opencode-status-line)
  presents** — cache, streaming speed, uncommitted
  changes, running shells and running sub-agents. Useful when running local
  models, where tok/s and cache are the numbers that matter.
- **The plan quota and spend readings** — when the model bills per
  token, the right side swaps cache for session tokens and the plan's
  remaining quota, keeping speed at its left: all three windows — 5h, 7d and the month — always on
  the line, each with its reset countdown and remaining share. OpenCode Go,
  CommandCode and Vercel AI Gateway's Token Pass each report their own windows;
  a metered session on another provider brought by key shows its tokens alone,
  since no plan reading is its.

```
 Left (the chain):                 Right (the metrics):
 [AGENT] [✦ model] [ folder] [ branch +12 -3]   [fleet] [shells] [↯ speed] [⧉ cache]
```

The right side has two faces, picked by what the model costs:

```
 local / free model:  [fleet] [shells] [↯ μ speed] [⧉ cache]
 paid model:          [↯ speed] [fleet] [⇡ in ⇣ out] [ 4h54m/5h 98%] [ 3.3d/7d 100%] [ 29.9d/30d 100%]
```

## What it looks like

Captured live at 255 columns. The local face while a model streams — the speed
gauge and figure light up green, then cache follows:

![The local-model face: speed gauge and cache segments](assets/statusline-local.png)

The paid face: session tokens in and out, then all three quota windows with
their reset countdowns and remaining share — the 7d window here has 3% left,
so it draws red:

![The paid-model face: tokens and three quota windows](assets/statusline-paid.png)

## Layout

| Side | Segments | Source |
|------|----------|--------|
| **Left** | agent (when the session record carries one), model (with `ZDR` while zero data retention is requested, and `▲2×` / `▼50%` →17:00 while a rate window is live), folder, git branch + uncommitted changes | the powerline chain, sourced from OpenCode's host APIs |
| **Right, local** | running sub-agents, running shells, speed (↯ sliding, μ turn average), cache share | `@rashidrazak/opencode-status-line`'s default segment set, plus the sub-agent tree |
| **Right, paid** | speed (↯ sliding, μ turn average) leftmost, running sub-agents, session tokens (⇡ prompt in, ⇣ generation + reasoning out), all three plan quota windows (5h, 7d, monthly), each as countdown + label + share; the quota segments only for a session that runs through OpenCode's own billing, CommandCode's plan or Vercel AI Gateway's Token Pass | speed from streamed deltas, tokens from the session record, quota from `client.experimental.usage.limits` for OpenCode Go/Console, CommandCode's own billing endpoints for its plan, and Vercel AI Gateway's `/v1/credits` for Token Pass |

The readings that swing in and out — the sub-agent fleet (agents spawning and
finishing), shells (starting or stopping) and speed (its gauge and figures
appearing and resting) — sit at the start of the right section on purpose. In
a right-anchored chain a width change shifts only the segments to its left, so
pinned to the front their flux is absorbed by the empty gap and the stable
segments never move. The paid chain keeps the speed reading leftmost, followed
by the fleet, the token figures and the quota windows.

The uncommitted-change counts live in the left git segment, so the right
side carries the metrics only. Ahead/behind counts
are not shown: OpenCode's VCS API exposes the branch and file changes, but
not upstream tracking — and reading them would mean spawning `git`, which
this plugin never does.

Every window earns a seat: the 5h, the 7d and the month are all on the line,
whatever their share — no window hides behind another (12 Dec 2026). Each
draws the same shape — the reset countdown over the window's name, and the
share remaining — `⟳ 4h54m/5h 98% [3.3d/7d 100%] [29.9d/30d 64%]`. Go's
monthly window is a fixed 30 days; CommandCode's closes on the subscription's
renewal date, so it draws `[15.3d/1mo 99%]` instead of claiming a 30-day
span. The remaining bar is gone, which is what pays for the third window's
cells; a narrow pane still gives up the countdowns, and then the month,
before it starts eating the left chain.

Threshold colours: speed figures are green ≥ 50 tok/s,
yellow ≥ 20, red below. The quota segments band on what is
*left*, not what is spent: red at 15% and under, orange at 40 and under, and
otherwise the window's accent (purple 5h, cyan 7d, yellow monthly). A window
the plan has marked limited counts as empty and draws red at 0%.

Compaction is sticky, not re-chosen from scratch on every paint: the level on
screen keeps its place while it fits, drops only when the pane forces it, and
climbs back only with a cell to spare. Figures grow by a cell all the time
while a model streams, and without that margin a line sitting near a boundary
would flicker between layouts.

### Sub-agents

Running sub-agents get one segment at the front of the right chain — a users
glyph, a mid-height dot, the fleet's count, then one chip per agent carrying
its elapsed time:

```
[·2 41s 60s]   two agents: the first streaming, the second parked in a tool call
```

The chip is the liveness reading. An agent streaming this instant carries the
theme's agent purple with dark text — the same treatment the left chain's agent
segment gets — and one parked in a tool call drops to dim figures on the
segment's own shade. A lit badge is unmistakable at a glance; the first cut of
this sat the active chip one dark shade off the segment instead, which read as
no difference at all on a narrow pane.

The figure is wall time since the host created the session, held to four cells
at most — seconds to 999, then minutes, hours, days — so a job ageing never
widens the chain by more than a cell. Reading `41s` lit next to `19m` flat says
the short one is the one still streaming; the long one has been at it most of a
minute longer and is not. That pairing is what the segment is for: which agents
the turn is still waiting on, and for how long.

A block glyph per agent was the alternative: its share of the fleet's token
traffic as a `▁▂▃▄▅▆▇█` height. That shape says who is doing more work, but it
pushes the liveness distinction into the glyph's colour, and at a glance a
shade reads faster than a height — the segment answers "is the turn still
waiting?" first, so the shade wins. The children come from the same listing the
host's own session picker uses (`parentID`), and `session.status` says which
are still running, with meter activity as the fallback for a build that does
not answer it.

Spawn order fixes each chip's place, so the shape can be read across paints,
and past three agents the count still says how many are running while the three
longest-running — the ones the turn is waiting on — keep their chips:
`·5 120s 41s 9s+2`.

The segment sits at the front of the right chain for the same reason shells and
speed do — it swings in and out as agents spawn and finish, and in a
right-anchored chain only the front has the gap to absorb that flux. Its dark
shade is picked from whatever segment follows it, so the alternation holds
whichever readings are on screen. A narrow pane drops the chips first, leaving
the bare count, having given up the budget reading and the gauge already; the
count is the last thing to leave, with the model.

### Paid or local?

The switch is the catalogue price. A model the host lists with a per-token
cost (or a session that has already spent money against one) is paid and gets
the quota face; anything else — a local runtime, a free tier, a flat-rate
plan — keeps the speed and cache readings. Speed is drawn on both faces; cache
is the local face's alone. Provider IDs that name a local
runtime (`ollama`, `omlx`, `lmstudio`, `llamacpp`, `vllm`, `mlx`, …) are
never treated as paid. The quota read itself is cached for a minute and
re-asked after each turn, so it never sits on the paint path; a host without
the quota surface, or a workspace with no plan, simply shows no quota
segments.

Each reading belongs to the spend it measures. The Go plan's 5h/7d/monthly
windows meter the plan's allowance, so they are drawn only for a session on
the Go plan (`opencode-go`). CommandCode's windows are read from its own
billing API and drawn only for a CommandCode session; the provider's key is
only sent to `api.commandcode.ai`. Vercel AI Gateway's Token Pass windows are
read from `/v1/credits` and drawn only for a Vercel session. The workspace's
budget is the reading of spend through OpenCode's Console billing, and stands in when no window is on
the line — one meter never speaks for two. A metered session on a provider
brought by key — DeepInfra, Anthropic, any provider with your own API key —
is billed by that provider directly at its per-token prices and never goes
through the workspace, so its tokens are the whole of its billing reading: the
paid chain carries the tokens alone, and drawing another plan's windows
beside it would report a different plan's quota as this session's.

Neither face is allowed to flicker. The catalogue empties for a frame while
it reloads and `credential.updated` fires around plan and token changes, so
the line holds what it already knows: a model keeps its last price verdict
when its catalogue entry goes missing, and a failed or empty quota read keeps
the numbers on screen and retries a beat later, rather than blanking the
segments until it lands. Each quota source is cached once per workspace, not
per path, so a session whose location shifts mid-turn cannot land on a cold
cache entry and drop the windows for a frame.

### Subscription sign-ins

Models behind a provider subscription draw the local face, and that is by
design. Sign in to OpenAI with a ChatGPT account and the host lists its
models with no per-token price — a subscription credential declares none —
and a session against them never accrues dollars. The price switch reads
local, and speed and cache are the readings a flat-rate session
can honestly report.

It is not a missing feature for most subscriptions. OpenCode's own quota
surface (`client.experimental.usage.limits`) covers the OpenCode Go plan's
windows and the Console workspace's budgets. CommandCode and Vercel AI Gateway
are the exceptions the line knows how to read: CommandCode's plan exposes the
same 5-hour, weekly and monthly shape through its own billing API, and Vercel's
Token Pass exposes a 5-hour cap and monthly allowance through its credits API,
so both get the paid face with their own windows (below). Provider-side subscription usage
elsewhere — your ChatGPT plan's limits, for instance — is not exposed as a
readable surface in v2.5; the only trace of it is an event the host fires
when the provider rejects a request for exceeding those limits. There are no
numbers for a quota face to draw on such a session, and drawing another
plan's windows under one would report a different plan's quota as this
session's. So those subscription models keep the local face until the host
grows a quota surface of its own.

### CommandCode's plan windows

CommandCode paces its subscription the same way Go does: a rolling 5-hour
cap, a weekly cap, and a monthly credit pool that resets with the billing
period. Its monthly window is labelled `1mo` rather than `30d`, because the
period ends on the renewal date a full billing month later. The host's quota
read does not cover it, so the line reads the Studio billing endpoints the
official CLI uses — `/v1/whoami`, `/v1/billing/credits` and
`/v1/billing/subscriptions` — with the active CommandCode credential, falling
back to `CMD_API_KEY`. The monthly share is computed against the plan's
allowance (the table the official CLI ships), with purchased and free credits
added to the same pool; an unknown plan omits the monthly window rather than
guessing a cap. The key is sent only to `api.commandcode.ai`, and the line
never logs or caches it. A CommandCode session with no active subscription
keeps the tokens, with no windows.

### Vercel AI Gateway's Token Pass windows

Vercel AI Gateway's Token Pass paces usage with a fixed five-hour cap on the
$5 tier and a monthly allowance shared by both tiers. The host's quota read
does not cover it, so the line reads `GET https://ai-gateway.vercel.sh/v1/credits`
with the active Vercel credential, falling back to `AI_GATEWAY_API_KEY` and
`VERCEL_OIDC_TOKEN`. The 5-hour window draws the share remaining against its
limit, and the monthly window draws the share remaining of the granted pool,
labelled `1mo` because it resets with the billing period. The key is sent only
to `ai-gateway.vercel.sh`; the line never logs or caches it. A Vercel session
with no active Token Pass keeps the tokens, with no windows.

### Zero data retention

CommandCode turns on zero data retention per request with the
`x-cmd-zdr: 1` header. The host folds a provider's configured headers into
the model entry it lists, so the line reads the same resolved header the
request carries and draws `ZDR` in green after the model name while it is
on. The badge follows the model: a provider or model without the header
never claims it. It reports configuration, not the provider's handling of a
finished request.

### Peak and off-peak pricing

OpenCode Go doubles the token price of its DeepSeek models from 01:00–04:00
and 06:00–10:00 UTC, Monday to Friday; CommandCode's DeepSeek models follow
the same schedule. A session inside a rate window carries the shift after
the model's name, plus the local wall-clock time the rate returns to base
while there is room for it — the countdown is the first thing a narrow pane
gives up. A surcharge draws `▲2×` in the warning orange; a discount draws
`▼50%` in green. The badge travels with the model, so a flat-priced model
never claims a multiplier it does not have.

The schedules come from models.dev's model metadata rather than from the
host: `client`'s model list flattens `cost` to a plain price and drops the
`cost.multipliers` the catalogue uses to describe time-based rates. The line
fetches only the two providers' documents (about 170 KB together) instead of
the 13 MB full catalogue, caches them whole for two weeks under
`~/.cache/opencode/statusline-rates.json`, and keeps painting from the stale
copy while the refresh runs in the background. A built-in copy of both
schedules covers the first frame before the cache or the network answers. A
per-model TOML is smaller still, but one file describes one model: finding
every rate-shifted model that way would take a directory listing and a
request per model, where one provider document answers for all of them,
including anything added or repriced since the last fetch.

Both directions are read the same way: a factor above 1 is a surcharge, a
factor below 1 an off-peak discount, so a new discount on another Go or
CommandCode model needs no code change. Only clauses the evaluator fully
understands become a badge — UTC days, hour windows, and a numeric factor.
Open-ended bounds mean the rest of the day, matching the catalogue's
shorthand. Holiday, date, context-size and service-tier rules are skipped
rather than guessed, which is why the direct `deepseek` entries (whose peak
window excludes Chinese public holidays) stay quiet here.

## Install

### Requirements

- **OpenCode v2** — the plugin targets the v2 TUI's plugin API and renders in
  its `app` slot.
- **A Nerd Font as your terminal font** — MesloLGS NF, JetBrainsMono Nerd
  Font, or any other patched font. Without one the powerline arrows and the
  segment icons draw as empty boxes.
- **A dark terminal** — the palette is Tokyo Night; any dark background works,
  but the colours are tuned for it.

The plugin is CLI-only: clone this repo anywhere and point
`~/.config/opencode/cli.json` at the clone:

```json
{
  "plugins": ["-opencode.prompt.footer", "/path/to/opencode-powerline"]
}
```

OpenCode transpiles the TSX on load and resolves the imports itself — there
is nothing to build and no `node_modules` to install. Changes to the source
hot-reload; the per-session speed meters survive a reload (they live on
`globalThis`).

The line appears at the bottom of the window (the `app` slot) while a
session is open. It is full-bleed: no left, right or bottom padding, so it
runs flush from the left edge to the right edge with nothing trailing below.

## Why TypeScript, and where the performance went

OpenCode's TUI plugins are JS/TS modules loaded into OpenCode's Bun runtime
and rendered through OpenTUI/Solid — there is no compiled-plugin ABI, and no
native shell-command status-line hook in OpenCode's config. A Rust/Go helper
would add process spawns and IPC on every repaint for arithmetic that costs
nanoseconds in-process, so the rewrite stays TypeScript and takes the wins
where they are real:

- **~5,800 lines → ~1,300.** The upstream configuration system, palette
  indirection, multi-surface placement, guard layers, statistics history,
  hold modes and resume seeding are gone; only the readings the line shows
  remain.
- **One computation per paint.** Session record, window tokens, branch,
  diff, shells, sub-agent tree, quota and speed readings are read once; every
  compaction level for a narrow pane re-renders from those readings instead of
  re-reading.
- **Heavy scans stay off the paint path.** The model catalogue (thousands of
  entries) is resolved once per model and cached, invalidated by the host's
  own `model.updated`/`provider.updated` events; the window scan reads the
  transcript newest-first and stops at the occupant, so a long history costs
  a handful of reads instead of all of them.
- **No-op paints are free.** A rebuild whose cells did not move hands back the
  previous array; Solid's reference-equality memo comparison then suppresses
  the span rebuild and the terminal diff, so redundant event bumps cost
  nothing visible.
- **Precomputed colours.** The Tokyo Night palette is constants — no theme
  resolution per run, no per-run colourizer guards.
- **Tickers that stop.** The 250 ms repaint loop runs only while something
  is streaming; a 1 s heartbeat keeps the settled figures and the quota
  countdowns honest while idle.
- **No `git` subprocess.** Branch and change counts come from OpenCode's
  cached VCS registry (`location.vcs.info`, `client.vcs.status`), refreshed
  on a 5 s interval and re-asked after each turn.
- **Quota off the paint path.** The plan's windows are read through the
  client's quota surface, CommandCode's billing API or Vercel AI Gateway's
  credits API, at most once a minute — and again after each turn — so
  streaming never waits on it.

The speed estimation keeps the parts that make the figures honest: streamed
characters bucketed per 100 ms, separate calibrated chars-per-token ratios
for reasoning and output (EMA, bounded), a decode clock that counts inter-
delta gaps up to a cap so tool runs and stalls do not crater the figure,
settlement against the host's exact token counts, and a per-turn fold for
the μ average.

### Deliberate simplifications vs upstream

- **No resume seeding.** After a TUI restart or plugin reload, the speed
  segment stays off until the next stream settles (the upstream plugin
  reconstructs the last figure from stored messages; that machinery is ~150
  lines of edge cases).
- **No queued-prompt turn splitting.** The μ average folds everything under
  one execution busy period; upstream splits queued deliveries into their
  own turns. The sliding ↯ figure is unaffected.
- **No stats dialog, no config file, no palettes.** One theme, one layout,
  compaction chosen by width and held until the width changes.

## Files

| File | Role |
|------|------|
| `src/tui.tsx` | Plugin entry: event wiring, host reads, segments (including the sub-agent fleet), quota, compaction, slot |
| `src/meter.ts` | The lean speed meter (sliding, cumulative, calibration) |
| `src/theme.ts` | Tokyo Night palette, icons, powerline chain renderers, bars, level picking |
| `src/format.ts` | Token counts, durations, quota countdown, the sub-agent tree walk, truncation |
| `src/rate.ts` | Time-based rate windows: catalogue parsing and the live multiplier reading |
| `src/rate-sync.ts` | The cached Go and CommandCode rate catalogues |
| `src/commandcode.ts` | CommandCode's plan windows, read from its billing API |
| `src/vercel.ts` | Vercel AI Gateway's Token Pass windows, read from `/v1/credits` |
| `src/quota.ts` | Shared quota window shapes and provider credential lookup |

## Credits

- Estimation approach and host-API patterns: [@rashidrazak/opencode-status-line](https://github.com/rashidrazak/opencode-status-line) (MIT).
- Powerline segment style and arrows: [powerlevel10k](https://github.com/romkatv/powerlevel10k) (MIT), the chain the whole right side is shaped after.
