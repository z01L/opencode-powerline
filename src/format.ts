/**
 * Formatting for the status line: token counts, money, quota countdowns, and
 * the readings drawn from a session's token record. Pure, no host imports.
 */

/** `572.7k`, `1.2M` — compact counts with one decimal past a thousand. */
export function compact(value: number): string {
  if (value < 1_000) return String(Math.round(value))
  if (value < 1_000_000) return `${(value / 1_000).toFixed(1)}k`
  return `${(value / 1_000_000).toFixed(1)}M`
}

/** `$0.75` — US dollars, two decimals. */
export function money(value: number): string {
  return `$${value.toFixed(2)}`
}

/** `17:00` — a wall-clock time in the viewer's own zone, zero-padded. */
export function clock(ms: number): string {
  const date = new Date(ms)
  const hours = String(date.getHours()).padStart(2, "0")
  const minutes = String(date.getMinutes()).padStart(2, "0")
  return `${hours}:${minutes}`
}

/** `4h`, `4.9h`, `3.3d` — one decimal past the unit, as geminiStatusline draws it. */
function tenths(value: number, unit: string): string {
  if (value % 10 === 0) return `${value / 10}${unit}`
  return `${Math.floor(value / 10)}.${value % 10}${unit}`
}

/**
 * `42s`, `999s`, `16m`, `999m`, `3h` — the sub-agent elapsed reading, four
 * cells at most. The count runs to three digits and then the unit steps up,
 * so a figure never widens the chain by more than one cell as a job ages; the
 * day tier is only reachable after 41 days and clamps at `999d`.
 */
export function elapsed(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.max(0, ms) / 1_000 : 0
  if (seconds < 1_000) return `${Math.floor(seconds)}s`
  const minutes = seconds / 60
  if (minutes < 1_000) return `${Math.floor(minutes)}m`
  const hours = minutes / 60
  if (hours < 1_000) return `${Math.floor(hours)}h`
  return `${Math.min(999, Math.floor(hours / 24))}d`
}

/**
 * `45s`, `12m`, `4.9h`, `3.3d` — geminiStatusline's countdown: how long a
 * quota window has left. Coarser than `duration` on purpose, so a countdown
 * holds its width instead of reflowing the chain every repaint.
 */
export function countdown(ms: number): string {
  const seconds = ms / 1_000
  if (!(seconds > 0)) return "0m"
  if (seconds < 60) return `${Math.max(1, Math.round(seconds))}s`
  if (seconds < 3_600) {
    const minutes = Math.round(seconds / 60)
    return minutes >= 60 ? "1h" : `${minutes}m`
  }
  if (seconds < 86_400) {
    const hours = Math.round((seconds / 3_600) * 10)
    return hours >= 240 ? "1d" : tenths(hours, "h")
  }
  return tenths(Math.round((seconds / 86_400) * 10), "d")
}

/** The shape of a session message's token record, read defensively. */
export interface TokenRecord {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

/** A model reference as the host reports it: the catalogue lookup keys on both. */
export interface ModelRef {
  id?: string
  providerID?: string
}

/** The shape of a transcript row the window scan reads, defensively. */
export interface WindowRow {
  type?: string
  tokens?: TokenRecord
  model?: ModelRef
}

/** A session row's shape for the sub-agent tree walk, read defensively. */
export interface SessionRow {
  id?: string
  parentID?: string
}

/**
 * Every session spawned under `sessionID`, nearest first — the sub-agent tree
 * walked through `parentID`.
 *
 * The walk starts from the session on screen rather than from the root, and
 * from the flat listing rather than the host's `family` reading, which is
 * keyed by root: a session opened in its own tab therefore reports the agents
 * *it* owns, not its siblings'. Cycles are impossible in a well-formed tree,
 * but the `seen` set means a malformed one cannot hang a paint.
 */
export function descendants(rows: readonly SessionRow[] | undefined, sessionID: string): string[] {
  const children = new Map<string, string[]>()
  for (const row of rows ?? []) {
    if (typeof row?.id !== "string" || typeof row.parentID !== "string") continue
    const siblings = children.get(row.parentID)
    if (siblings === undefined) children.set(row.parentID, [row.id])
    else siblings.push(row.id)
  }
  const found: string[] = []
  const seen = new Set<string>([sessionID])
  let frontier: string[] = [sessionID]
  while (frontier.length > 0) {
    const next: string[] = []
    for (const parent of frontier) {
      for (const child of children.get(parent) ?? []) {
        if (seen.has(child)) continue
        seen.add(child)
        found.push(child)
        next.push(child)
      }
    }
    frontier = next
  }
  return found
}

/**
 * Everything the model reads back — what occupies the context window. The
 * same sum OpenCode's own display uses: prompt, generated, and both cache
 * sides.
 */
export function contextUsed(tokens?: TokenRecord): number {
  if (!tokens) return 0
  return (
    (tokens.input ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0) +
    (tokens.cache?.read ?? 0) +
    (tokens.cache?.write ?? 0)
  )
}

/** How much of the window came from cache, or undefined when nothing is read. */
export function cacheShare(tokens?: TokenRecord): number | undefined {
  const used = contextUsed(tokens)
  if (used <= 0) return undefined
  return (tokens?.cache?.read ?? 0) / used
}

/**
 * The tokens a paid model billed for the session: what went in, what came
 * out, and what was reasoned. Cache traffic is left out — it is priced
 * separately and the cache segment already owns it.
 */
export function tokenTotal(tokens?: TokenRecord): number {
  if (!tokens) return 0
  return (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0)
}

/** A plan's quota window, as the host reports them. */
export type PlanWindow = "rolling" | "weekly" | "monthly" | "budget"

/** A slow window under this share left always earns a seat, whatever its pace. */
export const QUOTA_ALERT_PERCENT = 20

/** Points behind its own clock before a window counts as burning too fast. */
const PACE_MARGIN = 2

/** Declared window lengths, for the pace reading. A budget has no period. */
const PLAN_WINDOW_MS: Record<PlanWindow, number> = {
  rolling: 5 * 3_600_000,
  weekly: 7 * 86_400_000,
  monthly: 30 * 86_400_000,
  budget: 0,
}

/** How much detail a seat gets: one full segment or a label with a share. */
export type QuotaDetail = "full" | "compact"

/** One seat on the line: the window and how much of a segment it gets. */
export interface PlanSeat<Window> {
  entry: Window
  detail: QuotaDetail
}

/** The share of a window still available, from the share spent. */
export function remainingShare(percent: number, limited?: boolean): number {
  if (limited) return 0
  if (!Number.isFinite(percent)) return 0
  return Math.max(0, Math.min(100, 100 - percent))
}

/**
 * The share of a window's own period still to run, 0–100, or undefined when
 * the reset is unknown or the window has no length (a budget).
 *
 * This is the clock the spend is measured against: a window at 40% left with
 * 60% of its period to run is fine, the same 40% with 20% to run is not.
 * Lengths are the declared ones (5h, 7d, 30d), so a calendar month overruns
 * the 30-day assumption and clamps at 100 — the "just reset" answer.
 */
export function periodShare(window: PlanWindow, resetsAt: number | undefined, now: number): number | undefined {
  const length = PLAN_WINDOW_MS[window]
  if (!(length > 0) || resetsAt === undefined || !Number.isFinite(resetsAt)) return undefined
  return Math.max(0, Math.min(100, ((resetsAt - now) / length) * 100))
}

/** How far ahead of its clock a window is; negative means burning too fast. */
function paceMargin(entry: { remaining: number; period?: number }): number {
  return entry.remaining - (entry.period ?? 0)
}

/**
 * Which plan windows earn a seat, and how much of the line each gets.
 *
 * Two seats at most. The 5h always takes one — it is the window a session
 * actually hits — and the other goes to whichever slow window is furthest
 * behind, the month when it has under a fifth left or is burning faster than
 * its own clock, the week otherwise. Falling back to the week keeps the pair
 * familiar when nothing is wrong; the month only surfaces when it matters.
 *
 * Then the cells follow the risk: the seat closest to running dry is drawn in
 * full (countdown, bar, share) and the other is just a label and a share, so
 * a healthy window stops costing as much as a constrained one. A budget has
 * no clock and no partner, so it always sits in full.
 */
export function planSeats<Window extends { window: PlanWindow; remaining: number; period?: number }>(
  windows: readonly Window[],
): Array<PlanSeat<Window>> {
  const pick = (name: PlanWindow): Window | undefined =>
    windows.find((entry) => entry.window === name)
  const rolling = pick("rolling")
  const weekly = pick("weekly")
  const monthly = pick("monthly")
  const budget = pick("budget")

  const atRisk = (entry: Window): boolean =>
    entry.remaining < QUOTA_ALERT_PERCENT ||
    // Already into its own period and further down than the clock: burning
    // too fast. Not "just reset" (period pinned at 100) and not a rounding
    // wobble (PACE_MARGIN).
    (entry.period !== undefined && entry.period < 100 && entry.remaining + PACE_MARGIN < entry.period)

  const seats: Window[] = []
  if (rolling !== undefined) seats.push(rolling)

  const slow = [weekly, monthly].filter((entry): entry is Window => entry !== undefined)
  if (slow.length > 0) {
    const risers = slow.filter(atRisk)
    const seat =
      risers.length === 0
        ? (weekly ?? slow[0]!)
        : risers.reduce((worst, entry) => (paceMargin(entry) < paceMargin(worst) ? entry : worst))
    seats.push(seat)
  }
  if (budget !== undefined) seats.push(budget)

  let tightest = 0
  for (let i = 1; i < seats.length; i++) {
    if (paceMargin(seats[i]!) < paceMargin(seats[tightest]!)) tightest = i
  }
  return seats.map((entry, index) => ({
    entry,
    detail: index === tightest || entry.window === "budget" ? "full" : "compact",
  }))
}

/**
 * The window's occupant: the newest assistant message that has reported usage.
 * The session record's token totals are cumulative across turns, so the
 * context and cache segments read the last request's own record. Scanned
 * newest-first — the occupant is nearly always the tail of the transcript —
 * so a long history costs a handful of reads, not all of them, and only the
 * tail rows are watched for change.
 */
export function latestWindow(messages: WindowRow[] | undefined): {
  tokens?: TokenRecord
  model?: ModelRef
} {
  const rows = messages ?? []
  for (let i = rows.length - 1; i >= 0; i--) {
    const message = rows[i]
    if (message?.type !== "assistant" || !message.tokens) continue
    if (contextUsed(message.tokens) > 0) return { tokens: message.tokens, model: message.model }
  }
  return {}
}

/** `2 shells`, `1 shell` — the running-shell count. */
export function shellsLabel(count: number): string {
  return `${count} shell${count === 1 ? "" : "s"}`
}

/** Truncate to `max` characters with an ellipsis when something had to go. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, Math.max(1, max - 1))}…`
}