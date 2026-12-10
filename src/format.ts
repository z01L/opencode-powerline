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

/** `4h`, `4.9h`, `3.3d` — one decimal past the unit, as geminiStatusline draws it. */
function tenths(value: number, unit: string): string {
  if (value % 10 === 0) return `${value / 10}${unit}`
  return `${Math.floor(value / 10)}.${value % 10}${unit}`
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

/** Below this share left, the month takes the week's seat on the line. */
export const MONTH_ALERT_PERCENT = 20

/** The share of a window still available, from the share spent. */
export function remainingShare(percent: number, limited?: boolean): number {
  if (limited) return 0
  if (!Number.isFinite(percent)) return 0
  return Math.max(0, Math.min(100, 100 - percent))
}

/**
 * Which plan windows earn a segment: two at most.
 *
 * The 5h and the 7d are the everyday pair — the pair geminiStatusline draws.
 * The month is too slow a reading to sit on the line alongside them, but it
 * cannot be ignored either: once it has under a fifth left it takes the 7d's
 * seat, because a window about to run dry outranks the week it contains. A
 * workspace budget is the only window a pay-as-you-go org has, so it always
 * comes along.
 */
export function shownPlanWindows<Window extends { window: PlanWindow; remaining: number }>(
  windows: readonly Window[],
): Window[] {
  const rolling = windows.find((entry) => entry.window === "rolling")
  const weekly = windows.find((entry) => entry.window === "weekly")
  const monthly = windows.find((entry) => entry.window === "monthly")
  const budget = windows.find((entry) => entry.window === "budget")

  const shown: Window[] = []
  if (rolling !== undefined) shown.push(rolling)
  if (monthly !== undefined && monthly.remaining < MONTH_ALERT_PERCENT) shown.push(monthly)
  else if (weekly !== undefined) shown.push(weekly)
  else if (monthly !== undefined) shown.push(monthly)
  if (budget !== undefined) shown.push(budget)
  return shown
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