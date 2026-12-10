/**
 * Tokyo Night powerline theme for the OpenCode status line.
 *
 * The visual language of `~/git/geminiStatusline` — Powerlevel10k-style
 * segments with background colours, powerline arrows and Nerd Font icons —
 * ported to the part-based rendering OpenTUI uses. Pure functions and
 * constants, no host imports.
 */

/** Tokyo Night palette — the same values geminiStatusline draws with. */
export const TN = {
  bg: "#1A1B26",
  surface: "#24283B",
  fg: "#C0CAF5",
  comment: "#565F89",
  cyan: "#7DCFFF",
  green: "#9ECE6A",
  orange: "#FF9E64",
  pink: "#F7768E",
  purple: "#BB9AF7",
  red: "#DB4B4B",
  yellow: "#E0AF68",
} as const

/** Powerline and Nerd Font glyphs — the code points geminiStatusline uses. */
export const PL_RIGHT = "\ue0b0"
export const PL_LEFT = "\ue0b2"
export const ICON_BRANCH = "\ue0a0"
export const ICON_FOLDER = "\uf07b"
export const ICON_AUTO = "\uf0e7"
export const ICON_PLAN = "\uf0cb"
export const ICON_MODEL = "✦"
export const ICON_CTX = "\uf2db"
export const ICON_CLOCK = "\uf017"
export const ICON_CAL = "\uf073"

/**
 * One cell of the line: text drawn in `fg`, optionally on a segment `bg`.
 * An arrow carries the background of the segment it enters and the glyph
 * colour of the segment it leaves.
 */
export interface Part {
  text: string
  fg: string
  bg?: string
}

/** A powerline segment: content parts, all sharing one background. */
export interface Segment {
  bg: string
  parts: Part[]
}

export function seg(bg: string, parts: Part[]): Segment {
  return { bg, parts }
}

export function p(text: string, fg: string): Part {
  return { text, fg }
}

/** Cells a segment occupies: its parts plus the one-space padding each side. */
export function segmentWidth(segment: Segment): number {
  return segment.parts.reduce((sum, part) => sum + part.text.length, 0) + 2
}

/**
 * Cells the whole chain occupies: every segment's width plus one arrow per
 * join. The left chain ends in a fading triangle and the right chain opens
 * with one, so both count `segments.length` arrows.
 */
export function chainWidth(segments: Segment[]): number {
  return segments.reduce((sum, s) => sum + segmentWidth(s), 0) + segments.length
}

/**
 * The left chain, geminiStatusline's `render_left_chain`: each segment padded
 * inside its own background, joins drawn as right-pointing triangles in the
 * colour of the segment they leave, on the background of the one they enter.
 * The chain ends in a triangle that fades into the terminal's background.
 */
export function renderLeftChain(segments: Segment[]): Part[] {
  const out: Part[] = []
  const last = segments.length - 1
  for (let i = 0; i <= last; i++) {
    const s = segments[i]!
    const padFg = s.parts[0]?.fg ?? TN.fg
    out.push({ text: " ", fg: padFg, bg: s.bg })
    for (const part of s.parts) out.push({ ...part, bg: s.bg })
    out.push({ text: " ", fg: padFg, bg: s.bg })
    if (i < last) {
      out.push({ text: PL_RIGHT, fg: s.bg, bg: segments[i + 1]!.bg })
    } else {
      out.push({ text: PL_RIGHT, fg: s.bg })
    }
  }
  return out
}

/**
 * The right chain, geminiStatusline's `render_right_chain`: mirrored. It
 * opens with a triangle in the first segment's colour over the terminal
 * background and joins segments with left-pointing triangles, each glyph
 * carrying the colour of the segment it enters.
 */
export function renderRightChain(segments: Segment[]): Part[] {
  const out: Part[] = []
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!
    if (i === 0) out.push({ text: PL_LEFT, fg: s.bg })
    else out.push({ text: PL_LEFT, fg: s.bg, bg: segments[i - 1]!.bg })
    const padFg = s.parts[0]?.fg ?? TN.fg
    out.push({ text: " ", fg: padFg, bg: s.bg })
    for (const part of s.parts) out.push({ ...part, bg: s.bg })
    out.push({ text: " ", fg: padFg, bg: s.bg })
  }
  return out
}

/** A compact █░ progress bar — geminiStatusline's `render_bar`. */
export function bar(pct: number, width: number, fill: string, empty: string): Part[] {
  const clamped = Math.max(0, Math.min(100, pct))
  const filled = Math.round((clamped / 100) * width)
  const parts: Part[] = []
  if (filled > 0) parts.push({ text: "█".repeat(filled), fg: fill })
  const rest = width - filled
  if (rest > 0) parts.push({ text: "░".repeat(rest), fg: empty })
  return parts
}

/** The dark shade opposite `bg`, so neighbouring segments never repeat it. */
export function oppositeDark(bg: string): string {
  return bg === TN.surface ? TN.bg : TN.surface
}

/**
 * Cell-for-cell equality of two rendered lines. A paint whose figures did not
 * move hands back the previous array instead of a fresh one, and Solid's
 * reference-equality memo comparison then suppresses every downstream
 * re-render: a redundant bump costs the build, nothing else.
 */
export function partsEqual(a: Part[], b: Part[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x.text !== y.text || x.fg !== y.fg || x.bg !== y.bg) return false
  }
  return true
}