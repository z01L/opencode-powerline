/**
 * Shared shapes and helpers for provider quota reads. Both CommandCode's
 * billing API and Vercel AI Gateway report the same three-window shape the
 * line draws, so the parsing and credential lookup live here.
 */

/** One quota window, in the same shape the host uses for the Go plan. */
export interface PlanMeter {
  /** How much of the window's allowance is used, 0–100. */
  percent?: number
  /** The plan refuses requests until the window resets. */
  limited?: boolean
  /** Epoch ms at which the window closes. */
  resetsAt?: number
}

/** The three windows a plan can report. */
export interface PlanWindows {
  rolling?: PlanMeter
  weekly?: PlanMeter
  monthly?: PlanMeter
}

export type JsonObject = Record<string, unknown>

export function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as JsonObject
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** A percent from 0 to 100; a negative reading is a bug, not a credit. */
export function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

/** An epoch-ms reading from either a number or an ISO timestamp. */
export function timestampOf(value: unknown): number | undefined {
  const number = asNumber(value)
  if (number !== undefined && number > 0) return number
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

export function fetchTimeout(ms: number): AbortSignal | undefined {
  try {
    const timeout = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout
    if (typeof timeout === "function") return timeout(ms)
  } catch {
    // An older runtime without AbortSignal.timeout: fetch without a deadline.
  }
  return undefined
}

/**
 * A provider's API key: the active stored credential first, then the named
 * environment variables. The host unwraps its credential listing to an array;
 * the raw API wraps it in `{ data }`, so both shapes are accepted.
 */
export async function activeApiKey(
  client: unknown,
  integrationID: string,
  envNames: readonly string[],
): Promise<string | undefined> {
  const surface = client as { credential?: { list?: () => Promise<unknown> } } | undefined
  const list = surface?.credential?.list
  if (typeof list === "function") {
    try {
      const result = await list()
      const entries = Array.isArray(result) ? result : asObject(result)?.data
      if (Array.isArray(entries)) {
        let fallback: string | undefined
        for (const entry of entries) {
          const row = asObject(entry)
          if (row?.integrationID !== integrationID) continue
          const value = asObject(row.value)
          if (value?.type !== "key" || typeof value.key !== "string" || value.key.length === 0) continue
          if (row.active === true) return value.key
          fallback ??= value.key
        }
        if (fallback !== undefined) return fallback
      }
    } catch {
      // A host without the credential surface falls back to the environment.
    }
  }

  for (const name of envNames) {
    const fromEnvironment = process.env[name]
    if (typeof fromEnvironment === "string" && fromEnvironment.length > 0) return fromEnvironment
  }
  return undefined
}
