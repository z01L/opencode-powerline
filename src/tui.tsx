/** @jsxImportSource @opentui/solid */
/**
 * opencode-powerline — a Tokyo Night powerline status line for
 * OpenCode's TUI.
 *
 *   Left  (the chain):                       [agent] [model] [folder] [git branch + changes]
 *                                             — a model with zero data retention requested
 *                                               carries ZDR; a rate-shifted one ▲2× / ▼50% →17:00
 *   Right, local model (rashidrazak's metrics):
 *           [sub-agents] [shells] [speed] [context] [cache] [cost]
 *   Right, paid model (the quota face):
 *           [sub-agents] [context] [tokens] [5h] [7d] [month] [cost]
 *           — all three windows always on the line, each carrying its reset
 *             countdown and remaining share. Each reading belongs to the
 *             spend it measures: the windows only for a session on the plan
 *             that reports them — OpenCode Go's, or CommandCode's own — the
 *             budget for one on OpenCode's billing with no window on the
 *             line, and a metered session on a provider brought by key draws
 *             the tokens and the cost alone.
 *
 * A lean rewrite of the upstream plugin: the estimation maths and the host
 * reads that matter, without the configuration system, palette indirection,
 * multi-surface placement, guard layers, statistics and resume seeding. The
 * shared readings (session record, context window, branch, diff, shells,
 * speed, quota) are computed once per paint and every compaction level
 * re-renders from them; the 250ms ticker runs only while something is
 * streaming, and a 1s heartbeat keeps the settled figures and the quota
 * countdowns honest while idle.
 *
 * Per-paint reads stay off the heavy structures: the model catalogue is
 * resolved once per entry (invalidated by the host's own update events), the
 * context window scans the transcript newest-first and stops at the occupant,
 * and a paint whose cells did not move hands back the previous array so Solid
 * suppresses the re-render entirely.
 *
 * Speed figures are estimated from streamed characters, calibrated against
 * the exact token counts each settled step reports, and folded per turn —
 * see meter.ts. Uncommitted changes come from the host's VCS registry; no
 * `git` command is ever run.
 */
import { Plugin } from "@opencode/plugin/tui"
import { createMemo, createSignal, Show, type JSX } from "solid-js"
import {
  TN,
  ICON_BRANCH,
  ICON_FOLDER,
  ICON_AUTO,
  ICON_PLAN,
  ICON_MODEL,
  ICON_CTX,
  ICON_CLOCK,
  ICON_CAL,
  ICON_FLEET,
  seg,
  p,
  bar,
  oppositeDark,
  partsEqual,
  renderLeftChain,
  renderRightChain,
  chainWidth,
  pickLevel,
  type Part,
  type Segment,
} from "./theme.ts"
import {
  createMeter,
  observe,
  liveRate,
  cumulativeRate,
  beginStep,
  recordStreamed,
  beginToolInput,
  endToolInput,
  endStep,
  failStep,
  beginTurn,
  endTurn,
  notePeak,
  isActive,
  gaugePeak,
  formatRate,
  speedColor,
  type Meter,
  type DeltaSource,
} from "./meter.ts"
import { rateReading, type RateReading } from "./rate.ts"
import { refreshRatePolicies } from "./rate-sync.ts"
import {
  COMMANDCODE_PROVIDER,
  fetchCommandCodeQuota,
  type PlanMeter,
  type PlanWindows,
} from "./commandcode.ts"
import {
  compact,
  money,
  clock,
  countdown,
  elapsed,
  contextUsed,
  cacheShare,
  shellsLabel,
  tokenTotal,
  remainingShare,
  truncate,
  latestWindow,
  descendants,
  type ModelRef,
  type PlanWindow,
  type SessionRow,
  type TokenRecord,
  type WindowRow,
} from "./format.ts"

/** How often the line repaints while something is streaming. */
const TICK_MS = 250

/** How often the settled figures repaint while idle. */
const HEARTBEAT_MS = 1_000

/** The uncommitted-change reading is cached this long, and re-asked after a turn. */
const DIFF_REFRESH_MS = 5_000

/** Sub-agent cells drawn in the fleet segment; the count carries the rest. */
const AGENT_SHOWN = 3

/**
 * The plan's quota is cached this long, and re-asked after a turn. The read
 * crosses the client and may reach the provider, so it keeps well away from
 * the paint path.
 */
const QUOTA_REFRESH_MS = 60_000

/**
 * The per-session meters live on `globalThis`, not in `setup`: OpenCode
 * hot-reloads the plugin whenever a source file is saved, and the meters —
 * readings, high-water marks and calibration — must survive the reload so
 * the line keeps painting instead of going dark mid-turn.
 */
const METERS_KEY = "__opencodePowerlineMeters"

const sharedMeters = (): Map<string, Meter> => {
  const shared = globalThis as Record<string, unknown>
  const existing = shared[METERS_KEY]
  if (existing instanceof Map) return existing as Map<string, Meter>
  const meters = new Map<string, Meter>()
  shared[METERS_KEY] = meters
  return meters
}

/** The bits of the event payloads this plugin reads. */
interface Event {
  type?: string
  created?: number
  data?: {
    sessionID?: string
    assistantMessageID?: string
    delta?: string
    tokens?: { output?: number; reasoning?: number }
  }
}

/** What the session record carries, read defensively. */
interface SessionUsage {
  cost?: number
  tokens?: TokenRecord
  model?: { id?: string; providerID?: string }
  location?: SessionLocation
  agent?: string | { name?: string }
  agentID?: string
  time?: { created?: number; busy?: number; idle?: number }
}

/** Where a session's working tree lives. */
type SessionLocation = { directory?: string | null; workspaceID?: string }

/** A file's status entry as the host reports it, read defensively. */
interface StatusFile {
  additions?: number
  deletions?: number
}

interface DiffReading {
  added: number
  deleted: number
  at: number
}

/** One price tier of a catalogue model, read defensively (the host may send either shape). */
interface ModelPrice {
  input?: number
  output?: number
  cache?: { read?: number; write?: number }
  cache_read?: number
  cache_write?: number
}

/** A model catalogue entry: display name, declared context window and price, read defensively. */
interface CatalogEntry {
  id?: string
  providerID?: string
  name?: string
  /** The resolved request headers the host will send for this model. */
  headers?: Record<string, unknown>
  limit?: { context?: number }
  cost?: ModelPrice | ModelPrice[]
}

/** One quota window as the host reports it: what is spent, and when it renews. */
interface UsageMeter {
  percent?: number
  limited?: boolean
  resetsAt?: number
}

/** A pay-as-you-go budget on the workspace. */
interface UsageBudget {
  id?: string
  limit?: number
  spent?: number
  picked?: boolean
  resetsAt?: number
}

/** The workspace's plan quota, as the host reports it. */
interface UsageLimits {
  go?: { rolling?: UsageMeter; weekly?: UsageMeter; monthly?: UsageMeter }
  budgets?: UsageBudget[]
}

interface QuotaReading {
  /** The plan's three windows, or null when the source reports none. */
  windows: PlanWindows | null
  /** The workspace's budgets; the host reports them, a provider does not. */
  budgets: UsageBudget[]
  /** The monthly window's label: Go's fixed `30d`, or a billing `1mo`. */
  monthlyLabel: string
  at: number
}

/** One running sub-agent: how long it has been at it, and whether it is streaming. */
interface AgentReading {
  /** Wall time since the host created its session. */
  elapsed: number
  /** Streaming this instant, rather than parked in a tool call. */
  live: boolean
}

/** The sub-agents at work under a session. */
interface FleetReading {
  count: number
  /** The running agents in spawn order, so each one keeps its cell. */
  agents: AgentReading[]
}

/** One quota segment's content, before a shade is picked for it. */
interface QuotaMeter {
  window: PlanWindow
  /** The window's name, drawn after the reset countdown. */
  label: string
  icon: string
  accent: string
  /** Share of the window still available, 0–100. */
  remaining: number
  resetsAt: number | undefined
}

/** One compaction level: what a narrower pane gives up, in order. */
interface Level {
  gauge?: boolean
  tokens?: boolean
  compactLeft?: boolean
  cost?: boolean
  cache?: boolean
  shells?: boolean
  model?: boolean
  /** The reset countdowns on the quota windows. */
  quotaReset?: boolean
  /** The monthly window, once one segment too many. */
  quotaMonthly?: boolean
  /** The workspace budget. */
  budget?: boolean
  /** The per-agent elapsed figures; the work glyphs stay. */
  agentTimes?: boolean
  /** The whole sub-agent segment, count included. */
  agents?: boolean
}

/**
 * Progressive compaction: when the line would
 * overflow the pane, whole features move out until it fits — the budget
 * reading first, then the speed gauge, the sub-agents' elapsed figures, the
 * token counts, the quota countdown and the month, then left truncation,
 * then the quiet segments, and the model and the fleet's count last.
 */
const LEVELS: Level[] = [
  {},
  { budget: false },
  { budget: false, gauge: false },
  {
    budget: false,
    gauge: false,
    agentTimes: false,
  },
  {
    budget: false,
    gauge: false,
    agentTimes: false,
    tokens: false,
  },
  {
    budget: false,
    gauge: false,
    agentTimes: false,
    tokens: false,
    quotaReset: false,
  },
  {
    budget: false,
    gauge: false,
    agentTimes: false,
    tokens: false,
    quotaReset: false,
    quotaMonthly: false,
  },
  {
    budget: false,
    gauge: false,
    agentTimes: false,
    tokens: false,
    quotaReset: false,
    quotaMonthly: false,
    compactLeft: true,
    cost: false,
  },
  {
    budget: false,
    gauge: false,
    agentTimes: false,
    tokens: false,
    quotaReset: false,
    quotaMonthly: false,
    compactLeft: true,
    cost: false,
    cache: false,
    shells: false,
  },
  {
    budget: false,
    gauge: false,
    agentTimes: false,
    tokens: false,
    quotaReset: false,
    quotaMonthly: false,
    compactLeft: true,
    cost: false,
    cache: false,
    shells: false,
    model: false,
    agents: false,
  },
]

/** Everything one paint reads once and every compaction level re-renders from. */
interface Readings {
  session: SessionUsage | undefined
  location: SessionLocation
  window: { tokens?: TokenRecord; model?: ModelRef }
  limit: number | undefined
  modelName: string | undefined
  branch: string | undefined
  diff: DiffReading | undefined
  shells: number
  meter: Meter | undefined
  live: number | undefined
  cum: number | undefined
  now: number
  /** The sub-agents at work under this session, when any are running. */
  fleet: FleetReading | undefined
  /** The model bills per token: the right chain reads quota and cost, not speed. */
  paid: boolean
  /**
   * The spend runs through OpenCode's own billing — the Console catalog or
   * the Go plan — so the workspace's budget is this session's reading. A
   * metered session on a provider brought by key never goes through the
   * workspace, and the budget is not its reading.
   */
  onPlan: boolean
  /** The model's rate is shifted right now, and when that window closes. */
  rate: RateReading | undefined
  /** The model's requests ask the provider for zero data retention. */
  zdr: boolean
  /** The session's cumulative tokens — what a paid model has billed. */
  tokens: TokenRecord | undefined
  /** The plan reading for this session's provider, when it has one. */
  quota: QuotaReading | undefined
}

export default Plugin.define({
  id: "opencode-powerline",
  setup(context) {
    // Rate schedules come from the cached catalogue; a stale copy is used
    // while the fortnightly refresh runs in the background, off the paint path.
    refreshRatePolicies()

    const meters = sharedMeters()
    const [version, setVersion] = createSignal(0, { equals: false })
    const bump = () => setVersion((value) => value + 1)

    /** Keeps the settled figures and the quota countdowns repainting while idle. */
    const heartbeat = setInterval(bump, HEARTBEAT_MS)
    /** Runs only while something is streaming; a delta wakes it again. */
    let timer: ReturnType<typeof setInterval> | undefined
    const tick = () => {
      if (timer !== undefined) return
      timer = setInterval(() => {
        bump()
        const now = Date.now()
        let alive = false
        for (const meter of meters.values()) {
          if (isActive(meter, now)) alive = true
        }
        if (!alive && timer !== undefined) {
          clearInterval(timer)
          timer = undefined
        }
      }, TICK_MS)
    }

    const meterOf = (sessionID: string): Meter => {
      let meter = meters.get(sessionID)
      if (meter === undefined) {
        meter = createMeter()
        meters.set(sessionID, meter)
      }
      return meter
    }

    /**
     * A plugin bug must never take the interface down: every handler reports
     * and resumes instead of throwing into the host.
     */
    const safely = (handler: (event: Event) => void) => (event: Event) => {
      try {
        handler(event)
      } catch (error) {
        console.warn("opencode-powerline: handler failed", error)
      }
    }

    const sessionOf = (event: Event): string | undefined =>
      typeof event?.data?.sessionID === "string" ? event.data.sessionID : undefined

    const onDelta = (source: DeltaSource) => (event: Event) => {
      const data = event?.data
      if (!data || typeof data.sessionID !== "string") return
      const { delta } = data
      if (typeof delta !== "string" || delta.length === 0) return
      observe(meterOf(data.sessionID), Date.now(), delta.length, event.created, data.assistantMessageID, source)
      tick()
    }

    const onTurnEnd = (event: Event) => {
      const sessionID = sessionOf(event)
      if (!sessionID) return
      endTurn(meterOf(sessionID), Date.now())
      // The turn just wrote to the working tree and spent against the plan:
      // mark both readings stale so the next paint re-asks rather than
      // waiting out their intervals.
      const location = sessionLocation(sessionID)
      const reading = diffs.get(diffKey(location))
      if (reading) reading.at = 0
      staleQuota()
      bump()
    }

    /** Subscribe defensively: an event this host does not know must not break setup. */
    const on = (name: string, handler: (event: Event) => void): (() => void) => {
      try {
        const register = context.data.on as unknown as (n: string, h: (e: Event) => void) => () => void
        return register(name, safely(handler))
      } catch {
        return () => {}
      }
    }

    const stops = [
      on("session.text.delta", onDelta("text")),
      on("session.reasoning.delta", onDelta("reasoning")),
      on("session.tool.input.delta", onDelta("tool")),
      on("session.step.started", (event: Event) => {
        const data = event?.data
        if (typeof data?.sessionID !== "string" || typeof data?.assistantMessageID !== "string") return
        const started = typeof event.created === "number" && event.created > 0 ? event.created : Date.now()
        beginStep(meterOf(data.sessionID), data.assistantMessageID, started, Date.now())
      }),
      on("session.step.streamed", (event: Event) => {
        const data = event?.data
        if (typeof data?.sessionID !== "string" || typeof data?.assistantMessageID !== "string") return
        if (typeof event.created !== "number" || event.created <= 0) return
        recordStreamed(meterOf(data.sessionID), data.assistantMessageID, event.created)
      }),
      on("session.step.ended", (event: Event) => {
        const data = event?.data
        const tokens = data?.tokens
        if (typeof data?.sessionID !== "string" || typeof data?.assistantMessageID !== "string" || !tokens) return
        const endedAt = typeof event.created === "number" && event.created > 0 ? event.created : Date.now()
        endStep(meterOf(data.sessionID), data.assistantMessageID, tokens, endedAt, Date.now())
        bump()
      }),
      on("session.step.failed", (event: Event) => {
        const data = event?.data
        if (typeof data?.sessionID !== "string" || typeof data?.assistantMessageID !== "string") return
        const tokens = data.tokens ?? {}
        const endedAt = typeof event.created === "number" && event.created > 0 ? event.created : Date.now()
        failStep(meterOf(data.sessionID), data.assistantMessageID, tokens, endedAt, Date.now())
        bump()
      }),
      on("session.tool.input.started", (event: Event) => {
        const data = event?.data
        if (typeof data?.sessionID !== "string") return
        beginToolInput(meterOf(data.sessionID), data.assistantMessageID, Date.now())
      }),
      on("session.tool.input.ended", (event: Event) => {
        const data = event?.data
        if (typeof data?.sessionID !== "string") return
        endToolInput(meterOf(data.sessionID), data.assistantMessageID, Date.now())
      }),
      on("session.execution.started", (event: Event) => {
        const sessionID = sessionOf(event)
        if (!sessionID) return
        beginTurn(meterOf(sessionID), Date.now())
      }),
      on("session.execution.succeeded", onTurnEnd),
      on("session.execution.failed", onTurnEnd),
      on("session.execution.interrupted", onTurnEnd),
      // A late belt for a turn whose settlement never arrived.
      on("session.idle", onTurnEnd),
      // A sub-agent spawning, finishing or changing status moves the fleet
      // reading, which is read from the session tree rather than from a meter.
      on("session.created", () => bump()),
      on("session.deleted", () => bump()),
      on("session.status", () => bump()),
      // Cost, tokens and the context window live on the session record.
      on("session.usage.updated", () => bump()),
      on("session.model.selected", () => bump()),
      on("vcs.branch.updated", () => bump()),
      // The catalogue changed under a cached model entry: drop the cache and repaint.
      on("model.updated", () => {
        modelCache.clear()
        bump()
      }),
      on("provider.updated", () => {
        modelCache.clear()
        bump()
      }),
      // A credential or plan change can move the quota windows: re-read, but
      // keep the numbers up until the fresh ones land.
      on("credential.updated", () => {
        staleQuota()
        bump()
      }),
    ]

    // ---------------------------------------------------------------- reads

    const sessionUsage = (sessionID: string): SessionUsage | undefined =>
      context.data.session.get(sessionID) as SessionUsage | undefined

    const sessionLocation = (sessionID: string): SessionLocation =>
      sessionUsage(sessionID)?.location ?? context.location ?? context.data.location.default()

    /**
     * The window's occupant: the newest assistant message that has reported
     * usage. The session record's token totals are cumulative across turns,
     * so the context and cache segments read the last request's own record.
     */
    const windowInfo = (sessionID: string): { tokens?: TokenRecord; model?: ModelRef } =>
      latestWindow(context.data.session.message.list(sessionID) as WindowRow[] | undefined)

    /**
     * Catalogue entries are stable while a location is open, and the catalogue
     * is large (thousands of models across providers) — resolving each one once
     * keeps the linear scan off the per-paint path. Misses are remembered too,
     * but only when the catalogue has loaded; an empty listing means "not yet
     * synced", and a later `model.updated`/`provider.updated` event clears the
     * cache so a changed entry is picked up.
     */
    const modelCache = new Map<string, CatalogEntry | undefined>()
    const modelCacheKey = (model: ModelRef): string => `${model.providerID}\u0000${model.id}`

    /** The model's catalogue entry: its display name and declared context window. */
    const modelInfo = (model: ModelRef | undefined) => {
      if (!model?.id || !model.providerID) return undefined
      const key = modelCacheKey(model)
      if (modelCache.has(key)) return modelCache.get(key)
      try {
        const location = context.location ?? context.data.location.default()
        const entries = (context.data.location.model.list(location) ?? []) as CatalogEntry[]
        for (const entry of entries) {
          if (entry?.id === model.id && entry.providerID === model.providerID) {
            modelCache.set(key, entry)
            return entry
          }
        }
        if (entries.length > 0) modelCache.set(key, undefined)
      } catch {
        // The catalogue is a nicety, never a requirement.
      }
      return undefined
    }

    /**
     * Whether the model's resolved request headers ask the provider for zero
     * data retention. CommandCode enables it with `x-cmd-zdr: 1`, and the
     * host folds the provider's settings into the model entry it lists, so
     * this reads the same header the request will carry. It is a reading of
     * configuration, not of what the provider did with the request.
     */
    const zeroRetention = (info: CatalogEntry | undefined): boolean => {
      const headers = info?.headers
      if (headers === undefined || headers === null) return false
      for (const [name, raw] of Object.entries(headers)) {
        if (name.toLowerCase() !== "x-cmd-zdr") continue
        if (typeof raw === "number") return raw !== 0
        if (typeof raw === "boolean") return raw
        if (typeof raw !== "string") return false
        const value = raw.trim().toLowerCase()
        return value !== "" && value !== "0" && value !== "false"
      }
      return false
    }

    /** The working branch, from the host's cached VCS info. */
    const branchOf = (location: SessionLocation): string | undefined => {
      try {
        const ref = location.directory
          ? { directory: location.directory, workspaceID: location.workspaceID }
          : undefined
        const vcs = context.data.location.vcs?.info?.(ref) as
          | { branch?: { current?: string } | string }
          | undefined
        if (vcs === undefined) return undefined
        if (typeof vcs.branch === "string") return vcs.branch.length > 0 ? vcs.branch : undefined
        const current = vcs.branch?.current
        return typeof current === "string" && current.length > 0 ? current : undefined
      } catch {
        return undefined
      }
    }

    /** The shells the host is running for this session. */
    const shellCount = (sessionID: string, location: SessionLocation): number => {
      try {
        const ref = location.directory
          ? { directory: location.directory, workspaceID: location.workspaceID }
          : undefined
        let running = 0
        for (const shell of (context.data.shell.list(ref) ?? []) as Array<{
          status?: string
          metadata?: { sessionID?: string }
        }>) {
          if (shell.status === "running" && shell.metadata?.sessionID === sessionID) running++
        }
        return running
      } catch {
        return 0
      }
    }

    /**
     * Whether a sub-agent is at work. The host's own status is authoritative —
     * it is what the session list draws its spinner from — and meter activity
     * is the fallback for a build that does not answer.
     */
    const agentRunning = (id: string, meter: Meter | undefined, live: boolean, now: number): boolean => {
      try {
        const status = context.data.session.status(id)
        if (status === "running" || status === "idle") return status === "running"
      } catch {
        // No status surface: the meter decides.
      }
      return live || (meter !== undefined && isActive(meter, now))
    }

    /**
     * The sub-agents at work: every descendant session the host reports
     * running, in spawn order.
     *
     * Nothing here touches the transcript. A child's record carries its spawn
     * time and the same `parentID` the session list is built from, and the
     * speed meters are the ones this plugin has been filling all along —
     * a child's deltas arrive with the child's own session id.
     */
    const fleetOf = (sessionID: string, now: number): FleetReading | undefined => {
      const ids = descendants(context.data.session.list() as SessionRow[] | undefined, sessionID)
      if (ids.length === 0) return undefined
      const running: Array<{ started: number; live: boolean }> = []
      for (const id of ids) {
        const info = sessionUsage(id)
        const meter = meters.get(id)
        const live = meter !== undefined && liveRate(meter, now) !== undefined
        if (!agentRunning(id, meter, live, now)) continue
        running.push({
          started: typeof info?.time?.created === "number" ? info.time.created : now,
          live,
        })
      }
      if (running.length === 0) return undefined
      running.sort((a, b) => a.started - b.started)
      return {
        count: running.length,
        agents: running.map((agent) => ({
          elapsed: Math.max(0, now - agent.started),
          live: agent.live,
        })),
      }
    }

    /** Provider IDs that name a runtime serving models from this machine. */
    const LOCAL_PROVIDERS =
      /^(ollama|omlx|lm-?studio|llama[-.]?cpp|llamafile|vllm|mlx|localai|kobold(cpp)?|tabby|jan)$/i

    /**
     * The Go plan's provider: its sessions draw on the plan's allowance.
     */
    const GO_PLAN_PROVIDER = "opencode-go"

    /**
     * The provider IDs that carry OpenCode's own billing: the Console
     * catalog and the Go plan. Spend through them is the account's, and the
     * workspace's policies — the budget — are the reading of it. Every
     * other provider is brought by key and bills per token directly against
     * that provider, never through the workspace.
     */
    const PLAN_PROVIDERS = new Set(["opencode", GO_PLAN_PROVIDER])

    /** Whether a model's spend runs through OpenCode's own billing. */
    const onPlan = (model: ModelRef | undefined): boolean =>
      typeof model?.providerID === "string" && PLAN_PROVIDERS.has(model.providerID)

    /**
     * The two quota sources, keyed by what they measure rather than by which
     * provider aliases them: the host's reading serves both OpenCode billing
     * providers, while CommandCode's own billing API serves its sessions.
     */
    const HOST_QUOTA = "host"
    const COMMANDCODE_QUOTA = COMMANDCODE_PROVIDER

    /**
     * The monthly window's label. Go's window closes after a fixed 30 days;
     * CommandCode's closes on the subscription's renewal date, a full billing
     * month later, so it draws `1mo` rather than claiming a 30-day span.
     */
    const monthlyWindowLabel = (source: string): string =>
      source === COMMANDCODE_QUOTA ? "1mo" : "30d"

    /** Which quota source a model's provider draws on, if any. */
    const quotaSource = (providerID: ModelRef["providerID"]): string | undefined => {
      if (providerID === COMMANDCODE_PROVIDER) return COMMANDCODE_QUOTA
      if (typeof providerID === "string" && PLAN_PROVIDERS.has(providerID)) return HOST_QUOTA
      return undefined
    }

    /** The last confident price reading per model: the catalogue blinks, the verdict does not. */
    const billed = new Map<string, boolean>()

    /** The price reading itself, from whatever the catalogue said this paint. */
    const priced = (
      model: ModelRef | undefined,
      info: CatalogEntry | undefined,
      session: SessionUsage | undefined,
    ): boolean => {
      if (typeof session?.cost === "number" && session.cost > 0) return true
      const providerID = model?.providerID
      if (typeof providerID !== "string" || LOCAL_PROVIDERS.test(providerID)) return false
      const cost = info?.cost
      const tiers = Array.isArray(cost) ? cost : cost !== undefined ? [cost] : []
      for (const tier of tiers) {
        if (typeof tier !== "object" || tier === null) continue
        if ((tier.input ?? 0) > 0 || (tier.output ?? 0) > 0) return true
        if ((tier.cache_read ?? 0) > 0 || (tier.cache_write ?? 0) > 0) return true
        if ((tier.cache?.read ?? 0) > 0 || (tier.cache?.write ?? 0) > 0) return true
      }
      return false
    }

    /**
     * Whether the model bills per token — the switch between the two right
     * chains. Money already spent on the session is proof; otherwise the
     * catalogue's price is the signal. A local runtime declares no price
     * (and is named as one), so a served-here model answers no and keeps the
     * speed and cache readings, where a paid one answers yes and reads quota.
     *
     * The catalogue is briefly empty while it reloads (`model.updated` and
     * `provider.updated` fire around a refresh), and swapping the whole right
     * chain for that one frame is the one thing worse than a stale answer: a
     * missing entry re-uses the last verdict instead of demoting the model.
     */
    const billsPerToken = (
      model: ModelRef | undefined,
      info: CatalogEntry | undefined,
      session: SessionUsage | undefined,
    ): boolean => {
      const key = model?.id !== undefined && model.providerID !== undefined ? modelCacheKey(model) : undefined
      const known = key !== undefined ? billed.get(key) : undefined
      if (info === undefined && known !== undefined) return known

      const verdict = priced(model, info, session)
      if (key !== undefined) billed.set(key, verdict)
      return verdict
    }

    // ------------------------------------------------------------ plan quota

    /**
     * One reading per quota source — the windows are the account's, not the
     * working tree's, so the cache is keyed by source rather than by path. A
     * failed or empty read keeps the last numbers: a blank frame is worse
     * than a stale one, and the window itself settles on the next turn.
     */
    const quotas = new Map<string, QuotaReading>()
    const quotaFetching = new Set<string>()

    /** The host's quota read: one call shape, wherever the build keeps it. */
    type LimitsCall = (input?: { location?: { directory?: string } }) => Promise<unknown>

    /**
     * The host's quota surface, if this build has one. The read moved under
     * `experimental` at some point, so both spellings are tried; a host
     * without either answers undefined and the quota segments stay off.
     */
    const usageLimits = (): LimitsCall | undefined => {
      try {
        const client = context.client as unknown as {
          experimental?: { usage?: { limits?: LimitsCall } }
          usage?: { limits?: LimitsCall }
        }
        const experimental = client.experimental?.usage
        if (experimental !== undefined && typeof experimental.limits === "function") {
          // Called through the owner: the client's methods may rely on `this`.
          return (input) => experimental.limits!(input)
        }
        const usage = client.usage
        if (usage !== undefined && typeof usage.limits === "function") {
          return (input) => usage.limits!(input)
        }
      } catch {
        // A host without the usage surface: the quota segments stay off.
      }
      return undefined
    }

    /** Keep the numbers on screen and stamp the reading so a retry waits a beat. */
    const settleQuota = (
      source: string,
      next: { windows: PlanWindows | null; budgets: UsageBudget[] } | undefined,
    ) => {
      const previous = quotas.get(source)
      quotas.set(source, {
        windows: next === undefined ? (previous?.windows ?? null) : next.windows,
        budgets: next === undefined ? (previous?.budgets ?? []) : next.budgets,
        monthlyLabel: monthlyWindowLabel(source),
        at: Date.now(),
      })
    }

    /** The host's plan windows and budgets, or CommandCode's own billing read. */
    const readQuota = async (
      source: string,
      location: SessionLocation,
    ): Promise<{ windows: PlanWindows | null; budgets: UsageBudget[] } | undefined> => {
      if (source === COMMANDCODE_QUOTA) {
        const windows = await fetchCommandCodeQuota(context.client)
        return windows === undefined ? undefined : { windows, budgets: [] }
      }

      const limits = usageLimits()
      if (limits === undefined) return { windows: null, budgets: [] }
      try {
        const input = location.directory ? { location: { directory: location.directory } } : undefined
        const result = await limits(input)
        const data = (result as { data?: UsageLimits | null } | undefined)?.data
        // A blank answer says nothing new: keep what the line already shows.
        if (data === null || data === undefined) return undefined
        return { windows: data.go ?? null, budgets: data.budgets ?? [] }
      } catch {
        return undefined
      }
    }

    const refreshQuota = (source: string, location: SessionLocation) => {
      if (quotaFetching.has(source)) return
      quotaFetching.add(source)
      void readQuota(source, location)
        .then(
          (next) => settleQuota(source, next),
          () => settleQuota(source, undefined),
        )
        .finally(() => {
          quotaFetching.delete(source)
          bump()
        })
    }

    const quotaReadingFor = (
      providerID: string | undefined,
      location: SessionLocation,
      now: number,
    ): QuotaReading | undefined => {
      const source = quotaSource(providerID)
      if (source === undefined) return undefined
      const reading = quotas.get(source)
      if (reading === undefined || now - reading.at >= QUOTA_REFRESH_MS) refreshQuota(source, location)
      // The host reports Go's windows and the Console budget in one reading;
      // only a Go session draws on those windows, while a Console session
      // reads the same cache for the budget alone.
      if (source === HOST_QUOTA && providerID !== GO_PLAN_PROVIDER && reading !== undefined) {
        return { ...reading, windows: null }
      }
      return reading
    }

    /** A plan or credential change: re-read, but leave the numbers up meanwhile. */
    const staleQuota = () => {
      for (const reading of quotas.values()) reading.at = 0
    }

    // ------------------------------------------------------- uncommitted changes

    const diffs = new Map<string, DiffReading>()
    const diffing = new Set<string>()

    const diffKey = (location: SessionLocation | undefined): string =>
      `${location?.workspaceID ?? ""}\u0000${location?.directory ?? ""}`

    const refreshDiff = (key: string, location: SessionLocation) => {
      if (diffing.has(key)) return
      const vcs = context.client?.vcs as
        | { status?: (input: { location?: SessionLocation }) => Promise<{ data?: StatusFile[] } | undefined> }
        | undefined
      if (typeof vcs?.status !== "function") return
      diffing.add(key)
      try {
        void vcs
          .status({ location })
          .then(
            (result) => diffs.set(key, { ...foldStatus(result?.data), at: Date.now() }),
            () => diffs.set(key, { added: 0, deleted: 0, at: Date.now() }),
          )
          .finally(() => {
            diffing.delete(key)
            bump()
          })
      } catch {
        // A host without the VCS surface: the segment stays dark.
        diffing.delete(key)
      }
    }

    /** Fold the host's per-file figures; a file it could not measure counts nothing. */
    const foldStatus = (files: StatusFile[] | undefined): { added: number; deleted: number } => {
      let added = 0
      let deleted = 0
      for (const file of files ?? []) {
        if (typeof file?.additions === "number" && Number.isFinite(file.additions)) added += file.additions
        if (typeof file?.deletions === "number" && Number.isFinite(file.deletions)) deleted += file.deletions
      }
      return { added, deleted }
    }

    const diffReadingFor = (location: SessionLocation, now: number): DiffReading | undefined => {
      const key = diffKey(location)
      const reading = diffs.get(key)
      if (reading === undefined || now - reading.at >= DIFF_REFRESH_MS) refreshDiff(key, location)
      return reading
    }

    /** `+12 -3` — a clean tree draws nothing. */
    const changesText = (reading: DiffReading | undefined): string => {
      if (reading === undefined) return ""
      const parts: string[] = []
      if (reading.added > 0) parts.push(`+${compact(reading.added)}`)
      if (reading.deleted > 0) parts.push(`-${compact(reading.deleted)}`)
      return parts.join(" ")
    }

    // ------------------------------------------------------------- segments

    /** The agent name, from whichever field the session record carries. */
    const agentName = (session: SessionUsage | undefined): string | undefined => {
      const agent = session?.agent
      if (typeof agent === "string" && agent.length > 0) return agent
      if (agent !== null && typeof agent === "object" && typeof agent.name === "string" && agent.name.length > 0) {
        return agent.name
      }
      if (typeof session?.agentID === "string" && session.agentID.length > 0) return session.agentID
      return undefined
    }

    const basename = (directory: string): string => {
      const trimmed = directory.replace(/[/\\]+$/, "")
      const at = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"))
      return at >= 0 ? trimmed.slice(at + 1) : trimmed
    }

    /**
     * The left chain: agent, model, folder, git. The
     * folder takes the surface shade only when the chain would otherwise
     * repeat it, and yields when git follows, so no two neighbours collide.
     */
    const leftChain = (r: Readings, level: Level): Segment[] => {
      const segments: Segment[] = []

      const agent = agentName(r.session)
      if (agent !== undefined) {
        const plan = agent.toLowerCase().includes("plan")
        segments.push(
          seg(plan ? TN.cyan : TN.purple, [
            p(plan ? ICON_PLAN : ICON_AUTO, TN.bg),
            p(` ${truncate(agent.toUpperCase(), level.compactLeft ? 8 : 12)}`, TN.bg),
          ]),
        )
      }

      if (level.model !== false && r.modelName !== undefined) {
        const parts: Part[] = [
          p(ICON_MODEL, TN.purple),
          p(` ${truncate(r.modelName, level.compactLeft ? 12 : 22)}`, TN.fg),
        ]
        if (r.zdr) parts.push(p(" ZDR", TN.green))
        if (r.rate !== undefined) {
          const reading = r.rate
          const discount = reading.kind === "discount"
          const label = discount
            ? `▼${Math.max(1, Math.round((1 - reading.factor) * 100))}%`
            : `▲${reading.factor}×`
          parts.push(p(` ${label}`, discount ? TN.green : TN.orange))
          // The countdown is the first thing the segment gives up; the
          // multiplier itself stays while the model has room to draw.
          if (level.compactLeft !== true) parts.push(p(` →${clock(reading.endsAt)}`, TN.comment))
        }
        segments.push(seg(TN.surface, parts))
      }

      const directory = r.location.directory
      if (typeof directory === "string" && directory.length > 0) {
        const folder = truncate(basename(directory), level.compactLeft ? 16 : 32)
        const last = segments[segments.length - 1]
        const bg =
          r.branch !== undefined
            ? TN.bg
            : last !== undefined && last.bg === TN.surface
              ? TN.bg
              : TN.surface
        segments.push(seg(bg, [p(ICON_FOLDER, TN.cyan), p(` ${folder}`, TN.cyan)]))
      }

      if (r.branch !== undefined) {
        const changes = changesText(r.diff)
        const fg = changes !== "" ? TN.yellow : TN.green
        const parts = [p(ICON_BRANCH, fg), p(` ${truncate(r.branch, level.compactLeft ? 18 : 32)}`, fg)]
        if (changes !== "") parts.push(p(` ${changes}`, fg))
        segments.push(seg(TN.surface, parts))
      }

      return segments
    }

    /**
     * The context window: pressure shades (surface below 50%
     * orange from 50, red from 80), the share used, and — space willing —
     * the token count itself.
     */
    const contextSegment = (r: Readings, level: Level): Segment => {
      const used = contextUsed(r.window.tokens)
      const limit = r.limit
      let bg: string = TN.surface
      let fg: string = TN.cyan
      let pct: number | undefined
      if (limit !== undefined && limit > 0) {
        pct = (used / limit) * 100
        if (pct >= 80) {
          bg = TN.red
          fg = TN.fg
        } else if (pct >= 50) {
          bg = TN.orange
          fg = TN.bg
        }
      }
      const parts: Part[] = [p(ICON_CTX, fg)]
      if (pct === undefined) {
        parts.push(p(` ${compact(used)}`, TN.comment))
      } else {
        parts.push(p(` ${Math.round(pct)}%`, fg))
        if (level.tokens !== false) parts.push(p(` — ${compact(used)}`, fg))
      }
      return seg(bg, parts)
    }

    /**
     * The right chain for a model served from this machine — the metrics
     * @rashidrazak/opencode-status-line presents: shells, speed, context,
     * cache, cost. The two readings that swing in and out — shells (a
     * shell starting or stopping) and speed (its gauge and figures appearing
     * and resting) — take the front seats, so in a right-anchored chain there
     * is nothing left of them to shift: the empty gap absorbs their flux and
     * the stable segments hold still. The dark segments alternate so no two
     * neighbours repeat a shade.
     */
    const localChain = (r: Readings, level: Level): Segment[] => {
      const segments: Segment[] = []

      // Shells first — it swings in and out as shells start and stop, so it
      // takes the front seat and the gap absorbs the change.
      if (level.shells !== false && r.shells > 0) {
        segments.push(seg(TN.surface, [p(shellsLabel(r.shells), TN.orange)]))
      }

      // Speed next — the most volatile reading, pinned to the darkest shade
      // so it never collides with the context segment's threshold colour.
      {
        const parts: Part[] = []
        if (r.live !== undefined) {
          if (level.gauge !== false && r.meter !== undefined) {
            const peak = Math.max(gaugePeak(r.meter), r.live)
            parts.push(...bar((r.live / peak) * 100, 5, speedColor(r.live), TN.comment), p(" ", TN.fg))
          }
          parts.push(p(`↯ ${formatRate(r.live)}`, speedColor(r.live)))
        }
        if (r.cum !== undefined) {
          if (r.live !== undefined) parts.push(p(" · ", TN.comment))
          parts.push(p(`μ ${formatRate(r.cum)}`, speedColor(r.cum)))
        }
        if (parts.length > 0) {
          parts.push(p(" tok/s", TN.comment))
          segments.push(seg(TN.bg, parts))
        } else if (r.meter?.final !== undefined) {
          // At rest: the last settled figure, dimmed.
          segments.push(
            seg(TN.bg, [
              p(`↯ ${formatRate(r.meter.final.tps)}`, TN.comment),
              p(" tok/s", TN.comment),
            ]),
          )
        }
        // Nothing measured yet: the segment stays off until the first stream.
      }

      segments.push(contextSegment(r, level))

      // Alternate beneath the context segment so no two neighbours repeat a
      // shade.
      let next = oppositeDark(segments[segments.length - 1]!.bg)

      if (level.cache !== false) {
        const share = cacheShare(r.window.tokens)
        const read = r.window.tokens?.cache?.read ?? 0
        const parts = [p("⧉", TN.purple), p(` ${((share ?? 0) * 100).toFixed(1)}%`, TN.fg)]
        if (level.tokens !== false) parts.push(p(` — ${compact(read)}`, TN.comment))
        segments.push(seg(next, parts))
        next = oppositeDark(next)
      }

      if (level.cost !== false) {
        const cost = r.session?.cost
        if (typeof cost === "number" && cost > 0) {
          segments.push(seg(next, [p(money(cost), TN.green)]))
          next = oppositeDark(next)
        }
      }

      return segments
    }

    /**
     * The plan's quota windows, 5h then 7d then the month, from whichever
     * source the session's provider reports. All three are read and all three
     * earn a segment — none of them hides.
     */
    const quotaMeters = (
      windows: PlanWindows | null | undefined,
      monthly: string,
    ): QuotaMeter[] => {
      const meters: QuotaMeter[] = []
      const add = (
        window: PlanWindow,
        label: string,
        icon: string,
        accent: string,
        meter: PlanMeter | undefined,
      ) => {
        if (meter === undefined || typeof meter.percent !== "number") return
        const resetsAt = typeof meter.resetsAt === "number" ? meter.resetsAt : undefined
        meters.push({
          window,
          label,
          icon,
          accent,
          remaining: remainingShare(meter.percent, meter.limited === true),
          resetsAt,
        })
      }
      add("rolling", "5h", ICON_CLOCK, TN.purple, windows?.rolling)
      add("weekly", "7d", ICON_CAL, TN.cyan, windows?.weekly)
      add("monthly", monthly, ICON_CAL, TN.yellow, windows?.monthly)
      return meters
    }

    /**
     * A pay-as-you-go budget, for workspaces that fund tokens that way
     * instead of by plan window: `$spent/$limit` and the share left. The
     * caller offers it only when no plan window is on the line, so one meter
     * never speaks for two.
     */
    const budgetMeter = (budgets: UsageBudget[] | undefined): QuotaMeter | undefined => {
      const list = budgets ?? []
      const budget = list.find((entry) => entry.picked === true) ?? list[0]
      if (budget === undefined) return undefined
      const limit = typeof budget.limit === "number" ? budget.limit : 0
      if (!(limit > 0)) return undefined
      const spent = typeof budget.spent === "number" ? Math.max(0, budget.spent) : 0
      return {
        window: "budget",
        label: `${spent.toFixed(2)}/${limit.toFixed(2)}`,
        icon: "$",
        accent: TN.green,
        remaining: remainingShare((spent / limit) * 100),
        resetsAt: undefined,
      }
    }

    /**
     * One quota window: the icon, the reset
     * countdown over the window's name, and that share as a percentage. The
     * share remaining picks the shade — red at 15% and under, orange at 40 —
     * and a limited window draws as empty. Every window carries its countdown
     * (12 Dec 2026, Zol: the reset time belongs to all of them); the
     * remaining bar is gone, which is what pays for the third
     * window's cells. The compaction flags are vetoes on the figures, not on
     * the seat.
     */
    const quotaSegment = (
      meter: QuotaMeter,
      now: number,
      level: Level,
      bg: string,
    ): Segment => {
      const remaining = meter.remaining
      const reset =
        level.quotaReset !== false && meter.resetsAt !== undefined && meter.resetsAt > now
          ? countdown(meter.resetsAt - now)
          : undefined

      let shade: string = bg
      let fg: string = TN.fg
      let accent = meter.accent
      if (remaining <= 15) {
        shade = TN.red
        fg = TN.fg
        accent = TN.fg
      } else if (remaining <= 40) {
        shade = TN.orange
        fg = TN.bg
        accent = TN.bg
      }
      const dim = shade === bg ? TN.comment : fg

      const parts: Part[] = [p(meter.icon, accent)]
      if (reset !== undefined) {
        parts.push(p(` ${reset}`, fg), p(`/${meter.label}`, dim))
      } else {
        parts.push(p(` ${meter.label}`, fg))
      }
      parts.push(p(` ${Math.round(remaining)}%`, accent))
      return seg(shade, parts)
    }

    /**
     * The right chain for a model that bills per token: the context window,
     * what the session has spent, and the plan's remaining quota with its
     * reset countdowns — the paid right side. Each quota reading belongs to
     * the spend it measures: the plan's own windows for a session on that
     * plan (OpenCode Go's or CommandCode's), the budget for a session on
     * OpenCode's billing with no window on the line, and a metered session
     * on a provider brought by key carries its cost alone. Cost keeps the
     * tail, where the figures in flux cannot shift it, and the gap absorbs
     * the rest.
     */
    const paidChain = (r: Readings, level: Level): Segment[] => {
      const segments: Segment[] = [contextSegment(r, level)]
      let next = oppositeDark(segments[0]!.bg)

      const add = (parts: Part[]) => {
        segments.push(seg(next, parts))
        next = oppositeDark(next)
      }

      // What the session has billed: prompt in, generation and reasoning out.
      // Cache traffic is priced apart, and the context segment already
      // carries the window itself.
      {
        const tokens = r.tokens
        const input = tokens?.input ?? 0
        const output = (tokens?.output ?? 0) + (tokens?.reasoning ?? 0)
        if (input > 0 || output > 0) {
          if (level.tokens === false) {
            add([p("Σ ", TN.comment), p(compact(tokenTotal(tokens)), TN.fg)])
          } else {
            add([
              p("⇡ ", TN.comment),
              p(compact(input), TN.cyan),
              p(" ⇣ ", TN.comment),
              p(compact(output), TN.orange),
            ])
          }
        }
      }

      // Each reading belongs to the spend it measures: the windows meter the
      // plan's allowance, so only a session on that plan draws on them; the
      // workspace budget is the reading of Console spend, and stands in when
      // no window is on the line. A metered session on a provider brought by
      // key is billed by that provider directly and never goes through the
      // workspace: neither reading is its, and drawing them beside the cost
      // would report another plan's allowance as this session's.
      const meters = quotaMeters(r.quota?.windows, r.quota?.monthlyLabel ?? "30d")
      const budget = r.onPlan && meters.length === 0 ? budgetMeter(r.quota?.budgets) : undefined
      if (budget !== undefined) meters.push(budget)

      // Every window earns a seat, and every seat draws the same: the reset
      // countdown over the window's name and the share remaining. A narrow
      // pane gives up the month before it starts eating the left chain.
      for (const meter of meters) {
        if (meter.window === "budget" && level.budget === false) continue
        if (meter.window === "monthly" && level.quotaMonthly === false) continue
        const segment = quotaSegment(meter, r.now, level, next)
        segments.push(segment)
        next = oppositeDark(segment.bg)
      }

      if (level.cost !== false) {
        const cost = r.session?.cost
        if (typeof cost === "number" && cost > 0) {
          add([p(money(cost), TN.green)])
        }
      }

      return segments
    }

    /**
     * The sub-agents at work: the users glyph, a mid-height dot and the
     * fleet's count, then one chip per agent — its
     * elapsed time, drawn on the theme's agent purple while it streams and as
     * dim figures on the segment's own shade while it is parked in a tool
     * call. The badge is the theme's own "agent" treatment (the left chain's
     * agent segment is the same purple with dark text), so a lit chip reads as
     * a live agent rather than as a pressure warning, and the difference
     * survives a glance at a narrow pane where the two dark shades do not.
     *
     * Past AGENT_SHOWN the count still says how many are running, and the
     * three longest-running — the ones the turn is waiting on — keep their
     * chips.
     */
    const agentParts = (r: Readings, level: Level): Part[] | undefined => {
      const fleet = r.fleet
      if (level.agents === false || fleet === undefined) return undefined
      const parts: Part[] = [p(ICON_FLEET, TN.purple), p("·", TN.comment), p(String(fleet.count), TN.fg)]
      if (level.agentTimes === false) return parts
      const shown = fleet.agents.slice(0, AGENT_SHOWN)
      for (const agent of shown) {
        parts.push(p(" ", TN.comment))
        const time = elapsed(agent.elapsed)
        parts.push(agent.live ? p(time, TN.bg, TN.purple) : p(time, TN.comment))
      }
      const hidden = fleet.count - shown.length
      if (hidden > 0) parts.push(p(`+${hidden}`, TN.comment))
      return parts
    }

    /**
     * The right chain, by what the model costs: a paid model answers with
     * spend and quota, a local one with the speed and cache readings that
     * matter when nothing is metered.
     *
     * The fleet takes the front seat either way. It swings in and out as
     * sub-agents spawn and finish, and in a right-anchored chain only the
     * front has the gap to absorb that flux — behind the context window it
     * would shove the tokens, the quota countdowns and the cost sideways on
     * every spawn. Its shade is picked from the segment that follows it, so
     * the dark alternation holds whichever readings are present.
     */
    const rightChain = (r: Readings, level: Level): Segment[] => {
      const segments = r.paid ? paidChain(r, level) : localChain(r, level)
      const parts = agentParts(r, level)
      if (parts === undefined || segments.length === 0) return segments
      return [seg(oppositeDark(segments[0]!.bg), parts), ...segments]
    }

    // ------------------------------------------------------------ the line

    const joinChains = (left: Segment[], right: Segment[], gap: number): Part[] => {
      const parts = renderLeftChain(left)
      parts.push({ text: " ".repeat(Math.max(2, gap)), fg: TN.fg })
      parts.push(...renderRightChain(right))
      return parts
    }

    /** The compaction level in use: the next paint starts from it, not from scratch. */
    let levelIndex = 0

    const buildLine = (sessionID: string, width: number, now: number): Part[] => {
      const session = sessionUsage(sessionID)
      const location = sessionLocation(sessionID)
      const window = windowInfo(sessionID)
      const modelRef = window.model ?? session?.model
      const info = modelInfo(modelRef)
      const meter = meters.get(sessionID)
      const live = meter !== undefined ? liveRate(meter, now) : undefined
      if (meter !== undefined && live !== undefined) notePeak(meter, live)
      const readings: Readings = {
        session,
        location,
        window,
        limit: typeof info?.limit?.context === "number" && info.limit.context > 0 ? info.limit.context : undefined,
        modelName: info?.name ?? modelRef?.id,
        branch: branchOf(location),
        diff: diffReadingFor(location, now),
        shells: shellCount(sessionID, location),
        meter,
        live,
        cum: meter !== undefined ? cumulativeRate(meter) : undefined,
        now,
        fleet: fleetOf(sessionID, now),
        paid: billsPerToken(modelRef, info, session),
        onPlan: onPlan(modelRef),
        rate: rateReading(modelRef?.providerID, modelRef?.id, now),
        zdr: zeroRetention(info),
        tokens: session?.tokens,
        quota: quotaReadingFor(modelRef?.providerID, location, now),
      }

      // Every level is built at most once per paint, and only the levels the
      // choice actually needs: measuring all of them would rebuild the whole
      // line nine times for figures that are already in hand.
      const lines: Array<{ left: Segment[]; right: Segment[] } | undefined> = []
      const widths: number[] = []
      const used = (index: number): number => {
        if (widths[index] === undefined) {
          const level = LEVELS[index]!
          const left = leftChain(readings, level)
          const right = rightChain(readings, level)
          lines[index] = { left, right }
          widths[index] = chainWidth(left) + chainWidth(right) + 2
        }
        return widths[index]!
      }

      // The level already on screen keeps its place unless the pane forces a
      // move, so a figure growing by a cell cannot make the layout flicker.
      levelIndex = pickLevel(LEVELS.length, used, width, levelIndex)
      const chosen = lines[levelIndex]!
      const fitted = widths[levelIndex]!
      // Too wide for even the leanest level: keep the 2-cell gap and let the
      // pane clip.
      return joinChains(chosen.left, chosen.right, fitted <= width ? width - fitted + 2 : 2)
    }

    /** The line a non-session route paints: shared, so the memo can hand back
     * an unchanged reference and skip every downstream re-render. */
    const EMPTY: Part[] = []

    const Line = () => {
      /** The width the host actually dealt this box, reported by layout. */
      const [fitted, setFitted] = createSignal<number | undefined>(undefined)
      /** The last good paint: a failed build holds it rather than blanking. */
      let last: { sessionID: string; parts: Part[] } | undefined

      const view = createMemo<Part[]>(() => {
        version()
        const route = context.ui.router.current()
        if (route.type !== "session") {
          last = undefined
          return EMPTY
        }
        const sessionID = route.sessionID
        const measured = fitted()
        const viewport = (context as { renderer?: { width?: number } }).renderer?.width
        // No padding on any side: the line spans the full width of the box,
        // flush left and flush right.
        const width =
          measured !== undefined && measured > 0
            ? measured
            : viewport !== undefined && viewport > 0
              ? viewport
              : 100
        try {
          const parts = buildLine(sessionID, width, Date.now())
          // Figures that did not move produce the same cells: hand back the
          // previous array, and Solid's reference-equality memo comparison
          // suppresses the span rebuild and the terminal diff entirely.
          if (last !== undefined && last.sessionID === sessionID && partsEqual(last.parts, parts)) {
            return last.parts
          }
          last = { sessionID, parts }
          return parts
        } catch (error) {
          console.warn("opencode-powerline: build failed", error)
          return last !== undefined && last.sessionID === sessionID ? last.parts : EMPTY
        }
      })

      // A span takes its colours through `style`. The box carries no padding
      // on any side, so the line is full-bleed: flush left, flush right, and
      // nothing trailing below.
      const spans = (parts: Part[]): JSX.Element =>
        parts.map((part) => (
          <span style={part.bg !== undefined ? { fg: part.fg, bg: part.bg } : { fg: part.fg }}>{part.text}</span>
        ))

      return (
        <Show when={view().length > 0}>
          <box
            flexDirection="column"
            minWidth={0}
            minHeight={1}
            onSizeChange={function (this: { width: number }) {
              const width = this.width
              // Deferred: the handler runs inside layout, and writing the
              // signal directly would re-enter the render that caused it.
              queueMicrotask(() => setFitted(width))
            }}
          >
            <text wrapMode="none">{spans(view())}</text>
          </box>
        </Show>
      )
    }

    context.ui.slot({
      append: "app",
      render: () => <Line />,
    })

    return () => {
      for (const stop of stops) stop()
      if (timer !== undefined) clearInterval(timer)
      clearInterval(heartbeat)
    }
  },
})