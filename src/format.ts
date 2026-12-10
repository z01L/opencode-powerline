/**
 * Formatting for the status line: token counts, money, elapsed time, and the
 * readings drawn from a session's token record. Pure, no host imports.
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

/** `45s`, `12m04s`, `2h07m` — coarse by design; it is a glance, not a stopwatch. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h${String(minutes % 60).padStart(2, "0")}m`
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