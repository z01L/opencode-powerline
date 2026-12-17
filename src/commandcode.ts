/**
 * CommandCode's plan quota, read from its own billing API.
 *
 * The host's quota surface (`client.experimental.usage.limits`) covers
 * OpenCode's Go plan and the Console workspace's budgets — that is the whole
 * of it. CommandCode is a separate subscription with the same three-window
 * shape the line already draws: a rolling 5-hour cap, a weekly cap, and a
 * monthly credit pool. The official CLI reads them from the Studio billing
 * endpoints, and so does this module:
 *
 *   GET /v1/whoami                 the organisation, when the account has one
 *   GET /v1/billing/credits        the rolling windows and monthly balance
 *   GET /v1/billing/subscriptions  the plan id and the billing period
 *
 * The API key is the same credential OpenCode stores for the provider (or
 * `CMD_API_KEY` in the environment). It is only ever sent to the canonical
 * origin: a configured base URL may point at a proxy, and a proxy-scoped key
 * must not travel to commandcode.ai. Nothing here logs the key or a response
 * body, and a failed read returns undefined so the line keeps what it has.
 */

/** The provider id OpenCode uses for CommandCode. */
export const COMMANDCODE_PROVIDER = "commandcode"

const ORIGIN = "https://api.commandcode.ai"
const WHOAMI_PATH = "/v1/whoami"
const CREDITS_PATH = "/v1/billing/credits"
const SUBSCRIPTIONS_PATH = "/v1/billing/subscriptions"
const FETCH_TIMEOUT_MS = 15_000

/**
 * The monthly credit pool per plan id, mirroring the table the official CLI
 * ships (`command-code@1.99.0`). Stripe ids can carry a version or promotion
 * suffix, so the longest matching prefix wins; an unknown plan omits the
 * monthly window rather than inventing a cap.
 */
const PLAN_ALLOWANCES: Readonly<Record<string, number>> = {
  "individual-go": 10,
  "individual-go-v1": 10,
  "individual-goat": 70,
  "individual-pro": 30,
  "individual-pro-v1": 80,
  "individual-provider": 15,
  "individual-max": 150,
  "individual-ultra": 300,
  "teams-pro": 40,
}

const PLAN_IDS = Object.keys(PLAN_ALLOWANCES).sort((a, b) => b.length - a.length)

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

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as JsonObject
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

/** A percent from 0 to 100; a negative reading is a bug, not a credit. */
function clampPercent(value: number): number {
  return Math.max(0, Math.min(100, value))
}

/** An epoch-ms reading from either a number or an ISO timestamp. */
function timestampOf(value: unknown): number | undefined {
  const number = asNumber(value)
  if (number !== undefined && number > 0) return number
  if (typeof value === "string") {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return undefined
}

/** The plan's monthly allowance, from an exact id or its longest prefix. */
function planAllowance(planID: unknown): number | undefined {
  if (typeof planID !== "string" || planID.length === 0) return undefined
  const normalized = planID.toLowerCase().replace(/_/g, "-")
  for (const id of PLAN_IDS) {
    if (normalized.startsWith(id)) return PLAN_ALLOWANCES[id]
  }
  return undefined
}

/**
 * One rolling window. `resetAt` is the end of the window that opened on the
 * account's first request, so it moves with usage rather than sitting on a
 * calendar boundary.
 */
function windowMeter(value: unknown): PlanMeter | undefined {
  const window = asObject(value)
  if (window === undefined) return undefined
  const used = asNumber(window.used)
  const cap = asNumber(window.cap)
  if (used === undefined || cap === undefined || !(cap > 0)) return undefined
  return {
    percent: clampPercent((used / cap) * 100),
    limited: window.exceeded === true || used >= cap,
    resetsAt: timestampOf(window.resetAt),
  }
}

/**
 * The monthly pool. `/v1/billing/credits` reports only what is left, so the
 * allowance comes from the plan table; purchased and free credits top up the
 * same pool, exactly as the CLI's own usage overlay counts them.
 */
function monthlyMeter(
  credits: JsonObject | undefined,
  planID: unknown,
  subscription: JsonObject | undefined,
): PlanMeter | undefined {
  const monthlyRemaining = asNumber(credits?.monthlyCredits)
  const allowance = planAllowance(planID)
  if (monthlyRemaining === undefined || allowance === undefined) return undefined

  const extras =
    Math.max(0, asNumber(credits?.purchasedCredits) ?? 0) +
    Math.max(0, asNumber(credits?.freeCredits) ?? 0)
  const pool = allowance + extras
  if (!(pool > 0)) return undefined

  const remaining = Math.max(0, monthlyRemaining) + extras
  const used = Math.max(0, pool - remaining)
  return {
    percent: clampPercent((used / pool) * 100),
    limited: remaining <= 0,
    resetsAt: timestampOf(subscription?.currentPeriodEnd),
  }
}

function fetchTimeout(): AbortSignal | undefined {
  try {
    const timeout = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout
    if (typeof timeout === "function") return timeout(FETCH_TIMEOUT_MS)
  } catch {
    // An older runtime without AbortSignal.timeout: fetch without a deadline.
  }
  return undefined
}

/** One billing read; any failure answers undefined rather than throwing. */
async function getJSON(path: string, apiKey: string, orgID?: string): Promise<unknown | undefined> {
  try {
    const url = new URL(`${ORIGIN}${path}`)
    if (orgID !== undefined) url.searchParams.set("orgId", orgID)
    const signal = fetchTimeout()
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
 * The provider's API key: the active stored credential first, then
 * `CMD_API_KEY`. The host unwraps its credential listing to an array; the raw
 * API wraps it in `{ data }`, so both shapes are accepted.
 */
async function apiKey(client: unknown): Promise<string | undefined> {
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
          if (row?.integrationID !== COMMANDCODE_PROVIDER) continue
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

  const fromEnvironment = process.env.CMD_API_KEY
  return typeof fromEnvironment === "string" && fromEnvironment.length > 0 ? fromEnvironment : undefined
}

/**
 * Read CommandCode's plan windows. Undefined means the account has no key, no
 * plan, or the API did not answer; the caller keeps its last reading.
 */
export async function fetchCommandCodeQuota(client: unknown): Promise<PlanWindows | undefined> {
  const key = await apiKey(client)
  if (key === undefined) return undefined

  // Identity first: a team plan's quota endpoints are scoped by org id.
  const whoami = asObject(await getJSON(WHOAMI_PATH, key))
  const org = asObject(whoami?.org)
  const orgID = typeof org?.id === "string" && org.id.length > 0 ? org.id : undefined

  const [creditsPayload, subscriptionPayload] = await Promise.all([
    getJSON(CREDITS_PATH, key, orgID),
    getJSON(SUBSCRIPTIONS_PATH, key, orgID),
  ])

  const credits = asObject(creditsPayload)
  if (credits === undefined) return undefined

  const fields = asObject(credits.credits)
  const limits = asObject(credits.windowLimits)
  const subscription = asObject(asObject(subscriptionPayload)?.data)

  const windows: PlanWindows = {}
  const rolling = windowMeter(limits?.fiveHour)
  const weekly = windowMeter(limits?.weekly)
  const monthly = monthlyMeter(fields, subscription?.planId, subscription)
  if (rolling !== undefined) windows.rolling = rolling
  if (weekly !== undefined) windows.weekly = weekly
  if (monthly !== undefined) windows.monthly = monthly

  if (windows.rolling === undefined && windows.weekly === undefined && windows.monthly === undefined) {
    return undefined
  }
  return windows
}
