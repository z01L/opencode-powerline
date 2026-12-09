/** @jsxImportSource @opentui/solid */
/**
 * opencode-statusline-powerline — a Tokyo Night powerline status line for
 * OpenCode's TUI.
 *
 *   Left  (geminiStatusline's chain):        [agent] [model] [folder] [git branch + changes]
 *   Right (the metrics @rashidrazak/opencode-status-line presents):
 *           [context] [cache] [speed] [cost] [time] [shells]
 *
 * A lean rewrite of the upstream plugin: the estimation maths and the host
 * reads that matter, without the configuration system, palette indirection,
 * multi-surface placement, guard layers, statistics and resume seeding. The
 * shared readings (session record, context window, branch, diff, shells,
 * speed) are computed once per paint and every compaction level re-renders
 * from them; the 250ms ticker runs only while something is streaming, and a
 * 1s heartbeat keeps the elapsed clock honest while idle.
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
  seg,
  p,
  bar,
  oppositeDark,
  partsEqual,
  renderLeftChain,
  renderRightChain,
  chainWidth,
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
import {
  compact,
  money,
  duration,
  contextUsed,
  cacheShare,
  shellsLabel,
  truncate,
  latestWindow,
  type ModelRef,
  type TokenRecord,
  type WindowRow,
} from "./format.ts"

/** How often the line repaints while something is streaming. */
const TICK_MS = 250

/** How often the elapsed clock repaints while idle. */
const HEARTBEAT_MS = 1_000

/** The uncommitted-change reading is cached this long, and re-asked after a turn. */
const DIFF_REFRESH_MS = 5_000

/**
 * The per-session meters live on `globalThis`, not in `setup`: OpenCode
 * hot-reloads the plugin whenever a source file is saved, and the meters —
 * readings, high-water marks and calibration — must survive the reload so
 * the line keeps painting instead of going dark mid-turn.
 */
const METERS_KEY = "__opencodeStatusLinePowerlineMeters"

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
  model?: { id?: string; providerID?: string }
  time?: { created?: number }
  location?: SessionLocation
  agent?: string | { name?: string }
  agentID?: string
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

/** A model catalogue entry: display name and declared context window, read defensively. */
interface CatalogEntry {
  id?: string
  providerID?: string
  name?: string
  limit?: { context?: number }
}

/** One compaction level: what a narrower pane gives up, in order. */
interface Level {
  gauge?: boolean
  contextBar?: boolean
  tokens?: boolean
  compactLeft?: boolean
  cost?: boolean
  time?: boolean
  cache?: boolean
  shells?: boolean
  model?: boolean
}

/**
 * Progressive compaction, geminiStatusline's approach: when the line would
 * overflow the pane, whole features move out until it fits — the decorative
 * bars first, then token counts, then left truncation, then the quiet
 * segments, and the model last.
 */
const LEVELS: Level[] = [
  {},
  { gauge: false },
  { gauge: false, contextBar: false },
  { gauge: false, contextBar: false, tokens: false },
  { gauge: false, contextBar: false, tokens: false, compactLeft: true, cost: false, time: false },
  {
    gauge: false,
    contextBar: false,
    tokens: false,
    compactLeft: true,
    cost: false,
    time: false,
    cache: false,
    shells: false,
  },
  {
    gauge: false,
    contextBar: false,
    tokens: false,
    compactLeft: true,
    cost: false,
    time: false,
    cache: false,
    shells: false,
    model: false,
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
}

export default Plugin.define({
  id: "opencode-statusline-powerline",
  setup(context) {
    const meters = sharedMeters()
    const [version, setVersion] = createSignal(0, { equals: false })
    const bump = () => setVersion((value) => value + 1)

    /** Keeps the elapsed clock and settled figures repainting while idle. */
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
        console.warn("opencode-statusline-powerline: handler failed", error)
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
      // The turn just wrote to the working tree: mark the diff reading stale
      // so the next paint re-asks rather than waiting out the interval.
      const reading = diffs.get(diffKey(sessionLocation(sessionID)))
      if (reading) reading.at = 0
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

    /** The working branch, from the host's cached VCS info. */
    const branchOf = (location: SessionLocation): string | undefined => {
      try {
        const vcs = context.data.location.vcs?.info?.(location) as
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
     * The left chain — geminiStatusline's: agent, model, folder, git. The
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
        segments.push(
          seg(TN.surface, [
            p(ICON_MODEL, TN.purple),
            p(` ${truncate(r.modelName, level.compactLeft ? 12 : 22)}`, TN.fg),
          ]),
        )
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
     * The right chain — the metrics @rashidrazak/opencode-status-line
     * presents: shells, speed, context, cache, cost, time. The two readings
     * that swing in and out — shells (a shell starting or stopping) and speed
     * (its gauge and figures appearing and resting) — take the front seats,
     * so in a right-anchored chain there is nothing left of them to shift:
     * the empty gap absorbs their flux and the stable segments hold still.
     * The context segment wears gemini's pressure shades (surface below 50%,
     * orange from 50, red from 80); the dark segments alternate so no two
     * neighbours repeat a shade.
     */
    const rightChain = (r: Readings, level: Level): Segment[] => {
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

      {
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
        if (level.contextBar !== false && pct !== undefined) {
          parts.push(...bar(pct, 5, fg, TN.comment), p(" ", fg))
        }
        if (pct === undefined) {
          parts.push(p(` ${compact(used)}`, TN.comment))
        } else {
          parts.push(p(` ${Math.round(pct)}%`, fg))
          if (level.tokens !== false) parts.push(p(` — ${compact(used)}`, fg))
        }
        segments.push(seg(bg, parts))
      }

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

      if (level.time !== false) {
        const created = r.session?.time?.created
        if (typeof created === "number" && created > 0) {
          segments.push(seg(next, [p(ICON_CLOCK, TN.cyan), p(` ${duration(r.now - created)}`, TN.fg)]))
          next = oppositeDark(next)
        }
      }

      return segments
    }

    // ------------------------------------------------------------ the line

    const joinChains = (left: Segment[], right: Segment[], gap: number): Part[] => {
      const parts = renderLeftChain(left)
      parts.push({ text: " ".repeat(Math.max(2, gap)), fg: TN.fg })
      parts.push(...renderRightChain(right))
      return parts
    }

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
      }

      for (const level of LEVELS) {
        const left = leftChain(readings, level)
        const right = rightChain(readings, level)
        const leftWidth = chainWidth(left)
        const rightWidth = chainWidth(right)
        if (leftWidth + rightWidth + 2 <= width) {
          return joinChains(left, right, width - leftWidth - rightWidth)
        }
      }
      // Still too wide: render the leanest level and let the pane clip.
      const level = LEVELS[LEVELS.length - 1]!
      return joinChains(leftChain(readings, level), rightChain(readings, level), 2)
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
          console.warn("opencode-statusline-powerline: build failed", error)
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