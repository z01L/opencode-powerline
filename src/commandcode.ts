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
import {
  activeApiKey,
  asNumber,
  asObject,
  clampPercent,
  fetchTimeout,
  timestampOf,
  type JsonObject,
  type PlanMeter,
  type PlanWindows,
} from "./quota.ts"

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

/** One billing read; any failure answers undefined rather than throwing. */
async function getJSON(path: string, apiKey: string, orgID?: string): Promise<unknown | undefined> {
  try {
    const url = new URL(`${ORIGIN}${path}`)
    if (orgID !== undefined) url.searchParams.set("orgId", orgID)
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
 * Read CommandCode's plan windows. Undefined means the account has no key, no
 * plan, or the API did not answer; the caller keeps its last reading.
 */
export async function fetchCommandCodeQuota(client: unknown): Promise<PlanWindows | undefined> {
  const key = await activeApiKey(client, COMMANDCODE_PROVIDER, ["CMD_API_KEY"])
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
