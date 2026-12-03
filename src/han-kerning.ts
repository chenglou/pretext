// Blink's HanKerning under the default text-spacing-trim: normal (han_kerning.cc/.h,
// han_kerning_char_type.h and shaping_line_breaker.cc at Chrome 153). Blink halts a fullwidth
// opening mark after an opening, middle, closing or narrow opening mark, and a closing mark
// before a closing, middle or narrow closing mark (HanKerning::ShouldKern and ShouldKernLast,
// han_kerning.h:164-174), reading the characters on both sides of each shaped range, except
// at a wrapped line start: text-spacing-trim: normal doesn't trim there
// (text_spacing_trim.h:31-34), and the line start is reshaped with is_line_start, which skips
// the character before it (shaping_line_breaker.cc:91-109, 307-324; harfbuzz_shaper.cc:1019-1030;
// han_kerning.cc:266). At a line end it halts a closing mark that doesn't otherwise fit, where
// a break follows it (shaping_line_breaker.cc:342-363). The scan gives none before a space, tab
// or line feed (text_break_iterator.cc:284-291), but under overflow-wrap: break-word a line that
// no break of the scan's fits is laid out again with a break after every grapheme (HandleOverflow,
// line_breaker.cc:4259-4263, 4617-4625), so there the halt applies before anything.
//
// Canvas applies the pair rules only inside what it shapes as one word: Blink's Canvas cuts a
// string before and after CJK ideographs and symbols and shapes each word alone
// (plain_text_node.cc:93-155, 377-400). So preparation adds the halts the page gives across
// segment boundaries and across those cuts. A segment's width leaves out the halt of its first
// character after the text before it, which a line start takes back, the halts of pairs it
// holds across a cut, such as `(「`, and the halt of its last character before the text after
// it; a line end can halt its last closing mark. Every character type and trim is read from
// Canvas once per font: in `cc` HanKerning halts exactly one of the two, so a character's trim
// is 2 W(c) - W(cc), and the types of dots, colons, semicolons and quotes follow their ink
// bounds under the page's Han script (han_kerning.cc:47-168, 400-535).
import { KIND_BITS, TEXT, UNBROKEN, type TextAnalysis } from './analysis.js'
import { hasProperty, PUNCTUATION } from './line-breaks.js'
import { getContext, getSegmentMetrics, zeros, type FontMeasurement } from './measurement.js'

const OTHER = 0
const OPEN = 1
const CLOSE = 2
const MIDDLE = 3
const OPEN_NARROW = 4
const CLOSE_NARROW = 5
const DOT = 6
const COLON = 7
const SEMICOLON = 8
const OPEN_QUOTE = 9
const CLOSE_QUOTE = 10

// To test one code unit.
const openPunctuationRe = /\p{Ps}/u
const closePunctuationRe = /\p{Pe}/u

// Character::MaybeHanKerningOpenOrCloseFast (character.h:138-141): every fullwidth opening
// and closing mark and every quote is in these ranges.
const maybeHanKerningRe = /[\u2018-\u301F\uFF08-\uFF60]/

function maybeHanKerns(c: number): Effects<{}, boolean> {
  return (c >= 0x2018 && c <= 0x301F) || (c >= 0xFF08 && c <= 0xFF60)
}

export function textMayHanKern(text: string): Effects<{}, boolean> {
  return maybeHanKerningRe.test(text)
}

// HanKerningCharType (character_property_data_generator.cc:143-167, han_kerning_char_type.h:17-44)
// of the code unit at `index`: the listed quotes, dots, colon, semicolon and middles, then Ps and Pe,
// fullwidth when in the CJK Symbols block or East_Asian_Width F.
function getStaticCharType(text: string, index: number): Effects<{ "@state": "any" }, number> {
  const c = text.charCodeAt(index)
  switch (c) {
    case 0x2018: case 0x201C: return OPEN_QUOTE
    case 0x2019: case 0x201D: return CLOSE_QUOTE
    case 0x3001: case 0x3002: case 0xFF0C: case 0xFF0E: return DOT
    case 0xFF1A: return COLON
    case 0xFF1B: return SEMICOLON
    case 0x00B7: case 0x2027: case 0x3000: case 0x30FB: return MIDDLE
    default: {
      if (c < 0x28 || !hasProperty(c, PUNCTUATION)) return OTHER
      const wide = (c >= 0x3000 && c <= 0x303F) || (c >= 0xFF01 && c <= 0xFF60) || (c >= 0xFFE0 && c <= 0xFFE6)
      const unit = text.charAt(index)
      if (openPunctuationRe.test(unit)) return wide ? OPEN : OPEN_NARROW
      if (closePunctuationRe.test(unit)) return wide ? CLOSE : CLOSE_NARROW
      return OTHER
    }
  }
}

export type HanKerningFontData = {
  typeForDot: number
  typeForColon: number
  typeForSemicolon: number
  quoteFullwidth: boolean
  trims: Map<number, number>
}

// CharTypeFromBounds (han_kerning.cc:48-73), horizontal, of c as HanKerning::FontData
// shapes it: under the locale's Han script (han_kerning.cc:462), where `locl` can move
// punctuation. Under zh-Hans, PingFang TC draws `。` in the left half of its em, and alone
// centered. Canvas shapes a CJK symbol next to 中 as Han, so its right edge comes from `中c`
// and its left edge from `c中`, where 中's ink covers neither. Curly quotes and U+FF1B are
// words of their own in Canvas (NextWordEndIndex) and are measured alone.
function getTypeFromBounds(ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D, c: number, hanWidth: number): Effects<{}, { advance: number; type: number }> {
  const s = String.fromCharCode(c)
  let advance: number
  let left: number
  let right: number
  if (isCanvasCjkSymbol(c)) {
    const after = ctx.measureText('\u4E2D' + s)
    advance = after.width - hanWidth
    right = after.actualBoundingBoxRight - hanWidth
    left = -ctx.measureText(s + '\u4E2D').actualBoundingBoxLeft
  } else {
    const metrics = ctx.measureText(s)
    advance = metrics.width
    left = -metrics.actualBoundingBoxLeft
    right = metrics.actualBoundingBoxRight
  }
  const halfEm = advance / 2
  const type = right <= halfEm ? CLOSE : left >= halfEm ? OPEN : right - left <= halfEm && left >= halfEm / 2 ? MIDDLE : OTHER
  return { advance, type }
}

function getTrim(data: HanKerningFontData, c: number, measurement: FontMeasurement): Effects<{ fields: "any" }, number> {
  let trim = data.trims.get(c)
  if (trim === undefined) {
    const one = String.fromCharCode(c)
    trim = 2 * getSegmentMetrics(one, measurement).width - getSegmentMetrics(one + one, measurement).width
    data.trims.set(c, trim)
  }
  return trim
}

// A group has one type only when its glyphs share the advance and the type (han_kerning.cc:88-135).
/** @requires safeInteger(from) && safeInteger(to) && 0 <= from && from < to && to <= glyphs.length */
function glyphGroup(glyphs: Dense<{ advance: number; type: number }[]>, from: number, to: number): Effects<{}, number> {
  const first = glyphs[from]!
  for (let i = from + 1; i < to; i++) {
    const g = glyphs[i]!
    if (g.advance !== first.advance || g.type !== first.type) return OTHER
  }
  return first.type
}

// HanKerning::FontData (han_kerning.cc:400-535); null where the font that draws 「 has no halt.
function getFontData(measurement: FontMeasurement): Effects<{ fields: "any" }, HanKerningFontData | null> {
  if (measurement.hanKerning !== undefined) return measurement.hanKerning
  const data: HanKerningFontData = { typeForDot: OTHER, typeForColon: OTHER, typeForSemicolon: OTHER, quoteFullwidth: false, trims: new Map() }
  if (getTrim(data, 0x300C, measurement) <= 1e-3) {
    measurement.hanKerning = null
    return null
  }
  const hanWidth = getSegmentMetrics('\u4E2D', measurement).width
  const ctx = getContext(measurement)
  const glyphs: Dense<{ advance: number; type: number }[]> = [
    getTypeFromBounds(ctx, 0x3001, hanWidth),
    getTypeFromBounds(ctx, 0x3002, hanWidth),
    getTypeFromBounds(ctx, 0xFF0C, hanWidth),
    getTypeFromBounds(ctx, 0xFF0E, hanWidth),
    getTypeFromBounds(ctx, 0xFF1A, hanWidth),
    getTypeFromBounds(ctx, 0xFF1B, hanWidth),
    getTypeFromBounds(ctx, 0x201C, hanWidth),
    getTypeFromBounds(ctx, 0x2018, hanWidth),
    getTypeFromBounds(ctx, 0x201D, hanWidth),
    getTypeFromBounds(ctx, 0x2019, hanWidth),
  ]
  data.typeForDot = glyphGroup(glyphs, 0, 4)
  data.typeForColon = glyphs[4]!.type
  data.typeForSemicolon = glyphs[5]!.type
  data.quoteFullwidth = glyphGroup(glyphs, 6, 8) === OPEN && glyphGroup(glyphs, 8, 10) === CLOSE
  measurement.hanKerning = data
  return data
}

// HanKerning::GetCharType (han_kerning.cc:142-168).
function getCharType(data: HanKerningFontData, text: string, index: number): Effects<{ "@state": "any" }, number> {
  const type = getStaticCharType(text, index)
  switch (type) {
    case DOT: return data.typeForDot
    case COLON: return data.typeForColon
    case SEMICOLON: return data.typeForSemicolon
    case OPEN_QUOTE: return data.quoteFullwidth ? OPEN : OPEN_NARROW
    case CLOSE_QUOTE: return data.quoteFullwidth ? CLOSE : CLOSE_NARROW
    default: return type
  }
}

// HanKerning::ShouldKern and ShouldKernLast (han_kerning.h:164-174): the halted character of
// the pair (earlier, later), 1 for the later, -1 for the earlier, 0 for neither.
function haltedSide(earlier: number, later: number): Effects<{}, number> {
  if (later === OPEN && (earlier === OPEN || earlier === MIDDLE || earlier === CLOSE || earlier === OPEN_NARROW)) return 1
  if (earlier === CLOSE && (later === CLOSE || later === MIDDLE || later === CLOSE_NARROW)) return -1
  return 0
}

// Character::IsCjkIdeographOrSymbol (character_property_data.h:17-110) for the characters
// HanKerning types. Canvas starts a word where exactly one of two such characters is a CJK
// symbol (NextWordEndIndex, plain_text_node.cc:93-155): curly quotes, U+00B7, U+2027, U+FF1B
// and the narrow brackets aren't.
function isCanvasCjkSymbol(c: number): Effects<{}, boolean> {
  return (c >= 0x3000 && c <= 0x30FF) || (c >= 0xFE30 && c <= 0xFE6F) || (c >= 0xFF00 && c <= 0xFFEF && c !== 0xFF1B)
}

export type HanKerningTrims = {
  // Per segment, the halts the page gives its characters that its Canvas width keeps: of its
  // first character after the text before it, of its last before the text after it, and of
  // pairs inside it that Canvas shapes as two words. Null without any.
  widthTrims: Dense<number[]> | null
  // Per segment, the halt of its first character after the character before it, which a line
  // start adds back. Null without any.
  lineStartExtras: Dense<number[]> | null
  // Per segment, the halt of its last character where the line ends after it. Null without any.
  lineEndTrims: Dense<number[]> | null
  // Per segment, that halt where the scan gives no break after it, which only a line that
  // Blink retries between graphemes takes. Null without any.
  overflowLineEndTrims: Dense<number[]> | null
}

// The trims of an analysis' text segments, read from the characters before and after each. For a
// rich-inline item, those of its segments, [from, to) of its paragraph's analysis, in lists that
// start at `from`: Blink reads the character before a shaped run and the one after it from the
// paragraph's text, whatever items they are in, and types both by the font of the run it shapes
// (HanKerning::AppendFontFeatures, han_kerning.cc:242-243, 266-273, 288-294, 314-319), so a pair
// of marks an item start splits halts as in one text, each mark by its own item's font.
/** @requires safeInteger(idx) && 0 <= idx && idx < trims.length */
// REFACTOR (effect-framing): top-level helper because a nested closure capturing the trim array fails the verifier's stated Effects check
function addWidthTrim(trims: Dense<number[]>, idx: number, trim: number): Effects<{ "trims[#]": "any" }, void> {
  trims[idx] = trims[idx]! + trim
}

/** @requires safeInteger(from) && safeInteger(to) && 0 <= from && from <= to && to <= analysis.flags.length
 *  @ensures result.widthTrims === null || result.widthTrims.length <= to - from
 *  @ensures result.lineStartExtras === null || to - from <= result.lineStartExtras.length
 *  @ensures result.lineEndTrims === null || to - from <= result.lineEndTrims.length
 *  @ensures result.overflowLineEndTrims === null || to - from <= result.overflowLineEndTrims.length */
export function getHanKerningTrims(measurement: FontMeasurement, analysis: TextAnalysis, from: number, to: number): Effects<{ fields: "any"; "@state": "any" }, HanKerningTrims> {
  // REFACTOR (effect-framing): four locals instead of an out object because fields: "any" calls clobber out.* length invariants and out.widthTrims loses fresh-local provenance for the verifier's stated Effects check
  let widthTrims: Dense<number[]> | null = null
  let lineStartExtras: Dense<number[]> | null = null
  let lineEndTrims: Dense<number[]> | null = null
  let overflowLineEndTrims: Dense<number[]> | null = null
  const data = getFontData(measurement)
  if (data === null) return { widthTrims, lineStartExtras, lineEndTrims, overflowLineEndTrims }
  const { flags, starts, normalized } = analysis
  const count = flags.length
  /** @invariant safeInteger(from) && safeInteger(to) && safeInteger(i) && safeInteger(count) && 0 <= from && from <= i && i <= to && to <= count && count === flags.length && starts.length === count
   *  @invariant widthTrims === null || widthTrims.length === to - from
   *  @invariant lineStartExtras === null || to - from <= lineStartExtras.length
   *  @invariant lineEndTrims === null || to - from <= lineEndTrims.length
   *  @invariant overflowLineEndTrims === null || to - from <= overflowLineEndTrims.length
   *  @invariant widthTrims === null || lineStartExtras === null || widthTrims !== lineStartExtras
   *  @invariant widthTrims === null || lineEndTrims === null || widthTrims !== lineEndTrims
   *  @invariant widthTrims === null || overflowLineEndTrims === null || widthTrims !== overflowLineEndTrims */
  for (let i = from; i < to; i++) {
    if ((flags[i]! & KIND_BITS) !== TEXT) continue
    const start = starts[i]!
    const end = i + 1 < count ? starts[i + 1]! : normalized.length
    const first = normalized.charCodeAt(start)
    if (i > 0 && maybeHanKerns(first) && haltedSide(getCharType(data, normalized, start - 1), getCharType(data, normalized, start)) === 1) {
      const trim = getTrim(data, first, measurement)
      lineStartExtras ??= zeros(to - from)
      lineStartExtras[i - from] = trim
      widthTrims ??= zeros(to - from)
      addWidthTrim(widthTrims, i - from, trim)
    }
    /** @invariant safeInteger(from) && safeInteger(to) && safeInteger(i) && safeInteger(count) && 0 <= from && from <= i && i < to && to <= count && count === flags.length && starts.length === count
     *  @invariant widthTrims === null || widthTrims.length === to - from
     *  @invariant lineStartExtras === null || to - from <= lineStartExtras.length
     *  @invariant lineEndTrims === null || to - from <= lineEndTrims.length
     *  @invariant overflowLineEndTrims === null || to - from <= overflowLineEndTrims.length
     *  @invariant widthTrims === null || lineStartExtras === null || widthTrims !== lineStartExtras
     *  @invariant widthTrims === null || lineEndTrims === null || widthTrims !== lineEndTrims
     *  @invariant widthTrims === null || overflowLineEndTrims === null || widthTrims !== overflowLineEndTrims */
    for (let k = start + 1; k < end; k++) {
      const earlier = normalized.charCodeAt(k - 1)
      const later = normalized.charCodeAt(k)
      if (!(maybeHanKerns(earlier) || maybeHanKerns(later)) || isCanvasCjkSymbol(earlier) === isCanvasCjkSymbol(later)) continue
      const side = haltedSide(getCharType(data, normalized, k - 1), getCharType(data, normalized, k))
      if (side !== 0) {
        widthTrims ??= zeros(to - from)
        addWidthTrim(widthTrims, i - from, getTrim(data, side === 1 ? later : earlier, measurement))
      }
    }
    const last = normalized.charCodeAt(end - 1)
    if (!maybeHanKerns(last)) continue
    // The text after it halts a closing mark wherever the line ends.
    const atEnd = i + 1 === count
    if (!atEnd && haltedSide(getCharType(data, normalized, end - 1), getCharType(data, normalized, end)) === -1) {
      widthTrims ??= zeros(to - from)
      addWidthTrim(widthTrims, i - from, getTrim(data, last, measurement))
      continue
    }
    // Character::MaybeHanKerningClose (character.h:131-133, character.cc:130-135). Blink then
    // halts the character whatever the font types it (han_kerning.cc:284-285, 312-313); the
    // port asks for a closing type, since only then does 2 W(c) - W(cc) measure the halt.
    const lastType = getStaticCharType(normalized, end - 1)
    if ((lastType !== CLOSE && lastType !== CLOSE_QUOTE) || getCharType(data, normalized, end - 1) !== CLOSE) continue
    // A break directly after the segment: text after a break, or the end of the text.
    if (atEnd || ((flags[i + 1]! & KIND_BITS) === TEXT && (flags[i + 1]! & UNBROKEN) === 0)) {
      lineEndTrims ??= zeros(to - from)
      lineEndTrims[i - from] = getTrim(data, last, measurement)
    } else {
      overflowLineEndTrims ??= zeros(to - from)
      overflowLineEndTrims[i - from] = getTrim(data, last, measurement)
    }
  }
  return { widthTrims, lineStartExtras, lineEndTrims, overflowLineEndTrims }
}
