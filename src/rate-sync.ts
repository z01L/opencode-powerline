/**
 * The rate catalogue, on disk: fetch the model lists for the plans whose
 * rates can shift — OpenCode Go and CommandCode — once a fortnight, cache the
 * provider documents whole, and fall back to the built-in schedules until the
 * first read or fetch lands.
 *
 * The full models.dev catalogue is ~13 MB, but the line only needs the two
 * providers, and their endpoints are about 170 KB together — small enough to
 * cache as served. (A per-model TOML is smaller still, around 2 KB, but one
 * file describes one model: discovering every rate-shifted model that way
 * would take a directory listing and a request per model. One provider
 * request answers the same question for all of them, including models added
 * or repriced since the last fetch.)
 *
 * The cached documents are used while fresh copies are fetched in the
 * background, so the badge never blinks off during a refresh. A provider
 * whose document could not be fetched keeps its cached schedule — or the
 * built-in one — rather than dropping its badge; the expiry is two weeks,
 * and a model added mid-term appears on the first launch after the cache
 * turns over.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { parseRatePolicies, useRatePolicies, type RatePolicy } from "./rate.ts"

/** The providers whose time-based multipliers the line can draw. */
const PROVIDER_IDS = ["opencode-go", "commandcode"] as const

const catalogURL = (providerID: string): string =>
  `https://models.opencode.ai/experimental/v2.0/providers/${providerID}.json`

/** Two weeks. */
const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1_000

/** Bump when the cached shape changes; old files are ignored. */
const CACHE_VERSION = 2

const FETCH_TIMEOUT_MS = 60_000

/** The provider id to fall back to when a document omits its own. */
const FALLBACK_PROVIDER = "opencode-go"

interface CacheFile {
  v: number
  fetchedAt: number
  /** The provider documents exactly as models.dev served them, by provider id. */
  providers: Record<string, unknown>
}

type JsonObject = Record<string, unknown>

function asObject(value: unknown): JsonObject | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  return value as JsonObject
}

/** `$XDG_CACHE_HOME/opencode/statusline-rates.json`, or the usual macOS path. */
function cachePath(): string {
  const base = process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache")
  return join(base, "opencode", "statusline-rates.json")
}

function readCache(): CacheFile | undefined {
  try {
    const data = JSON.parse(readFileSync(cachePath(), "utf8")) as Partial<CacheFile>
    if (data.v !== CACHE_VERSION) return undefined
    if (typeof data.fetchedAt !== "number" || !Number.isFinite(data.fetchedAt)) return undefined
    const providers = asObject(data.providers)
    if (providers === undefined) return undefined
    for (const provider of Object.values(providers)) {
      const object = asObject(provider)
      if (object === undefined || asObject(object.models) === undefined) return undefined
    }
    return { v: CACHE_VERSION, fetchedAt: data.fetchedAt, providers }
  } catch {
    return undefined
  }
}

function writeCache(file: CacheFile): void {
  const path = cachePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    // Write beside the target and rename, so a crash mid-write leaves the
    // previous fortnight's schedule intact rather than half a file.
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(file))
    renameSync(temp, path)
  } catch {
    // A read-only or missing cache directory is not worth a line failure;
    // the in-memory policies still answer for this launch.
  }
}

/** Parse the cached or fetched documents into one policy set. */
function policiesFromProviders(providers: Record<string, unknown>): RatePolicy[] {
  const policies: RatePolicy[] = []
  for (const [providerID, provider] of Object.entries(providers)) {
    const object = asObject(provider)
    const id = typeof object?.id === "string" ? object.id : providerID || FALLBACK_PROVIDER
    policies.push(...parseRatePolicies({ [id]: provider }))
  }
  return policies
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

async function fetchProvider(providerID: string): Promise<JsonObject | undefined> {
  const signal = fetchTimeout()
  const response = await fetch(catalogURL(providerID), {
    headers: { accept: "application/json" },
    ...(signal === undefined ? {} : { signal }),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  const provider = asObject(await response.json())
  // A document whose shape changed says nothing useful; it is not cached.
  if (provider === undefined || asObject(provider.models) === undefined) return undefined
  return provider
}

async function refresh(): Promise<void> {
  const cached = readCache()
  const providers: Record<string, unknown> = { ...(cached?.providers ?? {}) }
  const fetched = new Set<string>()

  await Promise.all(
    PROVIDER_IDS.map(async (providerID) => {
      try {
        const provider = await fetchProvider(providerID)
        if (provider === undefined) return
        providers[providerID] = provider
        fetched.add(providerID)
      } catch (error) {
        console.warn(`opencode-powerline: ${providerID} rate catalogue refresh failed`, error)
      }
    }),
  )

  // Nothing landed: keep what is in memory and try again next launch.
  if (fetched.size === 0) return
  const policies = policiesFromProviders(providers)
  if (policies.length === 0) return

  useRatePolicies(policies, new Set(Object.keys(providers)))
  writeCache({
    v: CACHE_VERSION,
    // A partial fetch keeps the cache stale so the missing document is asked
    // for again next launch; the documents it did fetch are already usable.
    fetchedAt: fetched.size === PROVIDER_IDS.length ? Date.now() : 0,
    providers,
  })
}

let started = false

/**
 * Load the cache now, refresh it in the background when it is missing, stale
 * or incomplete. Called once from `setup`; later plugin reloads hit a warm
 * cache and send no request. Safe to call more than once.
 */
export function refreshRatePolicies(): void {
  if (started) return
  started = true

  const cached = readCache()
  const now = Date.now()
  if (cached !== undefined) {
    const policies = policiesFromProviders(cached.providers)
    if (policies.length > 0) {
      useRatePolicies(policies, new Set(Object.keys(cached.providers)))
      const complete = PROVIDER_IDS.every((providerID) => cached.providers[providerID] !== undefined)
      if (complete && now - cached.fetchedAt < CACHE_TTL_MS) return
    }
  }

  void refresh()
}
