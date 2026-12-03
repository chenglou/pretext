import { failRange } from './checked.js'
import { getGeckoLineBreaks, isDiscardable, isEastAsianSegmentBreak, isJapaneseOrChinese, isSpaceCombiningSequenceTail, isSpaceOrTabOrSegmentBreak } from './gecko-line-breaks.js'
import { isBidiControl, type GraphemeTable } from './graphemes.js'
import { BREAK, CLUSTER_START, FORCED_BREAK, ITEM_START, SOFT_HYPHEN_BREAK, getBlinkLineBreaks, getWebKitBreakBetweenItems, getWebKitLineBreaks } from './line-breaks.js'

export type WhiteSpaceMode = 'normal' | 'pre-wrap'
export type WordBreakMode = 'normal' | 'keep-all'

// No `glue` kind: no-break characters are text and the scans decide their breaks
// (RESEARCH.md, Decisions Log, 2026-09-24).
export type SegmentBreakKind =
  | 'text'
  | 'space'
  | 'preserved-space'
  | 'tab'
  | 'zero-width-break'
  | 'soft-hyphen'
  // A ZWSP or soft hyphen the engine's scan doesn't break after: zero width, no
  // letter spacing, no break on either side.
  | 'zero-width-glue'
  | 'hard-break'
  | 'control'

// A segment's flags byte: its kind's code in the low four bits, then what else the
// walkers read of it.
export const TEXT = 0
export const SPACE = 1
export const ZERO_WIDTH_BREAK = 2
export const SOFT_HYPHEN = 3
export const PRESERVED_SPACE = 4
export const TAB = 5
export const ZERO_WIDTH_GLUE = 6
export const CONTROL = 7
// Ends its chunk: a line's walk stops there, and the next line starts after it.
export const HARD_BREAK = 8
// In a rich-inline paragraph's handle (src/rich-inline.ts), an atomic item or a box: one object with
// a break on both sides and none inside, which a line fits and paints as it does text. The start
// edge of a padded item that opens with white space, a hard break or a zero-width space is one too,
// with no break before it where the text has none there. No analysis makes one.
export const OBJECT = 9
export const KIND_BITS = 0x0F
// The segment takes letter spacing after its graphemes. Set by measurement.
export const SPACED = 0x10
// The engine's scan gives no break before the segment, so no line ends there.
export const UNBROKEN = 0x20
// The scan gives a break before the segment, in text that also has unbroken
// boundaries, where a line that overflows at one returns to the latest such break.
export const RETURNABLE = 0x40
// The engine's clusters don't split the segment, so no emergency break splits it
// either. Measurement clears it.
export const ONE_CLUSTER = 0x80
// In its place on a prepared handle: the zero-width break is a soft hyphen, which the Gecko scan
// makes one where its break draws no hyphen (classifySegmentUnit). Firefox's text run drops it,
// so it is a break with nothing there: it stays with the line that ends at it and no line starts
// with it, where a zero-width space is content (walkPreparedComplexLines in src/line-break.ts).
// Measurement sets it.
export const DROPPED = 0x80
export type SegmentKindCode = typeof TEXT | typeof SPACE | typeof ZERO_WIDTH_BREAK | typeof SOFT_HYPHEN |
  typeof PRESERVED_SPACE | typeof TAB | typeof ZERO_WIDTH_GLUE | typeof CONTROL | typeof HARD_BREAK

// `spaceSources` holds, in the WebKit profile where normal white space collapsed, the source
// unit each normalized unit starts from, such as the TAB or LF a space came from. Null otherwise.
// `texts` holds each segment's text, `starts` where it starts in `normalized`, and `flags` its
// flags byte: its kind, UNBROKEN where the engine's scan gives no break before text, zero-width
// glue or a control, other than at a line start, and where tabs don't hang before a tab or
// the spaces after one, RETURNABLE at the other segments of text with such a boundary, which
// `hasUnbroken` tells, and ONE_CLUSTER where the scan has clusters of its own. A zero-width
// space right after another is UNBROKEN too, which `hasUnbroken` leaves out.
/** @invariant this.starts.length === this.flags.length && this.flags.length <= this.texts.length
 *  @invariant this.spaceSources === null || this.spaceSources.length === this.normalized.length */
export type TextAnalysis = {
  /** @stable */ readonly normalized: string
  /** @stable */ readonly spaceSources: Uint16Array | null
  /** @stable */ readonly texts: Dense<string[]>
  /** @stable */ readonly starts: Dense<number[]>
  /** @stable */ readonly flags: Dense<number[]>
  hasUnbroken: boolean
}

export type AnalysisProfile = {
  lineBreakScan: 'blink' | 'webkit' | 'gecko'
  graphemeTable: GraphemeTable
  hangTabs: boolean
}

// The items of a rich-inline paragraph in its text (src/rich-inline.ts): where each starts there,
// whether it is atomic, one U+FFFC in the text, as Blink and Gecko put an atomic inline in a
// paragraph's text (inline_node.cc:408-422, nsBidiPresUtils.cpp:1385-1396), and whether the engine
// transforms segment breaks in each item's text apart (EngineProfile,
// transformsSegmentBreaksAcrossItems). Every item starts a segment, and an atomic item is a segment
// with a break on both sides. The analysis leaves in `sourceOffsets` the offset in the text that
// each unit of its normalized text comes from. `items` holds the items themselves, whose own texts
// WebKit's scan reads (getWebKitParagraphBreaks).
export type ParagraphItems = {
  /** @stable */ readonly items: readonly { readonly text?: string }[]
  /** @stable */ readonly starts: Dense<number[]>
  /** @stable */ readonly atomic: Dense<boolean[]>
  ownSegmentBreaks: boolean
  sourceOffsets: Int32Array | null
}

// The runs that collapsing changes: a lone space is already the space its run becomes.
const collapsibleWhitespaceRunRe = /[ \t\n\r\f]{2,}|[\t\n\r\f]/g
const needsWhitespaceNormalizationRe = /[\t\n\r\f]| {2,}|^ | $/

function isSegmentBreakRunSpace(code: number, scan: AnalysisProfile['lineBreakScan']): Effects<{}, boolean> {
  return code === 0x20 || code === 0x09 || code === 0x0A || (code === 0x0D && scan === 'blink')
}

// CSS segment break transformation in normal white space. Blink and Gecko
// delete a collapsible run containing LF when a ZWSP immediately precedes or
// follows the run; WebKit turns it into a space. Gecko also deletes it between two
// East Asian wide characters other than Hangul, and on a `ja` or `zh` page next to
// East Asian punctuation, reading past default-ignorable characters on both sides
// (TransformWhiteSpaces, nsTextFrameUtils.cpp:84-209, with the predicates of
// nsUnicharUtils.cpp:500-527). Each engine collects its own run, and engines Pretext
// doesn't recognize take Blink's, as they take its scan:
// - Blink: SPACE, TAB, LF and CR.
// - Gecko: SPACE, TAB and LF, continuing through the characters Gecko discards
//   (SHY and bidi controls) without ending on one, and leaving out a last SPACE
//   before a combining sequence tail. Text holding a ZWSP is 16-bit in Gecko.
// Characters outside the run, such as FF, keep the ordinary collapse, or take no room in the
// Gecko profile (analyzeText).
export function removeSkippableSegmentBreaks(text: string, profile: AnalysisProfile, language: string | null = null): Effects<{ "@state": "any" }, string> {
  const scan = profile.lineBreakScan
  if (scan === 'webkit' || !text.includes('\n')) return text
  const eastAsian = scan === 'gecko' && maybeEastAsianRe.test(text)
  if (!eastAsian && !text.includes('\u200B')) return text
  const japaneseOrChinese = eastAsian && isJapaneseOrChinese(language)
  let result = ''
  let copied = 0
  // Only a run containing LF can be removed. Expand each LF to its run once;
  // the next search starts where this run's scan stopped.
  for (let newline = text.indexOf('\n'); newline !== -1;) {
    let start = newline
    for (let index = newline - 1; index >= 0; index--) {
      const code = text.charCodeAt(index)
      if (isSegmentBreakRunSpace(code, scan)) start = index
      else if (!(scan === 'gecko' && isDiscardable(code, false))) break
    }
    let end = newline + 1
    let index = end
    for (; index < text.length; index++) {
      const code = text.charCodeAt(index)
      if (isSegmentBreakRunSpace(code, scan)) end = index + 1
      else if (!(scan === 'gecko' && isDiscardable(code, false))) break
    }
    newline = text.indexOf('\n', index)
    if (scan === 'gecko' && text.charCodeAt(end - 1) === 0x20 && isSpaceCombiningSequenceTail(text, end)) end--
    if (text.charCodeAt(start - 1) !== 0x200B && text.charCodeAt(end) !== 0x200B &&
      !(eastAsian && isEastAsianSegmentBreak(text, start, end, japaneseOrChinese))) continue
    result += text.slice(copied, start)
    for (let member = start; member < end; member++) {
      if (!isSegmentBreakRunSpace(text.charCodeAt(member), scan)) result += text[member]
    }
    copied = end
  }
  return copied === 0 ? text : result + text.slice(copied)
}

// Where the collapsible white space that ends text[from, text.length) starts, which the analysis
// leaves out and a line end trims, or the text's length where none ends it. Gecko's white-space
// run reads through the bidi controls in it and after it (TransformText, nsTextFrameUtils.cpp:
// 319-345), so there it is the first white space after the last character that is neither, and
// the controls stay.
/** @requires 0 <= from
 * @ensures safeInteger(result) && 0 <= result && result <= text.length */
function getTrailingCollapsibleStart(text: string, from: SafeInt, profile: AnalysisProfile): Effects<{}, number> {
  let start: SafeInt = text.length
  /** @invariant 0 <= start && start <= text.length */
  for (let i = text.length - 1; i >= from; i--) {
    const code = text.charCodeAt(i)
    if (isCollapsibleSpaceCode(code)) start = i
    else if (!(profile.lineBreakScan === 'gecko' && isBidiControl(code))) break
  }
  return start
}

// Every East Asian wide, fullwidth or halfwidth character is at or above U+1100.
const maybeEastAsianRe = /[\u1100-\uFFFF]/

// Normal white space after the segment break transformation: each run of SPACE, TAB, LF,
// CR and FF becomes one space, or nothing at either end.
function collapseWhitespaceNormal(text: string): Effects<{ "@state": "any" }, string> {
  if (!needsWhitespaceNormalizationRe.test(text)) return text

  let normalized = text.replace(collapsibleWhitespaceRunRe, ' ')
  if (normalized.charCodeAt(0) === 0x20) {
    normalized = normalized.slice(1)
  }
  if (normalized.length > 0 && normalized.charCodeAt(normalized.length - 1) === 0x20) {
    normalized = normalized.slice(0, -1)
  }
  return normalized
}

function normalizeWhitespacePreWrap(text: string): Effects<{}, string> {
  if (!/[\r\f]/.test(text)) return text
  return text
    .replace(/\r\n/g, '\n')
    .replace(/[\r\f]/g, '\n')
}

const combiningMarkRe = /\p{M}/u

/** @ensures result >= 0 && result <= 15 */
function classifySegmentBreakCode(code: number, whiteSpace: WhiteSpaceMode, scan: AnalysisProfile['lineBreakScan']): Effects<{}, SegmentKindCode> {
  if (whiteSpace === 'pre-wrap') {
    if (code === 0x20) return PRESERVED_SPACE
    if (code === 0x09) return TAB
    if (code === 0x0A) return HARD_BREAK
  }
  if (code === 0x20) return SPACE
  if (code === 0x200B) return ZERO_WIDTH_BREAK
  if (code === 0x00AD) return SOFT_HYPHEN
  // NEL (UAX #14 NL) offers a break after itself and no ordinary break before it (LB5, LB6),
  // as the scans find. The WebKit profile gives NEL its own control segment for letter
  // spacing: WebKit's simple text path gives NEL no letter spacing, at either sign, and its
  // complex path spaces it. A NEL control segment takes spacing after text in WebKit's
  // complex ranges, or before such text that starts with a combining mark. Preparation
  // cannot see the page direction, so after complex text whose direction differs from the
  // page's it keeps spacing Safari omits. Blink spaces NEL outside cursive runs, and release
  // Gecko draws NEL with no advance while its Canvas measures a space, so both keep NEL as
  // ordinary text.
  if (code === 0x0085 && scan === 'webkit') return CONTROL
  return TEXT
}

export function isCollapsibleSpaceCode(code: number): Effects<{}, boolean> {
  return code === 0x20 || code === 0x09 || code === 0x0A || code === 0x0D || code === 0x0C
}

// WebKit and Gecko scan a text node's source, where normalization collapsed white space: in
// normal white space each run of SPACE, TAB, LF, CR and FF became one space, or nothing
// at either end, and in pre-wrap CRLF became LF. A break before a run's first unit is a
// break before what the run became. A break before a later unit, as before a CR after a
// space, follows white space, so it is a break after what the run became. A mark without a
// break goes with its unit: Gecko's cluster start, which only a unit that stays text reads,
// and WebKit's forced break after a separator, which keeps its mark at the end too, also
// where the white space that ends the text starts at a break: at an item's edge in a
// paragraph, or after a lone CR the analysis took out, whose mark it took (RESEARCH.md,
// Decisions Log, 2026-10-07).
// Fills spaceSources, when given, in normal white space.
/** @requires safeInteger(i) && 0 <= i && i < source.length
 *  @ensures safeInteger(result) && i < result && result <= source.length */
function findCollapsibleRunEnd(source: string, i: number): Effects<{}, number> {
  let end = i + 1
  if (isCollapsibleSpaceCode(source.charCodeAt(i))) {
    /** @invariant safeInteger(end) && safeInteger(i) && 0 <= i && i < end && end <= source.length */
    while (end < source.length && isCollapsibleSpaceCode(source.charCodeAt(end))) end++
  }
  return end
}

/** @requires source.length < sourceBreaks.length
 *  @ensures result.length === normalized.length + 1 */
function mapSourceLineBreaks(source: string, normalized: string, sourceBreaks: Uint8Array, whiteSpace: WhiteSpaceMode, spaceSources: Uint16Array | null): Effects<{ "spaceSources[*]": "grow"; "spaceSources[#]": "any" }, Uint8Array> {
  const normalizedLength = normalized.length
  const breaks = new Uint8Array(normalizedLength + 1)
  let normalizedIndex = 0
  if (whiteSpace === 'pre-wrap') {
    /** @invariant safeInteger(i) && safeInteger(normalizedLength) && 0 <= i && i <= source.length && source.length < sourceBreaks.length && normalizedLength === normalized.length && breaks.length === normalized.length + 1 */
    for (let i = 0; i < source.length; i++, normalizedIndex++) {
      breaks[normalizedIndex] = sourceBreaks[i]!
      if (source.charCodeAt(i) === 0x0D && i + 1 < source.length && source.charCodeAt(i + 1) === 0x0A) {
        i++
        const b = sourceBreaks[i]!
        if ((b & BREAK) !== 0) breaks[normalizedIndex] = b
      }
    }
    breaks[normalizedLength] = sourceBreaks[source.length]!
    return breaks
  }
  let i = 0
  /** @invariant safeInteger(i) && safeInteger(normalizedLength) && 0 <= i && i <= source.length && source.length < sourceBreaks.length && normalizedLength === normalized.length && breaks.length === normalized.length + 1 */
  while (i < source.length && isCollapsibleSpaceCode(source.charCodeAt(i))) i++
  /** @invariant safeInteger(i) && safeInteger(normalizedLength) && 0 <= i && i <= source.length && source.length < sourceBreaks.length && normalizedLength === normalized.length && breaks.length === normalized.length + 1 */
  while (i < source.length) {
    const end = findCollapsibleRunEnd(source, i)
    if (isCollapsibleSpaceCode(source.charCodeAt(i)) && end === source.length) {
      const endBreak = sourceBreaks[i]!
      breaks[normalizedLength] = (endBreak & BREAK) === 0 ? endBreak : endBreak & FORCED_BREAK
      return breaks
    }
    const bi = sourceBreaks[i]!
    if ((bi & BREAK) === 0 && breaks[normalizedIndex] === 0) breaks[normalizedIndex] = bi
    if (spaceSources !== null) spaceSources[normalizedIndex] = source.charCodeAt(i)
    const start = i
    /** @invariant safeInteger(i) && safeInteger(end) && safeInteger(normalizedLength) && 0 <= i && i <= end && end <= source.length && source.length < sourceBreaks.length && normalizedLength === normalized.length && breaks.length === normalized.length + 1 */
    for (; i < end; i++) {
      const b = sourceBreaks[i]!
      if ((b & BREAK) !== 0) breaks[i === start ? normalizedIndex : normalizedIndex + 1] = b
    }
    normalizedIndex++
  }
  const endBreak = sourceBreaks[source.length]!
  breaks[normalizedLength] = (endBreak & BREAK) === 0 ? endBreak : endBreak & FORCED_BREAK
  return breaks
}

// A FORCED_BREAK after U+2028 or U+2029 makes the separator a hard break in every white-space
// mode, and a SOFT_HYPHEN_BREAK makes a soft hyphen a zero-width break: the line can end there
// without a hyphen, and Firefox, which drops soft hyphens from its text runs, has nothing there
// (DROPPED). One with only soft hyphens before it on its chunk stays a soft hyphen: no line ends
// at a chunk's start, and a line's start leaves either out.
/** @requires safeInteger(i) && 0 <= i && i + 1 < breaks.length
 *  @ensures result >= 0 && result <= 15 */
function classifySegmentUnit(normalized: string, breaks: Uint8Array, i: number, code: number, whiteSpace: WhiteSpaceMode, scan: AnalysisProfile['lineBreakScan']): Effects<{}, SegmentKindCode> {
  if ((code === 0x2028 || code === 0x2029) && (breaks[i + 1]! & FORCED_BREAK) !== 0) return HARD_BREAK
  if (code === 0x00AD && (breaks[i + 1]! & SOFT_HYPHEN_BREAK) !== 0 && followsChunkContent(normalized, i)) return ZERO_WIDTH_BREAK
  return classifySegmentBreakCode(code, whiteSpace, scan)
}

function followsChunkContent(normalized: string, i: number): Effects<{}, boolean> {
  let j = i - 1
  while (j >= 0 && normalized.charCodeAt(j) === 0x00AD) j--
  return j >= 0 && normalized.charCodeAt(j) !== 0x0A
}

// Characters of these kinds share a segment when no break falls between them. Each
// tab, hard break, ZWSP and NEL control stays its own segment.
function gathersKind(kind: number): Effects<{}, boolean> {
  return kind === TEXT || kind === SPACE || kind === PRESERVED_SPACE || kind === SOFT_HYPHEN
}

// A control character that stays its own text segment, measured alone: the C0 and C1
// controls that white-space normalization leaves as text, and the line and paragraph
// separators where they don't end a line.
function isControlSegmentCode(code: number): Effects<{}, boolean> {
  return code < 0x20 || (code >= 0x7F && code <= 0x9F) || code === 0x2028 || code === 0x2029
}

// Segments are the text between an engine's break opportunities, split where the
// break kind changes and where an item of a rich-inline paragraph starts (ITEM_START), and a
// control stays alone. A ZWSP or soft hyphen that the scan
// doesn't break after, as at the start of a WebKit scan, before a combining mark or a
// closing bracket, or under keep-all, is zero-width glue: it stays its own zero-width
// segment, takes no letter spacing and doesn't end a line.
// Combining marks right after it, or after a control, stay apart from the text after
// them, a segment of their own that measurement measures alone, as it does any text
// (ENGINE_FOLLOWUPS.md, Canvas answers that differ from the page). Where the Gecko
// scan marks cluster starts, a segment is ONE_CLUSTER unless one falls inside it.
//
// Firefox leaves soft hyphens and bidi controls out of the text run it breaks and maps a line end
// past the characters it left out (IsDiscardable, nsTextFrameUtils.cpp:32-49; nsTextFrame.cpp:
// 11161-11170), so a line ends after a run of them, never before one, and none starts with one
// after a wrap. Where the Gecko scan's text run left out a bidi control, a run of such characters
// with a control in it goes with the segment before it up to its last control: the scan finds no
// break inside the run and gives the one after it after the run. A soft hyphen after the last
// control keeps its break, and one before it offers none (GetHyphenationBreaks,
// nsTextFrame.cpp:4436-4442). A run that starts a chunk is a text segment that starts its line,
// with the text after it: Firefox trims no leading space there, since the content doesn't start
// with one (nsTextFrame.cpp:10935-10950), and the break the scan gives after the run, after a hard
// break or collapsed leading white space, can't end a line that holds nothing yet. A chunk of only
// such a run is no content of its own, so the hard break before it takes it (nsTextFrame.cpp:
// 11421-11429). After a control or marks that stay alone, the run starts a text segment. The
// profile's graphemes look past these characters (src/graphemes.ts), so a cluster extender after
// them joins the cluster before, and the text after them goes on in the segment as without them.
// A run of them ends where an item of a rich-inline paragraph starts inside it, and an item that
// starts with one starts a text segment with the text after it, as a chunk does, after the break
// the scan gives at the run, so its fragments keep the controls it starts with.
/** @requires normalized.length < breaks.length
 *  @requires 0 <= sourceOffsets.length
 *  @requires spaceSources === null || spaceSources.length === normalized.length
 *  @ensures result.texts.length === result.flags.length && result.starts.length === result.flags.length
 *  @ensures result.normalized.length === normalized.length
 *  @ensures result.sourceOffsets.length === sourceOffsets.length
 *  @ensures forall k in result.starts: safeInteger(result.starts[k]) && 0 <= result.starts[k] && k <= result.starts[k] && result.starts[k] < result.normalized.length */
function segmentAtLineBreaks(normalized: string, spaceSources: Uint16Array | null, breaks: Uint8Array, whiteSpace: WhiteSpaceMode, scan: AnalysisProfile['lineBreakScan'], hangTabs: boolean, dropsBidiControl: boolean, sourceOffsets: Int32Array): Effects<{ "breaks[*]": "grow"; "breaks[#]": "any" }, TextAnalysisWithOffsets> {
  const oneCluster = scan === 'gecko' ? ONE_CLUSTER : 0
  const starts: Dense<number[]> = []
  // A plain array, which measurement copies into the prepared handle's bytes: a Uint8Array for
  // each text slowed short texts' preparation (RESEARCH.md, Keeping Work Bounded).
  const flags: Dense<number[]> = []
  let lastAlone = false
  let markRun = false
  // Where the last run of what the text run drops, handled at its start, ends.
  let droppedEnd = -1
  // The last segment's kind, -1 before the first unit, which starts one.
  let lastKind: SafeInt = -1
  /** @invariant safeInteger(i) && 0 <= i && starts.length === flags.length && lastKind < 16 * flags.length && starts !== flags && starts.length <= i
   *  @invariant forall k in starts: safeInteger(starts[k]) && 0 <= starts[k] && k <= starts[k] && starts[k] < normalized.length */
  for (let i = 0; i < normalized.length; i++) {
    const code = normalized.charCodeAt(i)
    if (dropsBidiControl && i < droppedEnd) continue
    if (dropsBidiControl && isDiscardable(code, false) && (i === 0 || (breaks[i]! & ITEM_START) !== 0 || !isDiscardable(normalized.charCodeAt(i - 1), false))) {
      // The run of what the text run drops from here, and where its last bidi control ends.
      let j = i
      let controlEnd = -1
      /** @invariant safeInteger(j) && 0 <= j && j <= normalized.length */
      for (; j < normalized.length && isDiscardable(normalized.charCodeAt(j), false) && (j === i || (breaks[j]! & ITEM_START) === 0); j++) if (isBidiControl(normalized.charCodeAt(j))) controlEnd = j + 1
      if (controlEnd > 0) {
        const bi = breaks[i]!
        const startsItem = lastKind >= 0 && lastKind !== HARD_BREAK && (bi & ITEM_START) !== 0
        const chunkStart = lastKind < 0 || lastKind === HARD_BREAK || startsItem
        if (chunkStart) {
          const endsChunk = j === normalized.length || classifySegmentUnit(normalized, breaks, j, normalized.charCodeAt(j), whiteSpace, scan) === HARD_BREAK
          if (!endsChunk) {
            const bj = breaks[j]!
            if (startsItem) breaks[i] = bi | (bj & BREAK)
            breaks[j] = bj & ~(BREAK | SOFT_HYPHEN_BREAK)
          }
          droppedEnd = j
          if (endsChunk && lastKind >= 0) continue
        } else {
          droppedEnd = controlEnd
        }
        if (chunkStart || lastAlone || markRun) {
          starts.push(i)
          flags.push(TEXT | oneCluster)
          lastKind = TEXT
          lastAlone = false
          markRun = false
        }
        continue
      }
    }
    const kind = classifySegmentUnit(normalized, breaks, i, code, whiteSpace, scan)
    const alone = kind === TEXT && isControlSegmentCode(code)
    const bi = breaks[i]!
    const unbroken = (bi & BREAK) === 0
    if (
      (bi & (BREAK | ITEM_START)) === 0 && !alone && !lastAlone && !(markRun && !combiningMarkRe.test(normalized.charAt(i))) &&
      gathersKind(kind) && kind === lastKind
    ) {
      if ((bi & CLUSTER_START) !== 0) flags[flags.length - 1] = flags[flags.length - 1]! & ~ONE_CLUSTER
      continue
    }
    markRun = unbroken && kind === TEXT && combiningMarkRe.test(normalized.charAt(i)) &&
      (lastAlone || lastKind === ZERO_WIDTH_BREAK || lastKind === SOFT_HYPHEN || lastKind === CONTROL)
    starts.push(i)
    flags.push(kind | oneCluster)
    lastKind = kind
    lastAlone = alone
  }
  // A line ends only where the scan breaks, so the walkers learn where it doesn't:
  // before text, zero-width glue or a control, other than at a line start. A
  // ZWSP or soft hyphen there is zero-width glue. Before a space, tab or hard break
  // the scan has no break either, but the line can still end there, as they hang or
  // end it, so it keeps its kind. A tab that doesn't hang (EngineProfile's hangTabs) ends
  // no line before itself, nor do the spaces after it, which hang only where the run of
  // white space ends the line: Gecko breaks only after the whole run (nsLineBreaker.cpp:
  // 318-330). A soft hyphen before the tab keeps its break (GetHyphenationBreaks,
  // nsTextFrame.cpp:4409-4457).
  //
  // No break comes between two zero-width spaces either (UAX #14 LB7), so the second is
  // marked too: a line that goes back to its last break, as Gecko's does from a tab that
  // doesn't fit, goes back past both, where the second would hold a line of its own (`M`,
  // two of them, a tab and `is` in pre-wrap at 24px are three lines in Firefox 157, the
  // tab on the second). It isn't counted in `hasUnbroken`, which takes a text off the
  // simple walkers: the second fits wherever the first does, so no line of theirs ends
  // between the two, and none goes back to a break from it. A soft hyphen that is a
  // zero-width break (classifySegmentUnit) is left as it was.
  let hasUnbroken = false
  const count: SafeInt = flags.length
  /** @invariant j + 2 <= count && count === flags.length && starts.length === flags.length && starts !== flags
   *  @invariant forall k in starts: safeInteger(starts[k]) && 0 <= starts[k] && k <= starts[k] && starts[k] < normalized.length */
  for (let j: SafeInt = count - 2; j >= 0; j--) {
    const kind = flags[j]! & KIND_BITS
    const next = flags[j + 1]! & KIND_BITS
    if ((breaks[starts[j + 1]!]! & BREAK) !== 0 || kind === HARD_BREAK) continue
    if (!hangTabs && (next === TAB || (next === PRESERVED_SPACE && kind === TAB))) {
      if (kind === SOFT_HYPHEN) continue
    } else if (next === TEXT || next === ZERO_WIDTH_GLUE || next === CONTROL) {
      if (kind === ZERO_WIDTH_BREAK || kind === SOFT_HYPHEN) flags[j] = flags[j]! & ~KIND_BITS | ZERO_WIDTH_GLUE
    } else {
      if (next === ZERO_WIDTH_BREAK && kind === ZERO_WIDTH_BREAK && normalized.charCodeAt(starts[j + 1]!) === 0x200B) flags[j + 1] = flags[j + 1]! | UNBROKEN
      continue
    }
    flags[j + 1] = flags[j + 1]! | UNBROKEN
    hasUnbroken = true
  }
  if (hasUnbroken) {
    /** @invariant count === flags.length && starts.length === flags.length && starts !== flags
     *  @invariant forall k in starts: safeInteger(starts[k]) && 0 <= starts[k] && k <= starts[k] && starts[k] < normalized.length */
    for (let j = 0; j < count; j++) if ((flags[j]! & UNBROKEN) === 0) flags[j] = flags[j]! | RETURNABLE
  }
  // Each segment's text, sliced once here for measurement and the neighbours it reads: sliced
  // where measurement reads it, Firefox's rich-inline preparation ran 11-19% slower (RESEARCH.md,
  // Keeping Work Bounded).
  const texts: Dense<string[]> = []
  /** @invariant texts.length === j && count === flags.length && starts.length === flags.length && starts !== flags && texts !== starts && texts !== flags
   *  @invariant forall k in starts: safeInteger(starts[k]) && 0 <= starts[k] && k <= starts[k] && starts[k] < normalized.length */
  for (let j: SafeInt = 0; j < count; j++) texts.push(normalized.slice(starts[j], j + 1 < count ? starts[j + 1] : normalized.length))
  return { normalized, spaceSources, texts, starts, flags, hasUnbroken, sourceOffsets }
}

const EMPTY_SOURCE_OFFSETS = new Int32Array(0)

/** @invariant this.starts.length === this.flags.length && this.flags.length <= this.texts.length
 *  @invariant this.spaceSources === null || this.spaceSources.length === this.normalized.length */
type TextAnalysisWithOffsets = TextAnalysis & {
  /** @stable */ readonly sourceOffsets: Int32Array
}

export type ParagraphAnalysis = TextAnalysisWithOffsets

/** @ensures result.texts.length === result.flags.length && result.starts.length === result.flags.length
 *  @ensures paragraph === null || result.sourceOffsets.length === result.normalized.length
 *  @ensures forall k in result.starts: safeInteger(result.starts[k]) && 0 <= result.starts[k] && k <= result.starts[k] && result.starts[k] < result.normalized.length */
function analyzeCore(
  text: string,
  profile: AnalysisProfile,
  whiteSpace: WhiteSpaceMode,
  wordBreak: WordBreakMode,
  language: string | null,
  paragraph: ParagraphItems | null,
): Effects<{ "paragraph.sourceOffsets": "any"; views: "grow"; "@state": "any" }, TextAnalysisWithOffsets> {
  const preserve = whiteSpace === 'pre-wrap'
  // Where each of a paragraph's items starts in the source the engine scans.
  let scanStarts: Dense<number[]> | null = null
  // The source a text node's engine scans, after the segment break transformation.
  let source: string
  if (paragraph !== null) {
    const freshStarts: Dense<number[]> = []
    source = preserve ? text
      : paragraph.ownSegmentBreaks ? removeItemsSkippableSegmentBreaks(text, paragraph.starts, profile, language, freshStarts)
      : removeSkippableSegmentBreaks(text, profile, language)
    scanStarts = freshStarts.length === 0 ? paragraph.starts.slice() : freshStarts
  } else {
    source = preserve ? text : removeSkippableSegmentBreaks(text, profile, language)
  }
  let normalized = preserve ? normalizeWhitespacePreWrap(text) : collapseWhitespaceNormal(source)
  const keepAll = wordBreak === 'keep-all'
  let breaks: Uint8Array
  let spaceSources: Uint16Array | null = null
  let dropsBidiControl = false
  if (profile.lineBreakScan === 'blink') {
    breaks = getBlinkLineBreaks(normalized, keepAll, language)
  } else {
    // WebKit and Gecko scan the source. Gecko's scan collapses its white space as Firefox does.
    let sourceBreaks: Uint8Array
    if (profile.lineBreakScan === 'webkit') {
      sourceBreaks = paragraph === null ? getWebKitLineBreaks(source, preserve, keepAll, language) : getWebKitParagraphBreaks(source, paragraph, preserve, keepAll, language)
      // A CR is no white space to WebKit (moveToNextNonWhitespacePosition, InlineItemsBuilder.cpp:
      // 55-73) and stays in its text item with no advance and no letter spacing: Core Text's
      // shaping gives its glyph none (CTFontShapeGlyphs, from Font::applyTransforms,
      // FontCoreText.cpp:617-699; the complex path at ComplexTextController.cpp:762-768), and only
      // a character that advances is spaced (WidthIterator.cpp:508-516). Every Canvas measures
      // it as a space, so the source leaves it out, as the Gecko profile's does below, and white
      // space on its two sides is one space, where Safari keeps two. The scan read it, so the
      // unit after it keeps its own break: ICU's, after the CR, where the scan takes it, as before
      // a letter above U+00FF, and none elsewhere, its table having none beside a control
      // (BreakablePositions.h:179-187, 238-251; RESEARCH.md, Engine Facts, Safari (WebKit), CR and
      // FF, has where). That unit also takes the CR's break, the one after white space. The CR of a
      // CRLF stays, to collapse into the line feed's space; in a paragraph that is also a CR that
      // ends an item before a line feed that starts the next, whose space is the line feed's item's
      // (alignToSource). In the installed fonts that take WebKit's fixed-pitch shortcut, Menlo
      // and so the generic monospace among them, text on simplified measuring is as wide as its
      // characters are many, the CR among them (Font::determinePitch, FontCoreText.cpp:753-785;
      // widthForSimpleTextWithFixedPitch, FontCascade.cpp:414-421), which Canvas can't show, so
      // the profile gives those fonts up (RESEARCH.md, Decisions Log, 2026-10-06;
      // ENGINE_FOLLOWUPS.md, White space and controls).
      if (!preserve && source !== normalized && /\r(?!\n)/.test(source)) {
        let count = 0
        for (let i = 0; i < source.length; i++) {
          if (source.charCodeAt(i) !== 0x0D || source.charCodeAt(i + 1) === 0x0A) sourceBreaks[count++] = sourceBreaks[i]!
          else sourceBreaks[i + 1] = sourceBreaks[i + 1]! | sourceBreaks[i]!
        }
        sourceBreaks[count] = sourceBreaks[source.length]!
        source = source.replace(/\r(?!\n)/g, '')
        normalized = collapseWhitespaceNormal(source)
      }
    } else {
      const gecko = getGeckoLineBreaks(source, preserve, keepAll, profile.graphemeTable, scanStarts)
      dropsBidiControl = gecko.dropsBidiControl
      sourceBreaks = gecko.breaks
      // Gecko's line breaker starts again after an atomic frame (BuildTextRunsScanner::ScanFrame,
      // nsTextFrame.cpp:2248-2251, 2264-2268), so the text after one has no break of the scan's at
      // its start, where the scan finds one after the U+FFFC: a soft hyphen that starts that text
      // hyphenates there, and the break after the atomic item comes before it (markItemStarts).
      if (paragraph !== null && scanStarts !== null) {
        for (let k = 0; k < paragraph.atomic.length && k < scanStarts.length; k++) {
          if (!paragraph.atomic[k]) continue
          let after = scanStarts[k]! + 1
          while (after < source.length && isDiscardable(source.charCodeAt(after), false)) after++
          if (Number.isSafeInteger(after) && 0 <= after && after < sourceBreaks.length) sourceBreaks[after] = sourceBreaks[after]! & ~SOFT_HYPHEN_BREAK
        }
      }
      // Gecko's white-space run reads through the soft hyphens and bidi controls in it, which its
      // text run drops, and keeps its segment break if it holds one, or else its first white space
      // (TransformWhiteSpaces, nsTextFrameUtils.cpp:151-193); the scan takes the text as one text
      // frame (transformText in src/gecko-line-breaks.ts). The white space the scan's text run left
      // out of such a run leaves the source too, and so does white space before only bidi controls
      // at the end, which the line end trims, and a CR or FF, which ends a run and takes no room
      // (the CR of a CRLF stays, to collapse into the line feed's space); white space on its two
      // sides then touches and is one space, where Firefox keeps two.
      // The other units keep their breaks: none is at white space, and the unit after a CR or FF
      // has its own, as a CR is one of nsLineBreaker's breakable spaces, whose run gives the unit
      // after it a break (IsSegmentSpace, nsLineBreaker.h:260-264; nsLineBreaker.cpp:318-327), and
      // an FF is UAX #14's BK, which the word breaker breaks after. Only a combining mark there has
      // none, since a break inside a cluster holds only after a space (SetPotentialLineBreaks,
      // gfxTextRun.cpp:219-226), so the break Firefox has before the CR is lost (ENGINE_FOLLOWUPS.md).
      // Where the white space right after a soft hyphen leaves, the break after it stays that white
      // space's, which draws no hyphen (SOFT_HYPHEN_BREAK): Gecko hyphenates only at a soft hyphen
      // that ends what its text run left out (GetHyphenationBreaks, nsTextFrame.cpp:4436-4443).
      const leftOut = gecko.leftOut
      const trailing = !preserve && (dropsBidiControl || leftOut !== null) ? getTrailingCollapsibleStart(source, 0, profile) : source.length
      if (leftOut !== null || trailing < source.length) {
        // A run that goes on into that trailing white space and keeps its one white space there, as
        // a segment break after a soft hyphen, keeps its first white space instead: the text before
        // the trailing white space holds the run's space, as a rich-inline paragraph's run keeps the
        // white space of the item it starts in (transformText in src/gecko-line-breaks.ts).
        let runSpace = -1
        if (leftOut !== null && trailing < source.length) {
          for (let i = trailing - 1; i >= 0; i--) {
            const code = source.charCodeAt(i)
            if (!isSpaceOrTabOrSegmentBreak(code) && !isDiscardable(code, false)) break
            if (isSpaceOrTabOrSegmentBreak(code) && leftOut[i] !== 1) {
              runSpace = -1
              break
            }
            if (isSpaceOrTabOrSegmentBreak(code)) runSpace = i
          }
        }
        // Only the units from the first one that leaves move.
        const from = leftOut === null ? trailing : 0
        let kept = ''
        let copied = 0
        let count = from
        let last = from - 1
        for (let i = from; i < source.length; i++) {
          if (i < trailing ? leftOut !== null && leftOut[i] === 1 && i !== runSpace : isCollapsibleSpaceCode(source.charCodeAt(i))) {
            kept += source.slice(copied, i)
            copied = i + 1
            continue
          }
          const breakBefore = sourceBreaks[i]!
          sourceBreaks[count++] = last >= 0 && last < i - 1 && (breakBefore & BREAK) !== 0 && source.charCodeAt(last) === 0x00AD ? breakBefore | SOFT_HYPHEN_BREAK : breakBefore
          last = i
        }
        sourceBreaks[count] = sourceBreaks[source.length]!
        source = kept + source.slice(copied)
        normalized = collapseWhitespaceNormal(source)
      }
    }
    if (profile.lineBreakScan === 'webkit' && !preserve && source !== normalized) spaceSources = new Uint16Array(normalized.length)
    if (source === normalized) {
      // invariant check (string-length): CR/leftOut removal only shrinks source, so sourceBreaks.length > normalized.length
      if (sourceBreaks.length <= normalized.length) failRange('source break table shorter than normalized text')
      breaks = sourceBreaks
    } else {
      // invariant check (string-length): CR/leftOut removal only shrinks source, so sourceBreaks.length > source.length
      if (sourceBreaks.length <= source.length) failRange('source break table shorter than source text')
      breaks = mapSourceLineBreaks(source, normalized, sourceBreaks, whiteSpace, spaceSources)
    }
  }
  const sourceOffsets = paragraph !== null
    ? markItemStarts(text, normalized, breaks, paragraph, profile.lineBreakScan)
    : EMPTY_SOURCE_OFFSETS.length === 0 ? EMPTY_SOURCE_OFFSETS : new Int32Array(0)
  if (spaceSources !== null) {
    // invariant check (guarded-fact-join): spaceSources is allocated with normalized.length, which the verifier drops across the branch join
    if (spaceSources.length !== normalized.length) failRange('space source map length mismatch')
    return segmentAtLineBreaks(normalized, spaceSources, breaks, whiteSpace, profile.lineBreakScan, profile.hangTabs, dropsBidiControl, sourceOffsets)
  }
  return segmentAtLineBreaks(normalized, null, breaks, whiteSpace, profile.lineBreakScan, profile.hangTabs, dropsBidiControl, sourceOffsets)
}

/** @ensures result.texts.length === result.flags.length && result.starts.length === result.flags.length */
export function analyzeText(
  text: string,
  profile: AnalysisProfile,
  whiteSpace: WhiteSpaceMode = 'normal',
  wordBreak: WordBreakMode = 'normal',
  // Preparation's language (getPreparationLanguage), which picks Chrome's and WebKit's
  // line tables, WebKit's quotation remap and Gecko's rule for newlines next to East
  // Asian punctuation.
  language: string | null = null,
  // The items of the rich-inline paragraph whose text this is, else null.
  paragraph: ParagraphItems | null = null,
): Effects<{ "paragraph.sourceOffsets": "any"; views: "grow"; "@state": "any" }, TextAnalysis> {
  return analyzeCore(text, profile, whiteSpace, wordBreak, language, paragraph)
}

/** @ensures result.texts.length === result.flags.length && result.starts.length === result.flags.length
 *  @ensures result.sourceOffsets.length === result.normalized.length */
export function analyzeParagraph(
  text: string,
  profile: AnalysisProfile,
  whiteSpace: WhiteSpaceMode,
  wordBreak: WordBreakMode,
  language: string | null,
  paragraph: ParagraphItems,
): Effects<{ "paragraph.sourceOffsets": "any"; views: "grow"; "@state": "any" }, ParagraphAnalysis> {
  return analyzeCore(text, profile, whiteSpace, wordBreak, language, paragraph)
}

// A paragraph's text after each item's own segment break transformation, where the engine
// transforms segment breaks in each text frame's text apart (ParagraphItems), and in
// `resultStarts` where each item starts in it.
function removeItemsSkippableSegmentBreaks(text: string, starts: Dense<number[]>, profile: AnalysisProfile, language: string | null, resultStarts: Dense<number[]>): Effects<{ "resultStarts[*]": "extend"; "@state": "any" }, string> {
  if (profile.lineBreakScan === 'webkit' || !text.includes('\n')) return text
  let result = ''
  // Where the text that isn't in `result` yet starts. Only an item that holds a line feed can
  // change, so only those are cut out and transformed, and the text between two that changed is
  // copied in one piece.
  let copied = 0
  let newline = text.indexOf('\n')
  for (let k = 0; k < starts.length; k++) {
    const start = starts[k]!
    const end = k + 1 < starts.length ? starts[k + 1]! : text.length
    resultStarts.push(result.length + start - copied)
    if (newline < 0 || newline >= end) continue
    const item = text.slice(start, end)
    const transformed = removeSkippableSegmentBreaks(item, profile, language)
    if (transformed.length !== item.length) {
      result += text.slice(copied, start) + transformed
      copied = end
    }
    newline = text.indexOf('\n', end)
  }
  return copied === 0 ? text : result + text.slice(copied)
}

// The offset in `source` that each unit of `normalized` comes from. Normalization only removes
// white space and, in the Gecko profile, a CR or FF, and in the WebKit profile a lone CR, turns a
// run of white space into one space, which comes from the run's first unit, and turns CR, CRLF
// and FF into LF, so a greedy walk aligns the two. Under the WebKit and Gecko scans no space
// comes from a CR, nor under Gecko's from an FF, one right before the white space included:
// neither is white space to that engine (moveToNextNonWhitespacePosition,
// InlineItemsBuilder.cpp:55-73; IsSpaceOrTabOrSegmentBreak, nsTextFrameUtils.cpp:51-57), so the
// run starts after it, and the box that holds the run's first character has its space, in that
// box's font and letter spacing. WebKit makes a white-space item of its text box, as wide as
// that box's space (InlineItemsBuilder.cpp:947, 963-987), and takes out only white space that
// follows other white space, an earlier box's too (Line::appendText, InlineLine.cpp:357-365);
// Gecko transforms a frame at a time from the white-space state the frame before it left, which
// a CR or FF clears (nsTextFrameUtils.cpp:286-309, 382-386). So the space after a CR that ends
// an item is the next item's, as is the line feed of a CRLF split there, and a fragment that
// ends with a space after a CR ends after that space in its item's text, and one that starts
// with such a space starts at it. To Blink a CR is white space (Character::IsCollapsibleSpace,
// platform/text/character.h:150-153), its run's first unit, and an FF is still a space in the
// Blink and WebKit profiles.
/** @ensures result.length === normalized.length */
export function alignToSource(source: string, normalized: string, scan: AnalysisProfile['lineBreakScan']): Effects<{}, Int32Array> {
  const offsets = new Int32Array(normalized.length)
  // The units no space comes from under `scan`, or -1.
  const cr = scan === 'blink' ? -1 : 0x0D
  const ff = scan === 'gecko' ? 0x0C : -1
  let i = 0
  for (let j = 0; j < normalized.length; j++) {
    const unit = normalized.charCodeAt(j)
    while (i < source.length) {
      const code = source.charCodeAt(i)
      if (code === unit || (isCollapsibleSpaceCode(code) && (unit === 0x20 ? code !== cr && code !== ff : unit === 0x0A))) break
      i++
    }
    offsets[j] = i++
    // CRLF became one LF.
    if (unit === 0x0A && source.charCodeAt(i - 1) === 0x0D && source.charCodeAt(i) === 0x0A) i++
  }
  return offsets
}

export type SegmentAlignResult = {
  readonly pos: number
  readonly start: number
  readonly end: number
  readonly units: Dense<number[]> | null
}

export function alignSegmentInSource(
  source: string,
  seg: string,
  pos: number,
  cr: number,
  ff: number,
): Effects<{}, SegmentAlignResult> {
  let srcPos = pos
  let srcStart = 0
  let lastOffset = 0
  let srcUnits: Dense<number[]> | null = null
  const segLen = seg.length
  for (let j = 0; j < segLen; j++) {
    const unit = seg.charCodeAt(j)
    while (srcPos < source.length) {
      const code = source.charCodeAt(srcPos)
      if (code === unit || (isCollapsibleSpaceCode(code) && (unit === 0x20 ? code !== cr && code !== ff : unit === 0x0A))) break
      srcPos++
    }
    const at = srcPos++
    if (unit === 0x0A && source.charCodeAt(srcPos - 1) === 0x0D && source.charCodeAt(srcPos) === 0x0A) srcPos++
    if (j === 0) {
      srcStart = at
    } else if (srcUnits !== null) {
      srcUnits.push(at)
    } else if (at !== srcStart + j) {
      const units: Dense<number[]> = []
      for (let u = 0; u < j; u++) units.push(srcStart + u)
      units.push(at)
      srcUnits = units
    }
    lastOffset = at
  }
  return { pos: srcPos, start: srcStart, end: lastOffset + 1, units: srcUnits }
}

// Marks where each item of a paragraph starts in its normalized text (ITEM_START), at the first
// unit that comes from the item or from one after it, and a break on both sides of an atomic item,
// under keep-all too: Blink breaks after an atomic inline and before one (CanBreakAfterAtomicInline
// and CanBreakAfter, line_breaker.cc:1168-1263 in core/layout/inline), WebKit finds a soft wrap
// opportunity on either side of one (InlineFormattingUtils.cpp:445-449), and Gecko records a break
// after one and breaks before one that doesn't fit (nsLineLayout.cpp:1057-1068, 1339-1340).
/** @requires normalized.length < breaks.length
 *  @ensures result.length === normalized.length */
function markItemStarts(text: string, normalized: string, breaks: Uint8Array, paragraph: ParagraphItems, scan: AnalysisProfile['lineBreakScan']): Effects<{ "paragraph.sourceOffsets": "any"; "breaks[*]": "grow"; "breaks[#]": "any" }, Int32Array> {
  const offsets = paragraph.sourceOffsets = alignToSource(text, normalized, scan)
  const { starts, atomic } = paragraph
  /** @invariant safeInteger(j) && 0 <= j && j <= normalized.length && offsets.length === normalized.length */
  for (let k = 0, j = 0; k < starts.length; k++) {
    /** @invariant safeInteger(j) && 0 <= j && j <= normalized.length && offsets.length === normalized.length */
    while (j < normalized.length && offsets[j]! < starts[k]!) j++
    if (j === normalized.length) break
    const bj = breaks[j]!
    breaks[j] = bj | ITEM_START
    if (atomic[k] && offsets[j] === starts[k]) {
      breaks[j] = bj | ITEM_START | BREAK
      breaks[j + 1] = breaks[j + 1]! | BREAK | ITEM_START
    }
  }
  return offsets
}

// Where a line may start in a paragraph's source, in WebKit: it finds breaks inside each inline
// box from that box's own text, and at a boundary between boxes from the scan over the next box's
// text with the last two characters before it as prior context (TextUtil.cpp:374-396), so a
// paragraph's breaks are each item's own scan, joined by that check (getWebKitBreakBetweenItems).
// Collapsible white space on either side of a boundary breaks there, as inside a text, but a CR,
// which is no white space to WebKit: beside one the check decides. It takes the pair of a CR and
// a character up to U+00FF from its table, which has no break for it, so at a boundary only a
// character above U+00FF right after the CR brings ICU's break, where inside a text a letter above
// U+00FF before the CR can too, before an ASCII letter. The analysis then takes a lone CR out with
// the breaks found around it (analyzeText). The source is the items' texts joined as they are, an
// atomic item as one U+FFFC, which is never scanned (removeItemsSkippableSegmentBreaks leaves
// WebKit's text alone), so a scan takes an item's own text and nothing is cut out of the source
// before the scans.
/** @ensures result.length === source.length + 1 */
function getWebKitParagraphBreaks(source: string, paragraph: ParagraphItems, preserve: boolean, keepAll: boolean, language: string | null): Effects<{ "@state": "any" }, Uint8Array> {
  const { items, starts, atomic } = paragraph
  const startsLen = starts.length
  const itemsLen = items.length
  const atomicLen = atomic.length
  const breaks = new Uint8Array(source.length + 1)
  let previous = -1
  /** @invariant safeInteger(k) && safeInteger(previous) && safeInteger(startsLen) && safeInteger(itemsLen) && safeInteger(atomicLen) && -1 <= previous && previous < k && 0 <= k && k <= startsLen && k <= itemsLen && k <= atomicLen && startsLen === starts.length && itemsLen === items.length && atomicLen === atomic.length */
  for (let k = 0; k < startsLen && k < itemsLen && k < atomicLen; k++) {
    const start = starts[k]!
    const end = k + 1 < starts.length ? starts[k + 1]! : source.length
    if (start === end) continue
    // An item of one unit, as a space between two styled words or an atomic item's U+FFFC, has
    // no break inside, and its scan marks its end only after a line or paragraph separator
    // (getWebKitLineBreaks), so only those are scanned.
    const first = source.charCodeAt(start)
    if (end - start > 1 || first === 0x2028 || first === 0x2029) {
      const itemText = items[k]!.text
      if (itemText !== undefined) {
        const itemBreaks = getWebKitLineBreaks(itemText, preserve, keepAll, language)
        for (let i = 1; i <= itemText.length; i++) breaks[start + i] = itemBreaks[i]!
      }
    }
    if (previous >= 0 && !atomic[k] && !atomic[previous]) {
      const last = source.charCodeAt(start - 1)
      const collapses = !preserve && ((first !== 0x0D && isCollapsibleSpaceCode(first)) || (last !== 0x0D && isCollapsibleSpaceCode(last)))
      const prevText = items[previous]!.text
      const currText = items[k]!.text
      if ((collapses || (prevText !== undefined && currText !== undefined && getWebKitBreakBetweenItems(prevText, currText, keepAll, language))) &&
        Number.isSafeInteger(start) && 0 <= start && start < breaks.length) {
        breaks[start] = breaks[start]! | BREAK
      }
    }
    previous = k
  }
  return breaks
}
