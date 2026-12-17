/**
 * Time-based rate windows: when a provider changes a model's token price for
 * part of the day — a peak surcharge, or an off-peak discount — the line can
 * say so next to the model.
 *
 * The catalogue says this with `cost.multipliers`: a `when` clause over UTC
 * days and hours, and the `factor` the price is scaled by. The host's own
 * model list flattens cost to a plain price and drops the multipliers, so the
 * schedule is read from the published catalogue (`rate-sync.ts` fetches Go's
 * provider document every two weeks and caches it whole) and evaluated here.
 * Only clauses this module fully understands are used — UTC days and hour
 * windows with a numeric factor — so a holiday, date, context-size or
 * service-tier rule never turns into a guessed badge.
 *
 * A factor above 1 is a surcharge (Go's and CommandCode's DeepSeek models
 * double from 01:00 to 04:00 and from 06:00 to 10:00 UTC, Monday to Friday);
 * a factor below 1 is a discount, which is how an off-peak rate can be
 * expressed when the base price is the peak one. Go applies no
 * Chinese-holiday exception — that is on the direct `deepseek` entries, whose
 * `not holiday` clause is therefore skipped. A built-in copy of both
 * schedules keeps the badge working on the first paint, before the cache is
 * read or fetched.
 */

/** One daily window, in minutes from UTC midnight. `start` is in, `end` is out. */
export interface RateWindow {
  start: number
  end: number
}

/** A provider's rate policy: which models, which weekdays, which windows. */
export interface RatePolicy {
  provider: string
  /** Model ids the policy covers, compiled to one anchored pattern. */
  models: RegExp
  weekdays: ReadonlySet<number>
  windows: readonly RateWindow[]
  /** What the model's token price is multiplied by inside the windows. */
  factor: number
}

/** A live rate reading: the price multiplier, its direction, and its end. */
export interface RateReading {
  factor: number
  /** A factor above 1 is a peak surcharge, below 1 an off-peak discount. */
  kind: "surcharge" | "discount"
  /** Epoch ms at which the window closes and the rate returns to base. */
  endsAt: number
}

const MINUTE_MS = 60_000

/** The weekday peak windows both DeepSeek catalogues use. */
const DEEPSEEK_PEAK_WINDOWS: readonly RateWindow[] = [
  { start: 60, end: 240 },
  { start: 360, end: 600 },
]

const DEEPSEEK_PEAK_DAYS = new Set([1, 2, 3, 4, 5])

/** The schedule Go documents, used until the catalogue lands. */
const GO_FALLBACK: RatePolicy = {
  provider: "opencode-go",
  models: /^(?:deepseek-v4\.1-flash|deepseek-v4-pro)(?:-|$)/,
  weekdays: DEEPSEEK_PEAK_DAYS,
  windows: DEEPSEEK_PEAK_WINDOWS,
  factor: 2,
}

/** CommandCode serves the same DeepSeek models under a vendor-prefixed id. */
const COMMANDCODE_FALLBACK: RatePolicy = {
  provider: "commandcode",
  models: /^deepseek\/(?:deepseek-v4\.1-flash|deepseek-v4-pro|deepseek-v4-flash)(?:-|$)/,
  weekdays: DEEPSEEK_PEAK_DAYS,
  windows: DEEPSEEK_PEAK_WINDOWS,
  factor: 2,
}

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6]

const DAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
}

/** The fallback used until the catalogue lands. */
const FALLBACK_RATE_POLICIES: readonly RatePolicy[] = [GO_FALLBACK, COMMANDCODE_FALLBACK]

let byProvider = indexPolicies(FALLBACK_RATE_POLICIES)

function indexPolicies(list: readonly RatePolicy[]): Map<string, RatePolicy[]> {
  const index = new Map<string, RatePolicy[]>()
  for (const policy of list) {
    const bucket = index.get(policy.provider)
    if (bucket === undefined) index.set(policy.provider, [policy])
    else bucket.push(policy)
  }
  return index
}

/**
 * Swap in a freshly parsed or cached set; an empty result keeps the fallback.
 * `covered` names the providers the fresh set speaks for: a provider whose
 * document was not fetched keeps the policies already in hand, while one
 * whose document was fetched with no multipliers drops them.
 */
export function useRatePolicies(next: readonly RatePolicy[], covered?: ReadonlySet<string>): void {
  if (next.length === 0) {
    byProvider = indexPolicies(FALLBACK_RATE_POLICIES)
    return
  }
  const indexed = indexPolicies(next)
  if (covered !== undefined) {
    for (const [provider, policies] of byProvider) {
      if (!covered.has(provider) && !indexed.has(provider)) indexed.set(provider, policies)
    }
  }
  byProvider = indexed
}

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as JsonObject
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined
}

/** `01:30` -> 90 minutes from UTC midnight. */
function minutesOf(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined
  const match = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (match === null) return undefined
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 24 || minutes > 59) return undefined
  const total = hours * 60 + minutes
  return total <= 1440 ? total : undefined
}

/** `{ in: [mon, tue] }` -> `[1, 2]`; a missing clause means every day. */
function weekdaysFrom(value: unknown): number[] | undefined {
  if (value === undefined) return ALL_DAYS
  const clause = asObject(value)
  if (clause === undefined) return undefined
  if (Object.keys(clause).some((key) => key !== "in")) return undefined
  const days = asArray(clause.in)
  if (days === undefined || days.length === 0) return undefined
  const out: number[] = []
  for (const day of days) {
    if (typeof day !== "string") return undefined
    const index = DAY_INDEX[day.toLowerCase()]
    if (index === undefined) return undefined
    if (!out.includes(index)) out.push(index)
  }
  return out.sort()
}

/**
 * One window from a `when` fragment. The catalogue splits a range over two
 * `utc_hours` nodes inside an `all` (`gte` in one, `lt` in another), so the
 * fragment is walked and the bounds combined. An open-ended bound means the
 * rest of the day (`gte` alone) or from midnight (`lt` alone); anything this
 * evaluator cannot honour makes the whole clause unsupported.
 */
function windowFrom(value: unknown): RateWindow | undefined {
  let start: number | undefined
  let end: number | undefined

  const visit = (node: unknown): boolean => {
    const object = asObject(node)
    if (object === undefined) return false

    if (object.utc_hours !== undefined) {
      const hours = asObject(object.utc_hours)
      if (hours === undefined) return false
      for (const key of Object.keys(hours)) {
        if (key !== "gte" && key !== "lt") return false
        const minutes = minutesOf(hours[key])
        if (minutes === undefined) return false
        if (key === "gte") {
          if (start !== undefined && start !== minutes) return false
          start = minutes
        } else {
          if (end !== undefined && end !== minutes) return false
          end = minutes
        }
      }
    }

    if (object.all !== undefined) {
      const all = asArray(object.all)
      if (all === undefined || all.length === 0) return false
      for (const part of all) if (!visit(part)) return false
    }

    // Nested `any` and every other condition (holidays, dates, tiers) are
    // outside what this evaluator can honour.
    if (object.any !== undefined) return false
    for (const key of Object.keys(object)) {
      if (key !== "utc_hours" && key !== "all") return false
    }
    return true
  }

  if (!visit(value)) return undefined
  const from = start ?? 0
  const to = end ?? 1440
  if (from >= to) return undefined
  return { start: from, end: to }
}

interface Schedule {
  weekdays: number[]
  windows: RateWindow[]
}

/** A `when` clause reduced to the days and windows the line can evaluate. */
function scheduleFrom(value: unknown): Schedule | undefined {
  const when = asObject(value)
  if (when === undefined) return undefined
  for (const key of Object.keys(when)) {
    if (key !== "utc_days" && key !== "any" && key !== "all" && key !== "utc_hours") return undefined
  }

  const weekdays = weekdaysFrom(when.utc_days)
  if (weekdays === undefined) return undefined

  const windows: RateWindow[] = []
  if (when.any !== undefined) {
    const any = asArray(when.any)
    if (any === undefined || any.length === 0) return undefined
    for (const node of any) {
      const window = windowFrom(node)
      if (window === undefined) return undefined
      windows.push(window)
    }
  } else {
    const fragment: JsonObject = {}
    if (when.all !== undefined) fragment.all = when.all
    if (when.utc_hours !== undefined) fragment.utc_hours = when.utc_hours
    const window = windowFrom(fragment)
    if (window === undefined) return undefined
    windows.push(window)
  }

  return { weekdays, windows }
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * A multiplier's factor. Usually a number, but the catalogue can scope one to
 * text tokens (`{ text: 2 }`); for a chat model that is the whole bill, so the
 * numeric text factor is accepted. Token-by-token objects are left alone.
 */
function factorOf(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined
  const object = asObject(value)
  if (object === undefined) return undefined
  return typeof object.text === "number" && Number.isFinite(object.text) ? object.text : undefined
}

/**
 * Lift every supported time-based multiplier out of a models.dev catalogue.
 * Both surcharges and discounts are kept: a new off-peak discount for a Go
 * model is the same shape as the DeepSeek peak, only the factor points the
 * other way. Models with the same provider, factor, days and windows share
 * one policy; a model id that shows up twice is listed once.
 */
export function parseRatePolicies(catalog: unknown): RatePolicy[] {
  const providers = asObject(catalog)
  if (providers === undefined) return []

  const groups = new Map<
    string,
    { provider: string; weekdays: number[]; windows: RateWindow[]; factor: number; ids: Set<string> }
  >()

  for (const [providerID, rawProvider] of Object.entries(providers)) {
    const provider = asObject(rawProvider)
    if (provider === undefined) continue
    const models = asObject(provider.models)
    if (models === undefined) continue

    for (const [modelKey, rawModel] of Object.entries(models)) {
      const model = asObject(rawModel)
      if (model === undefined) continue
      const cost = asObject(model.cost)
      if (cost === undefined) continue
      const multipliers = asArray(cost.multipliers)
      if (multipliers === undefined) continue

      const id =
        typeof model.id === "string"
          ? model.id
          : typeof model.modelID === "string"
            ? model.modelID
            : modelKey

      for (const rawMultiplier of multipliers) {
        const multiplier = asObject(rawMultiplier)
        if (multiplier === undefined) continue
        const factor = factorOf(multiplier.factor)
        if (factor === undefined || factor <= 0 || factor === 1) continue
        const schedule = scheduleFrom(multiplier.when)
        if (schedule === undefined) continue

        const key = [
          providerID,
          factor,
          schedule.weekdays.join(","),
          schedule.windows.map((window) => `${window.start}-${window.end}`).join(","),
        ].join("|")

        let group = groups.get(key)
        if (group === undefined) {
          group = {
            provider: providerID,
            weekdays: schedule.weekdays,
            windows: schedule.windows,
            factor,
            ids: new Set(),
          }
          groups.set(key, group)
        }
        group.ids.add(id)
      }
    }
  }

  const out: RatePolicy[] = []
  for (const group of groups.values()) {
    const pattern = `^(?:${[...group.ids].sort().map(escapeRegex).join("|")})$`
    try {
      out.push({
        provider: group.provider,
        models: new RegExp(pattern),
        weekdays: new Set(group.weekdays),
        windows: group.windows,
        factor: group.factor,
      })
    } catch {
      // A malformed id pattern costs one policy, never the line.
    }
  }

  out.sort((a, b) => a.provider.localeCompare(b.provider) || b.factor - a.factor)
  return out
}

/** UTC midnight of the day `now` falls in. */
function dayStart(now: number): number {
  const date = new Date(now)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}

/** The reading for a policy at `now`, if one of its windows is open. */
function readingFor(policy: RatePolicy, now: number): RateReading | undefined {
  const date = new Date(now)
  if (!policy.weekdays.has(date.getUTCDay())) return undefined
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes()
  for (const window of policy.windows) {
    if (minutes < window.start || minutes >= window.end) continue
    return {
      factor: policy.factor,
      kind: policy.factor > 1 ? "surcharge" : "discount",
      endsAt: dayStart(now) + window.end * MINUTE_MS,
    }
  }
  return undefined
}

function policiesFor(providerID: string, modelID: string): RatePolicy[] {
  const out: RatePolicy[] = []
  for (const policy of byProvider.get(providerID) ?? []) {
    if (policy.models.test(modelID)) out.push(policy)
  }
  return out
}

/**
 * The rate reading for a model, or undefined when its rate is at base right
 * now (or no supported policy covers it). A model can carry several policies
 * — a weekday surcharge and a weekend discount, say — so every matching
 * window is checked, not just the first.
 */
export function rateReading(
  providerID: string | undefined,
  modelID: string | undefined,
  now: number = Date.now(),
): RateReading | undefined {
  if (providerID === undefined || modelID === undefined) return undefined
  for (const policy of policiesFor(providerID, modelID)) {
    const reading = readingFor(policy, now)
    if (reading !== undefined) return reading
  }
  return undefined
}
