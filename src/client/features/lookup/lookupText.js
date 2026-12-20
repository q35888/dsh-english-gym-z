// 浮窗内划词 / Alt+单击取词、原句提取与防越界定位（纯函数模块）。
import { isEditableElement } from '#client/core/text.js'

export { isEditableElement }

const HAS_LATIN_RE = /[A-Za-z]/
const WORD_CHAR_RE = /[A-Za-z0-9'’-]/
const WORD_TOKEN_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g
const SENTENCE_SELECTORS =
  'p, li, h2, h3, .eg-rp, .eg-eg-en, .eg-fb-ref, .eg-phrase-en, .eg-coach-en, .eg-rslot-zh, .eg-rtitle, .eg-rsum'
const NON_CONTENT_SELECTORS = 'button, .eg-rslot, .eg-rexplain, .eg-lpop, .eg-rgist-btn, .eg-spk'

const ABBREV_RE = /(?:^|[\s([{"'])(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|u\.s|u\.k|inc|ltd|co|no|fig|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\.$/i

export function clampNum(n, min, max) {
  if (max < min) return min
  return Math.min(max, Math.max(min, n))
}

export function normalizePickedText(raw) {
  let text = String(raw || '')
    .replace(/[\u2018\u2019\u02bc]/g, "'")
    .replace(/[\u201c\u201d]/g, '"')
    .replace(/[\u2010-\u2015]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
  if (!text) return ''
  text = text.replace(/^["'`()[\]{}<>,.;:!?/\\|~+=_*#@$%^&\u3000-\u303f\uff00-\uffef-]+/, '')
  text = text.replace(/["'`()[\]{}<>,.;:!?/\\|~+=_*#@$%^&\u3000-\u303f\uff00-\uffef-]+$/, '')
  return text.trim()
}

export function validatePickedLookup(raw) {
  const text = normalizePickedText(raw)
  if (!text || text.length > 160 || !HAS_LATIN_RE.test(text)) return null
  const words = text.match(WORD_TOKEN_RE) || []
  if (!words.length || words.length > 10) return null
  return {
    text,
    kind: words.length > 1 || /\s/.test(text) ? 'phrase' : 'word',
  }
}

function resolveElement(node) {
  if (!node) return null
  return node.nodeType === 3 ? node.parentElement : node.nodeType === 1 ? node : null
}

export function isNodeInsideRoot(node, rootEl) {
  if (!node || !rootEl) return false
  const el = resolveElement(node)
  if (!el) return false
  return rootEl.contains(el)
}

/** 判断 Alt/Option+单击目标是否应跳过查词（输入区、查词浮层自身、普通按钮等）。 */
export function isAltClickBlocked(target, rootEl) {
  const el = resolveElement(target)
  if (!el || !rootEl || !rootEl.contains(el)) return true
  if (isEditableElement(el)) return true
  if (typeof el.closest !== 'function') return false
  if (el.closest('.eg-lpop')) return true
  // 文章标黄重点词和句子本身允许 Alt+单击查义
  if (el.closest('.eg-rword, .eg-rsent')) return false
  if (el.closest('button, a, summary, [role="tab"], .eg-spk, .eg-btn, .eg-close')) return true
  return false
}

/** 判断划词选区是否落在禁止触发查词的区域（输入区、查词浮层自身）。 */
export function isSelectionBlocked(sel, rootEl) {
  if (!sel || !rootEl) return true
  const anchorEl = resolveElement(sel.anchorNode)
  const focusEl = resolveElement(sel.focusNode)
  if (!anchorEl || !focusEl) return true
  if (!rootEl.contains(anchorEl) || !rootEl.contains(focusEl)) return true
  if (isEditableElement(anchorEl) || isEditableElement(focusEl)) return true
  if (typeof anchorEl.closest === 'function' && anchorEl.closest('.eg-lpop')) return true
  if (typeof focusEl.closest === 'function' && focusEl.closest('.eg-lpop')) return true
  return false
}

function getCaretAtPoint(doc, clientX, clientY) {
  if (!doc) return null
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, clientY)
    if (range) return { node: range.startContainer, offset: range.startOffset }
  }
  if (typeof doc.caretPositionFromPoint === 'function') {
    const pos = doc.caretPositionFromPoint(clientX, clientY)
    if (pos) return { node: pos.offsetNode, offset: pos.offset }
  }
  return null
}

function findWordSpanAtOffset(text, offset) {
  const str = String(text || '')
  if (!str) return null
  let pivot = clampNum(offset, 0, str.length)
  // 光标恰好落在词尾空格或标点上时，向左退一位容错
  if (pivot > 0 && (pivot >= str.length || !/[A-Za-z]/.test(str[pivot])) && /[A-Za-z0-9'’-]/.test(str[pivot - 1])) {
    pivot -= 1
  }
  if (pivot < 0 || pivot >= str.length || !/[A-Za-z0-9'’-]/.test(str[pivot])) return null

  let start = pivot
  let end = pivot
  while (start > 0 && WORD_CHAR_RE.test(str[start - 1])) start -= 1
  while (end < str.length && WORD_CHAR_RE.test(str[end])) end += 1

  const raw = str.slice(start, end)
  if (!HAS_LATIN_RE.test(raw)) return null
  const cleaned = normalizePickedText(raw)
  if (!cleaned || cleaned.length > 48 || /\s/.test(cleaned)) return null
  return { text: cleaned, start, end }
}

/** 从一段纯文本中按光标偏移切出当前英文句子（跳过常见缩写与小数点）。 */
export function extractSentenceFromBlock(blockText, offset) {
  const text = String(blockText || '').replace(/\s+/g, ' ').trim()
  if (!text) return ''
  const pos = clampNum(offset, 0, text.length)

  const isBoundary = (idx, dir) => {
    const ch = text[idx]
    if (ch === '\n' || ch === '!' || ch === '?' || ch === '。' || ch === '！' || ch === '？') return true
    if (ch !== '.') return false
    // 跳过小数点（如 v3.5）
    if (idx > 0 && idx + 1 < text.length && /\d/.test(text[idx - 1]) && /\d/.test(text[idx + 1])) return false
    if (dir < 0) {
      const prefix = text.slice(Math.max(0, idx - 14), idx + 1)
      if (ABBREV_RE.test(prefix)) return false
      // 句号后紧跟空格+大写或引号/结束才视作句界
      const next = text[idx + 1]
      if (next && next !== ' ' && next !== '"' && next !== "'" && next !== ')') return false
    }
    return true
  }

  let start = 0
  for (let i = Math.min(pos - 1, text.length - 1); i >= 0; i -= 1) {
    if (isBoundary(i, -1)) {
      start = i + 1
      break
    }
  }
  let end = text.length
  for (let i = Math.max(pos, 0); i < text.length; i += 1) {
    if (isBoundary(i, 1)) {
      end = i + 1
      break
    }
  }
  return text.slice(start, end).replace(/^[\s"')\]]+/, '').trim().slice(0, 360)
}

function collectCleanBlockText(blockEl) {
  let out = ''
  const walk = (node) => {
    if (!node) return
    if (node.nodeType === 3) {
      out += node.nodeValue || ''
      return
    }
    if (node.nodeType !== 1) return
    const tag = String(node.tagName || '').toUpperCase()
    if (tag === 'BR') {
      out += '\n'
      return
    }
    if (typeof node.matches === 'function' && node.matches(NON_CONTENT_SELECTORS)) return
    const children = node.childNodes || []
    for (let i = 0; i < children.length; i += 1) walk(children[i])
  }
  walk(blockEl)
  return out.replace(/\s+/g, ' ').trim()
}

function findSentenceContainer(node, rootEl) {
  const el = resolveElement(node)
  if (!el || !rootEl) return null
  if (typeof el.closest === 'function') {
    const matched = el.closest(SENTENCE_SELECTORS)
    if (matched && rootEl.contains(matched)) return matched
  }
  let cur = el
  while (cur && cur.parentElement && cur.parentElement !== rootEl) {
    cur = cur.parentElement
  }
  return cur || rootEl
}

/** 提取给定 DOM 节点及偏移所在的原句上下文，供 AI 语境解析使用。 */
export function extractSentenceAround(node, offset, rootEl) {
  if (!node || !rootEl) return ''
  const block = findSentenceContainer(node, rootEl)
  if (!block) return ''

  const cleanText = collectCleanBlockText(block)
  if (!cleanText) return ''

  // 优先用节点前后字符映射出在纯文本中的精确位置，避开句内重复词错位
  let approxOffset = 0
  if (node.nodeType === 3) {
    let prefix = ''
    let mapped = false
    const walkMap = (cur) => {
      if (mapped || !cur) return
      if (cur === node) {
        prefix += String(cur.nodeValue || '').slice(0, clampNum(offset, 0, String(cur.nodeValue || '').length))
        mapped = true
        return
      }
      if (cur.nodeType === 3) {
        prefix += cur.nodeValue || ''
        return
      }
      if (cur.nodeType !== 1) return
      if (typeof cur.matches === 'function' && cur.matches(NON_CONTENT_SELECTORS)) return
      const children = cur.childNodes || []
      for (let i = 0; i < children.length; i += 1) walkMap(children[i])
    }
    walkMap(block)
    if (mapped) {
      approxOffset = prefix.replace(/\s+/g, ' ').trim().length
      return extractSentenceFromBlock(cleanText, approxOffset)
    }
  }
  return extractSentenceFromBlock(cleanText, Math.floor(cleanText.length / 2))
}

/** 通过浏览器 caret API 在点击坐标处提取单个英文词及其屏幕矩形和原句。 */
export function extractWordAtPoint(doc, clientX, clientY, rootEl) {
  if (!doc || !rootEl) return null
  const caret = getCaretAtPoint(doc, clientX, clientY)
  if (!caret || !caret.node || caret.node.nodeType !== 3) return null
  const el = caret.node.parentElement
  if (!el || !rootEl.contains(el) || isEditableElement(el)) return null
  if (typeof el.closest === 'function' && el.closest('.eg-lpop')) return null

  const span = findWordSpanAtOffset(caret.node.nodeValue || '', caret.offset)
  if (!span) return null

  let rect = null
  try {
    const range = doc.createRange()
    range.setStart(caret.node, span.start)
    range.setEnd(caret.node, span.end)
    const r = range.getBoundingClientRect()
    if (r && (r.width > 0 || r.height > 0)) rect = r
  } catch {
    rect = null
  }
  if (!rect) return null

  return {
    text: span.text,
    kind: 'word',
    rect,
    sentence: extractSentenceAround(caret.node, span.start, rootEl),
  }
}

/** 从当前划词选区提取有效英文单词或短语（≤10 词、≤160 字）及其坐标与原句。 */
export function extractSelectionLookup(sel, rootEl) {
  if (!sel || sel.isCollapsed || !sel.rangeCount || !rootEl) return null
  if (isSelectionBlocked(sel, rootEl)) return null

  const raw = String(sel.toString() || '')
  const parsed = validatePickedLookup(raw)
  if (!parsed) return null

  let rect = null
  try {
    const range = sel.getRangeAt(0)
    const r = range.getBoundingClientRect()
    if (r && (r.width > 0 || r.height > 0)) rect = r
  } catch {
    rect = null
  }
  if (!rect) return null

  return {
    text: parsed.text,
    kind: parsed.kind,
    rect,
    sentence: extractSentenceAround(sel.anchorNode, sel.anchorOffset, rootEl),
  }
}

/** 计算 LookupPopover 相对 .eg-panel 的绝对定位坐标，保证不超出 .eg-body 可视区域。 */
export function computeLookupPosition({ anchorRect, panelRect, bodyRect, popWidth = 260, popHeight = 110 }) {
  const PAD = 8
  const GAP = 8
  const bodyLeft = bodyRect.left - panelRect.left
  const bodyTop = bodyRect.top - panelRect.top
  const bodyRight = bodyLeft + bodyRect.width
  const bodyBottom = bodyTop + bodyRect.height

  const minLeft = bodyLeft + PAD
  const maxLeft = Math.max(minLeft, bodyRight - PAD - popWidth)
  const minTop = bodyTop + PAD
  const maxTop = Math.max(minTop, bodyBottom - PAD - popHeight)

  const anchorCenterX = anchorRect.left - panelRect.left + anchorRect.width / 2
  const anchorTop = anchorRect.top - panelRect.top
  const anchorBottom = anchorRect.bottom - panelRect.top

  const left = clampNum(Math.round(anchorCenterX - popWidth / 2), minLeft, maxLeft)

  const spaceBelow = bodyBottom - PAD - (anchorBottom + GAP)
  const spaceAbove = anchorTop - GAP - (bodyTop + PAD)
  let placement = 'below'
  let rawTop = anchorBottom + GAP
  if (popHeight > spaceBelow && spaceAbove > spaceBelow) {
    placement = 'above'
    rawTop = anchorTop - GAP - popHeight
  }
  const top = clampNum(Math.round(rawTop), minTop, maxTop)
  const arrowX = clampNum(Math.round(anchorCenterX - left), 14, Math.max(14, popWidth - 14))

  return { left, top, width: popWidth, placement, arrowX }
}
