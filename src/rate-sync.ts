/**
 * The rate catalogue, on disk: fetch OpenCode Go's model list once a
 * fortnight, cache the provider document whole, and fall back to the built-in
 * Go schedule until the first read or fetch lands.
 *
 * The full models.dev catalogue is ~13 MB, but the line only needs Go, and
 * the provider endpoint is 64 KB — small enough to cache as served. (A
 * per-model TOML is smaller still, around 2 KB, but one file describes one
 * model: discovering every rate-shifted Go model that way would take a
 * directory listing and a request per model. One provider request answers
 * the same question for all of them, including models added or repriced since
 * the last fetch.)
 *
 * The cached document is used while a fresh copy is fetched in the
 * background, so the badge never blinks off during a refresh. The expiry is
 * two weeks: rate schedules move slowly, and a model added mid-term appears
 * on the first launch after the cache turns over.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { parseRatePolicies, useRatePolicies, type RatePolicy } from "./rate.ts"

const CATALOG_URL = "https://models.opencode.ai/experimental/v2.0/providers/opencode-go.json"

/** Two weeks. */
const CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1_000

/** Bump when the cached shape changes; old files are ignored. */
const CACHE_VERSION = 1

const FETCH_TIMEOUT_MS = 60_000

/** The provider id to fall back to when the document omits its own. */
const FALLBACK_PROVIDER = "opencode-go"

interface CacheFile {
  v: number
  fetchedAt: number
  /** The provider document exactly as models.dev served it. */
  provider: Record<string, unknown>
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
    if (typeof data.provider !== "object" || data.provider === null) return undefined
    if (typeof data.provider.models !== "object" || data.provider.models === null) return undefined
    return { v: CACHE_VERSION, fetchedAt: data.fetchedAt, provider: data.provider }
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

/** Parse one provider document; the API's full form is a map of providers. */
function policiesFromProvider(provider: unknown): RatePolicy[] {
  const object = provider as { id?: unknown } | undefined
  const providerID = typeof object?.id === "string" ? object.id : FALLBACK_PROVIDER
  return parseRatePolicies({ [providerID]: provider })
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

async function refresh(): Promise<void> {
  try {
    const signal = fetchTimeout()
    const response = await fetch(CATALOG_URL, {
      headers: { accept: "application/json" },
      ...(signal === undefined ? {} : { signal }),
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const provider = (await response.json()) as Record<string, unknown>
    const policies = policiesFromProvider(provider)
    // A document whose shape changed says nothing useful; keep what we have
    // and do not poison the cache with it.
    if (policies.length === 0) return
    useRatePolicies(policies)
    writeCache({ v: CACHE_VERSION, fetchedAt: Date.now(), provider })
  } catch (error) {
    console.warn("opencode-statusline-powerline: rate catalogue refresh failed", error)
  }
}

let started = false

/**
 * Load the cache now, refresh it in the background when it is missing or
 * stale. Called once from `setup`; later plugin reloads hit a warm cache and
 * send no request. Safe to call more than once.
 */
export function refreshRatePolicies(): void {
  if (started) return
  started = true

  const cached = readCache()
  const now = Date.now()
  if (cached !== undefined) {
    const policies = policiesFromProvider(cached.provider)
    if (policies.length > 0) {
      useRatePolicies(policies)
      if (now - cached.fetchedAt < CACHE_TTL_MS) return
    }
  }

  void refresh()
}
