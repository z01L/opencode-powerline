/**
 * Vercel AI Gateway's Token Pass limits, read from its own credits API.
 *
 * Vercel Token Pass paces usage like OpenCode Go, but with two windows: a
 * fixed five-hour cap (on the $5 tier) and a monthly allowance that resets
 * with the team's billing period. The official endpoint is:
 *
 *   GET /v1/credits   balance, lifetime spend and the active token pass
 *
 * The API key is the same credential OpenCode stores for the provider (or
 * `AI_GATEWAY_API_KEY` / `VERCEL_OIDC_TOKEN` in the environment). It is only
 * ever sent to the canonical AI Gateway origin. Nothing here logs the key or a
 * response body, and a failed read returns undefined so the line keeps what it
 * has.
 */
import {
  activeApiKey,
  asObject,
  clampPercent,
  fetchTimeout,
  timestampOf,
  type JsonObject,
  type PlanMeter,
  type PlanWindows,
} from "./quota.ts"

/** The provider id OpenCode uses for Vercel AI Gateway. */
export const VERCEL_PROVIDER = "vercel"

const ORIGIN = "https://ai-gateway.vercel.sh"
const CREDITS_PATH = "/v1/credits"
const FETCH_TIMEOUT_MS = 15_000

const ENV_KEYS = ["AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN"] as const

/** A dollar amount, which the gateway reports as a decimal string. */
function decimalOf(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/** The rolling five-hour window, present on the $5 Token Pass tier. */
function rollingMeter(value: unknown): PlanMeter | undefined {
  const window = asObject(value)
  if (window === undefined) return undefined
  const limit = decimalOf(window.limit)
  const used = decimalOf(window.used)
  if (limit === undefined || used === undefined || !(limit > 0)) return undefined
  const clampedUsed = Math.max(0, used)
  return {
    percent: clampPercent((clampedUsed / limit) * 100),
    limited: clampedUsed >= limit,
    resetsAt: timestampOf(window.resets_at),
  }
}

/** The monthly Token Pass pool, shared by both tiers. */
function monthlyMeter(pass: JsonObject): PlanMeter | undefined {
  const granted = decimalOf(pass.granted)
  const remaining = decimalOf(pass.remaining)
  if (granted === undefined || remaining === undefined || !(granted > 0)) return undefined
  const left = Math.max(0, remaining)
  const spent = Math.max(0, granted - left)
  return {
    percent: clampPercent((spent / granted) * 100),
    limited: left <= 0,
    resetsAt: timestampOf(pass.resets_at),
  }
}

/** Parse a `/v1/credits` response into the line's window shape. */
export function parseVercelCredits(payload: unknown): PlanWindows | undefined {
  const credits = asObject(payload)
  const pass = asObject(credits?.token_pass)
  if (pass === undefined) return undefined

  const windows: PlanWindows = {}
  const rolling = rollingMeter(pass.window)
  const monthly = monthlyMeter(pass)
  if (rolling !== undefined) windows.rolling = rolling
  if (monthly !== undefined) windows.monthly = monthly

  if (windows.rolling === undefined && windows.monthly === undefined) return undefined
  return windows
}

/** One credits read; any failure answers undefined rather than throwing. */
async function getJSON(path: string, apiKey: string): Promise<unknown | undefined> {
  try {
    const url = new URL(`${ORIGIN}${path}`)
    const signal = fetchTimeout(FETCH_TIMEOUT_MS)
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${apiKey}`, accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) return undefined
    return await response.json()
  } catch {
    return undefined
  }
}

/**
 * Read Vercel AI Gateway's Token Pass windows. Undefined means the account
 * has no key, no active Token Pass, or the API did not answer; the caller
 * keeps its last reading.
 */
export async function fetchVercelQuota(client: unknown): Promise<PlanWindows | undefined> {
  const key = await activeApiKey(client, VERCEL_PROVIDER, ENV_KEYS)
  if (key === undefined) return undefined
  return parseVercelCredits(await getJSON(CREDITS_PATH, key))
}
