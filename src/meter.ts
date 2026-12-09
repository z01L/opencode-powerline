/**
 * The lean speed meter: streaming tokens per second, estimated live from
 * streamed characters and calibrated against the exact token counts the host
 * reports when each step settles.
 *
 * A trimmed port of the estimation at the heart of
 * `@rashidrazak/opencode-status-line`, keeping what the figures need and
 * dropping what the line does not show — no history, no statistics, no hold
 * modes, no resume seeding, no inbox-delivery turn splitting:
 *
 *   sliding  ↯  what the last few seconds look like, right now
 *   settled  the exact figure the last finished step (or turn) measured
 *
 * The cumulative (μ) figure folds the turn's exact steps plus the step in
 * flight over decode time. The decode clock counts the gaps between observed
 * deltas up to a cap, so tool runs and provider stalls do not crater the
 * figure; the settled figure prefers the host's stream boundary, so the time
 * a tool spent executing is never charged to the model.
 */
import { TN } from "./theme.ts"

const WINDOW_MS = 3_000
const MAX_GAP_MS = 3_000
const MIN_SPAN_MS = 800
const MIN_TPS = 0.5
const BUCKET_MS = 100
const CHARS_PER_TOKEN = 4
const RATIO_MIN = 2.5
const RATIO_MAX = 7
const RATIO_MIN_CHARS = 40
const RATIO_WEIGHT = 0.3
const MIN_STEP_MS = 50
const MAX_STEP_MS = 3_600_000
const FAST_TPS = 50
const SLOW_TPS = 20
/** The gauge's upper bound never sits below this, so it does not rescale per tick. */
const GAUGE_FLOOR = 40

/** Which stream a delta arrived on: text and tool input both feed the output ratio. */
export type DeltaSource = "text" | "reasoning" | "tool"

interface Sample {
  /** Bucket start, aligned to BUCKET_MS. */
  at: number
  outputChars: number
  reasoningChars: number
}

interface Step {
  assistantMessageID: string
  outputChars: number
  reasoningChars: number
  /** Step start on the event clock. */
  at: number
  arrivedAt: number
  /** First token-bearing chunk, on the event clock — the decode span starts here. */
  tokenAt?: number
  tokenArrivedAt?: number
  /** Whether this process watched the step from its first token. */
  fromFirstToken?: boolean
  /** The host's stream boundary (`session.step.streamed`), on the event clock. */
  streamedAt?: number
  /** Sum of the observed inter-delta gaps, each capped at MAX_GAP_MS. */
  decodeMs?: number
  lastDeltaAt?: number
  toolOpenAt?: number
}

/** Exact decode totals of the turn in flight: finished steps only. */
interface Turn {
  tokens: number
  ms: number
}

export interface Final {
  tps: number
  at: number
  /**
   * What the figure spans: a single step's own measurement, or a fold of more
   * than one step of the turn. `endTurn` always stamps `"turn"`.
   */
  kind: "turn" | "step"
}

export interface Meter {
  samples: Sample[]
  lastDeltaAt: number
  step?: Step
  turn: Turn
  outputCharsPerToken: number
  reasoningCharsPerToken: number
  evidence: { output: { chars: number; tokens: number }; reasoning: { chars: number; tokens: number } }
  final?: Final
  /** The session's high-water mark: the gauge's upper bound. Only ever rises. */
  peak?: number
}

export function createMeter(): Meter {
  return {
    samples: [],
    lastDeltaAt: 0,
    turn: { tokens: 0, ms: 0 },
    outputCharsPerToken: CHARS_PER_TOKEN,
    reasoningCharsPerToken: CHARS_PER_TOKEN,
    evidence: { output: { chars: 0, tokens: 0 }, reasoning: { chars: 0, tokens: 0 } },
  }
}

/**
 * Record a streamed delta. Buckets the characters for the sliding window,
 * advances the step's decode clock (gaps capped, so a stall cannot crater
 * the figure), stamps the first token, and attributes the characters to the
 * step they belong to — a straggler from an earlier step is ignored.
 */
export function observe(
  meter: Meter,
  now: number,
  chars: number,
  eventNow?: number,
  assistantMessageID?: string,
  source: DeltaSource = "text",
): void {
  if (chars <= 0) return
  if (assistantMessageID !== undefined && meter.step?.assistantMessageID !== assistantMessageID) return
  const reasoning = source === "reasoning"
  const at = Math.floor(now / BUCKET_MS) * BUCKET_MS
  const last = meter.samples[meter.samples.length - 1]
  if (last && last.at === at) {
    if (reasoning) last.reasoningChars += chars
    else last.outputChars += chars
  } else {
    meter.samples.push({ at, outputChars: reasoning ? 0 : chars, reasoningChars: reasoning ? chars : 0 })
  }
  if (meter.step) {
    const gap = meter.step.lastDeltaAt === undefined ? 0 : Math.max(0, now - meter.step.lastDeltaAt)
    meter.step.decodeMs = (meter.step.decodeMs ?? 0) + Math.min(gap, MAX_GAP_MS)
    meter.step.lastDeltaAt = now
    if (reasoning) meter.step.reasoningChars += chars
    else meter.step.outputChars += chars
    if (meter.step.tokenAt === undefined) meter.step.fromFirstToken = true
    meter.step.tokenAt ??= eventNow ?? now
    meter.step.tokenArrivedAt ??= now
  }
  meter.lastDeltaAt = now
  prune(meter, now)
}

function estimatedTokens(meter: Meter, outputChars: number, reasoningChars: number): number {
  return outputChars / meter.outputCharsPerToken + reasoningChars / meter.reasoningCharsPerToken
}

function prune(meter: Meter, now: number): void {
  const cutoff = now - WINDOW_MS
  while (meter.samples.length > 0 && meter.samples[0]!.at <= cutoff) meter.samples.shift()
}

/**
 * The sliding estimate: streamed characters over the span the retained deltas
 * actually cover, each class converted at its own calibrated ratio, read as
 * the lower of two views — inter-arrival (the stream's true cadence) and
 * density (so a stopped stream decays instead of freezing). Undefined once
 * the stream has been quiet for a window or the figure is below MIN_TPS.
 */
export function liveRate(meter: Meter, now: number): number | undefined {
  prune(meter, now)
  if (now - meter.lastDeltaAt > WINDOW_MS) return undefined
  if (meter.samples.length < 2) return undefined
  const oldest = meter.samples[0]!
  const newest = meter.samples[meter.samples.length - 1]!
  let total = 0
  for (const sample of meter.samples) total += estimatedTokens(meter, sample.outputChars, sample.reasoningChars)
  const afterOldest = total - estimatedTokens(meter, oldest.outputChars, oldest.reasoningChars)
  const interSpan = Math.min(Math.max(newest.at - oldest.at, MIN_SPAN_MS), WINDOW_MS)
  const densitySpan = Math.min(Math.max(now - oldest.at, MIN_SPAN_MS), WINDOW_MS)
  const tps = Math.min(afterOldest / (interSpan / 1000), total / (densitySpan / 1000))
  return tps >= MIN_TPS ? tps : undefined
}

/**
 * The cumulative average: every exact token of this turn's finished steps
 * plus the step in flight — its characters at their own calibrated ratios —
 * over the decode time they took. The step's decode clock, not wall time, is
 * the denominator, so the figure holds still while output is paused.
 */
export function cumulativeRate(meter: Meter): number | undefined {
  const step = meter.step
  if (!step) return undefined
  const tokens = meter.turn.tokens + estimatedTokens(meter, step.outputChars, step.reasoningChars)
  const ms = meter.turn.ms + (step.decodeMs ?? 0)
  if (ms < MIN_SPAN_MS || tokens <= 0) return undefined
  const tps = tokens / (ms / 1000)
  return tps >= MIN_TPS ? tps : undefined
}

/** A step began streaming; remember its start so its end can be exact. */
export function beginStep(meter: Meter, assistantMessageID: string, at: number, arrivedAt: number): void {
  if (meter.step?.assistantMessageID === assistantMessageID) return
  meter.step = { assistantMessageID, outputChars: 0, reasoningChars: 0, at, arrivedAt }
}

/** The host's stream boundary arrived: the response body ended, tools not yet settled. */
export function recordStreamed(meter: Meter, assistantMessageID: string, at: number): void {
  const step = meter.step
  if (!step || step.assistantMessageID !== assistantMessageID) return
  step.streamedAt = at
}

/**
 * A tool call's argument stream began. Some providers stream no per-chunk
 * deltas for tool input — only the boundaries — so the clock resumes here;
 * the interval since the previous tick is deliberately dropped, since a
 * previous call's execution can sit between them.
 */
export function beginToolInput(meter: Meter, assistantMessageID: string | undefined, now: number): void {
  const step = meter.step
  if (!step) return
  if (assistantMessageID !== undefined && step.assistantMessageID !== assistantMessageID) return
  step.toolOpenAt = now
  step.lastDeltaAt = now
}

/** The argument stream ended: charge the window just passed to the decode clock. */
export function endToolInput(meter: Meter, assistantMessageID: string | undefined, now: number): void {
  const step = meter.step
  if (!step) return
  if (assistantMessageID !== undefined && step.assistantMessageID !== assistantMessageID) return
  if (step.toolOpenAt === undefined) return
  step.toolOpenAt = undefined
  const gap = Math.max(0, now - (step.lastDeltaAt ?? now))
  step.decodeMs = (step.decodeMs ?? 0) + Math.min(gap, MAX_GAP_MS)
  step.lastDeltaAt = now
}

/**
 * How long a finished step spent decoding, in priority order: the observed
 * decode clock (when the step was watched from its first token), the host's
 * stream boundary minus the first token (tool runtime not charged), then the
 * settlement span. Out-of-range candidates are skipped; when none is usable
 * the most authoritative is clamped, so the step's exact tokens still fold.
 */
function stepSpan(step: Step, endedAt: number, now: number): number {
  const startAt = step.tokenAt ?? step.at
  const startArrived = step.tokenArrivedAt ?? step.arrivedAt
  const candidates: number[] = []
  if (step.fromFirstToken && step.decodeMs !== undefined) candidates.push(step.decodeMs)
  if (step.streamedAt !== undefined) candidates.push(step.streamedAt - startAt)
  candidates.push(endedAt - startAt)
  candidates.push(now - startArrived)
  const usable = candidates.find((ms) => ms >= MIN_STEP_MS && ms <= MAX_STEP_MS)
  if (usable !== undefined) return usable
  return Math.min(Math.max(candidates[0]!, MIN_STEP_MS), MAX_STEP_MS)
}

interface RatioEvidence {
  chars: number
  tokens: number
}

/**
 * Add a class's characters and exact tokens to its evidence; once the class
 * has accumulated RATIO_MIN_CHARS of text, return the ratio it just measured.
 * Small steps are held rather than ignored; an out-of-bounds ratio is
 * discarded and the next update starts fresh.
 */
function calibrate(evidence: RatioEvidence, chars: number, tokens: number): number | undefined {
  if (chars <= 0 || tokens <= 0) return undefined
  evidence.chars += chars
  evidence.tokens += tokens
  if (evidence.chars < RATIO_MIN_CHARS) return undefined
  const ratio = evidence.chars / evidence.tokens
  evidence.chars = 0
  evidence.tokens = 0
  return ratio >= RATIO_MIN && ratio <= RATIO_MAX ? ratio : undefined
}

/**
 * A step finished with its exact token split. Folds the total into the turn,
 * sets the settled figure, and lets each class's evidence teach its own
 * characters-per-token ratio. Returns the figure, when one was measured.
 */
export function endStep(
  meter: Meter,
  assistantMessageID: string,
  tokens: { output?: number; reasoning?: number },
  endedAt: number,
  now: number,
): number | undefined {
  const step = meter.step
  meter.step = undefined
  const output = tokens.output ?? 0
  const reasoning = tokens.reasoning ?? 0
  const total = output + reasoning
  if (!step || step.assistantMessageID !== assistantMessageID || total <= 0) return undefined
  const ms = stepSpan(step, endedAt, now)
  // Judged before this step folds in: the figure is the turn's own measurement
  // while it spans just this step, and a multi-step fold from the next one on.
  // (After folding, the fold always carries time, so the check would never see
  // an empty turn.)
  const kind = meter.turn.ms > 0 ? "turn" : "step"
  meter.turn.tokens += total
  meter.turn.ms += ms
  const tps = meter.turn.tokens / (meter.turn.ms / 1000)
  meter.final = { tps, at: now, kind }
  notePeak(meter, tps)
  const outputRatio = calibrate(meter.evidence.output, step.outputChars, output)
  if (outputRatio !== undefined) {
    meter.outputCharsPerToken = meter.outputCharsPerToken * (1 - RATIO_WEIGHT) + outputRatio * RATIO_WEIGHT
  }
  const reasoningRatio = calibrate(meter.evidence.reasoning, step.reasoningChars, reasoning)
  if (reasoningRatio !== undefined) {
    meter.reasoningCharsPerToken =
      meter.reasoningCharsPerToken * (1 - RATIO_WEIGHT) + reasoningRatio * RATIO_WEIGHT
  }
  return tps
}

/**
 * A step failed: close the matching open step on the spot — folding whatever
 * exact tokens it reported — so it neither lingers decaying nor is dropped.
 * A failure naming another message, or carrying nothing exact, only clears.
 */
export function failStep(
  meter: Meter,
  assistantMessageID: string,
  tokens: { output?: number; reasoning?: number },
  endedAt: number,
  now: number,
): number | undefined {
  const step = meter.step
  if (!step || step.assistantMessageID !== assistantMessageID) return undefined
  if ((tokens.output ?? 0) + (tokens.reasoning ?? 0) <= 0) {
    meter.step = undefined
    return undefined
  }
  return endStep(meter, assistantMessageID, tokens, endedAt, now)
}

/** A turn began: close any fold the last one left open, then start a fresh one. */
export function beginTurn(meter: Meter, now: number): void {
  if (meter.turn.ms > 0) endTurn(meter, now)
  meter.turn = { tokens: 0, ms: 0 }
  meter.step = undefined
}

/** A turn ended: keep its folded figure. Closing twice must not count twice. */
export function endTurn(meter: Meter, now: number): void {
  if (meter.turn.ms > 0) {
    const tps = meter.turn.tokens / (meter.turn.ms / 1000)
    meter.final = { tps, at: now, kind: "turn" }
    notePeak(meter, tps)
  }
  meter.turn = { tokens: 0, ms: 0 }
  meter.step = undefined
}

/** Raise the session's high-water mark — the gauge's scale only ever rises. */
export function notePeak(meter: Meter, tps: number): void {
  if (tps > (meter.peak ?? 0)) meter.peak = tps
}

/** Whether the ticker should keep repainting for this meter. */
export function isActive(meter: Meter, now: number): boolean {
  return meter.step !== undefined || now - meter.lastDeltaAt <= WINDOW_MS + 500
}

/** The gauge's scale: the session's high-water mark, never below the floor. */
export function gaugePeak(meter: Meter): number {
  return Math.max(meter.peak ?? 0, GAUGE_FLOOR)
}

/** `158`, ` 88`, `1.2k` — padded to three cells so figures do not jitter. */
export function formatRate(tps: number): string {
  const tenths = Math.round(tps * 10) / 10
  if (tenths < 10) return tenths.toFixed(1)
  const whole = Math.round(tenths)
  if (whole < 1_000) return String(whole).padStart(3, " ")
  return `${Math.round(whole / 1_000)}k`.padStart(3, " ")
}

/** How the figure should read at a glance: fast, middling, or slow. */
export function speedColor(tps: number): string {
  return tps >= FAST_TPS ? TN.green : tps >= SLOW_TPS ? TN.yellow : TN.red
}