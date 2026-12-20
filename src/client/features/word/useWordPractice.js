import { useCallback, useEffect, useRef, useState } from 'react'
import { wordOpeningContent } from '#shared/wordSpeech.js'
import { api } from '#client/core/api.js'
import { useIsoLayoutEffect } from '#client/core/hooks.js'
import { isEditableElement } from '#client/core/text.js'
import { shallowEqual, store, useSharedSelector } from '#client/core/store.js'
import { playTts, prefetchWordSentence, stopTts } from '#client/core/tts.js'
import { popElement } from '#client/components/motion.js'
import { canAdvance, guidedLetters, nextEditable, spellingLetters } from './wordLesson.js'
import { focusWordInput } from './wordFocus.js'
import { playWordAnswer, wordListenTarget } from './wordSpeech.js'
import { shortBankName } from './wordSrsFormat.js'

const PHONETIC_NEXT = {
  ipa: 'both',
  both: 'respelling',
  respelling: 'ipa',
}

const cachedWord = {
  item: null,
  lesson: null,
  cells: [],
  res: null,
  revealed: false,
  revealedEver: false,
  mode: 'smart',
  srsStats: null,
  bankRev: 0,
}

let lastConsumedWordReqTick = 0

export function useWordPractice({ open = true, bankRev = 0 } = {}) {
  const {
    wordModeRequest,
    statsWordSrs,
    statsWordBankName,
    firstLetterHint,
    phoneticMode,
    wordBankRev,
    ttsEnabled,
    ttsAutoWord,
    ttsWordContent,
    ttsReady,
    ttsOnCorrect,
    ttsAccent,
    ttsRate,
  } = useSharedSelector(
    (s) => ({
      wordModeRequest: s.wordModeRequest,
      statsWordSrs: s.stats && s.stats.wordSrs,
      statsWordBankName: s.stats && s.stats.wordBank && s.stats.wordBank.name,
      firstLetterHint: Boolean(s.settings && s.settings.wordFirstLetterHint),
      phoneticMode: (s.settings && s.settings.phoneticMode) || 'ipa',
      wordBankRev: s.wordBankRev || 0,
      ttsEnabled: !(s.settings && s.settings.ttsEnabled === false),
      ttsAutoWord: (s.settings && s.settings.ttsAutoWord) || 'after',
      ttsWordContent: s.settings.ttsWordContent || 'word',
      ttsReady: s.ttsReady,
      ttsOnCorrect: s.settings.ttsOnCorrect,
      ttsAccent: s.settings.ttsAccent,
      ttsRate: s.settings.ttsRate,
    }),
    shallowEqual,
  )
  const effectiveBankRev = bankRev || wordBankRev
  const [item, setItem] = useState(() => cachedWord.item)
  const [lesson, setLesson] = useState(() => cachedWord.lesson)
  const card = lesson?.phase === 'card'
  const guide = lesson?.phase === 'guide'
  const primaryRef = useRef(null)
  const [cells, setCells] = useState(() => cachedWord.cells)
  const [res, setRes] = useState(() => cachedWord.res)
  const [revealed, setRevealed] = useState(() => cachedWord.revealed)
  const [busy, setBusy] = useState(false)
  const [rateBusy, setRateBusy] = useState(false)
  const [error, setError] = useState('')
  const [mode, setMode] = useState(() => cachedWord.mode)
  const [srsStats, setSrsStats] = useState(() => cachedWord.srsStats)
  const refs = useRef([])
  const reqGenRef = useRef(0)
  const abortRef = useRef(null)
  const revealedEverRef = useRef(cachedWord.revealedEver)
  const lastAutoBeforeIdRef = useRef(cachedWord.item?.id || '')
  const speechRound = useRef(0)
  const cancelPrefetch = useRef(null)
  const cancelSpeech = useCallback(() => {
    speechRound.current += 1
    stopTts()
  }, [])
  const leaveWord = useCallback(() => {
    cancelSpeech()
    cancelPrefetch.current?.()
  }, [cancelSpeech])
  // 切页和收起时，面板负责停音；已发出的判题请求即使迟到也不得重启播放。
  useIsoLayoutEffect(() => () => { speechRound.current += 1 }, [open])
  const speakAnswer = useCallback((id, result, revealed, round) => {
    const current = () => store.open && round === speechRound.current
    if (!current() || !store.ttsReady) return
    stopTts()
    void playWordAnswer(id, result, revealed, store.settings, playTts, current)
  }, [])
  const modeRef = useRef(mode)
  modeRef.current = mode
  const cellsRef = useRef(cells)
  cellsRef.current = cells

  useEffect(() => {
    return () => {
      if (abortRef.current) abortRef.current.abort()
    }
  }, [])

  useEffect(() => {
    cachedWord.item = item
    cachedWord.lesson = lesson
    cachedWord.cells = cells
    cachedWord.res = res
    cachedWord.revealed = revealed
    cachedWord.revealedEver = revealedEverRef.current
    cachedWord.mode = mode
    cachedWord.srsStats = srsStats
  }, [item, lesson, cells, res, revealed, mode, srsStats])

  const load = useCallback(async (requestedMode, guidedId) => {
    // 在取下一题之前同步停播，不等网络往返。
    leaveWord()
    const gen = ++reqGenRef.current
    if (abortRef.current) abortRef.current.abort()
    const ac = new AbortController()
    abortRef.current = ac
    const targetMode =
      requestedMode === 'review' || requestedMode === 'new' || requestedMode === 'smart'
        ? requestedMode
        : modeRef.current
    setBusy(true)
    setRateBusy(false)
    setError('')
    try {
      const data = await api('/word/next', {
        method: 'POST',
        body: JSON.stringify({ mode: targetMode, learning: true, guidedId }),
        signal: ac.signal,
      })
      if (gen !== reqGenRef.current || ac.signal.aborted) return
      if (data.srsStats) {
        setSrsStats(data.srsStats)
        store.setWordSrs(data.srsStats)
      }
      setRes(null)
      setRevealed(false)
      revealedEverRef.current = false
      setLesson(data.study ? { phase: 'card', info: data.study } : null)
      setItem(data)
      if (data.done) {
        setCells([])
      } else {
        setCells(new Array(Math.max(0, data.letters || 0)).fill(''))
      }
    } catch (e) {
      if (gen !== reqGenRef.current || ac.signal.aborted || (e && e.name === 'AbortError')) return
      setError(e.message || '出题失败')
    } finally {
      if (gen === reqGenRef.current) {
        abortRef.current = null
        setBusy(false)
      }
    }
  }, [leaveWord])

  useEffect(() => {
    const req = wordModeRequest
    if (req && req.tick && req.tick !== lastConsumedWordReqTick) {
      lastConsumedWordReqTick = req.tick
      cachedWord.bankRev = effectiveBankRev
      const nextMode = req.mode || 'review'
      setMode(nextMode)
      modeRef.current = nextMode
      load(nextMode)
      return
    }
    if (effectiveBankRev !== cachedWord.bankRev) {
      cachedWord.bankRev = effectiveBankRev
      setItem(null)
      setLesson(null)
      setRes(null)
      load(modeRef.current)
      return
    }
    if (!cachedWord.item) load(modeRef.current)
  }, [wordModeRequest, effectiveBankRev, load])

  const rate = useCallback(
    async (rating) => {
      if (!item || item.done || !res || !res.correct || !res.srs || !res.srs.canRate || busy || rateBusy) return
      if (res.srs.rating === rating) return
      const gen = reqGenRef.current
      const targetId = item.id
      setRateBusy(true)
      setError('')
      try {
        const r = await api('/word/rate', {
          method: 'POST',
          body: JSON.stringify({ id: targetId, rating }),
        })
        if (gen !== reqGenRef.current) return
        if (r && r.srs) {
          setRes((prev) => (prev ? { ...prev, srs: r.srs } : prev))
        }
        if (r && r.srsStats) setSrsStats(r.srsStats)
        if (r && r.summary) store.setStats(r.summary)
        else if (r && r.srsStats) store.setWordSrs(r.srsStats)
      } catch (e) {
        if (gen !== reqGenRef.current) return
        setError(e.message || '调整评分失败')
      } finally {
        if (gen === reqGenRef.current) setRateBusy(false)
      }
    },
    [item, res, busy, rateBusy],
  )

  const retry = useCallback(() => {
    if (!item || busy) return
    cancelSpeech()
    setRes(null)
    setError('')
    setRevealed(false)
    // 已记过一次遗忘。重新学习只辅助这道题，不为同一词再排一次新题。
    if (res?.reference && item.learningMode && item.learningMode !== 'test') {
      setLesson({ phase: 'card', info: res, retry: true })
    }
    setCells(new Array(Math.max(0, item.letters || 0)).fill(''))
  }, [item, busy, cancelSpeech, res])

  const beginSpelling = useCallback((skipGuide = false) => {
    if (busy || !lesson) return
    cancelSpeech()
    setError('')
    if (!skipGuide && item.learningMode === 'progressive') {
      const given = guidedLetters(lesson.info.reference)
      setLesson({ ...lesson, phase: 'guide', given, hints: [] })
      setCells(given)
    } else {
      setLesson(null)
      setCells(Array(item.letters).fill(''))
    }
  }, [busy, lesson, item, cancelSpeech])

  const restudy = () => {
    if (!guide || busy) return
    cancelSpeech()
    setError('')
    setLesson({ ...lesson, phase: 'card' })
  }

  const hint = () => {
    if (!guide || busy) return
    const target = spellingLetters(lesson.info.reference)
    const missing = cells.findIndex((ch, i) => ch.toLowerCase() !== target[i] && !lesson.hints[i])
    const i = missing >= 0 ? missing : cells.findIndex((ch, j) => ch.toLowerCase() !== target[j])
    if (i < 0) return
    const hints = lesson.hints.slice()
    hints[i] = target[i]
    const next = cells.slice()
    next[i] = ''
    setCells(next)
    setLesson({ ...lesson, hints })
    setError('')
    refs.current[i]?.focus()
  }

  const activeItemId = item && !item.done ? item.id : ''
  const disclosed = card ? lesson.info : res && (res.correct || revealed) ? res : null
  const listenTarget = wordListenTarget(activeItemId, disclosed, ttsWordContent)
  const answered = Boolean(res)
  const cellCount = cells.length

  useIsoLayoutEffect(() => {
    if (!open || busy || (!item?.done && (!activeItemId || cellCount <= 0))) return undefined
    const ae = typeof document !== 'undefined' ? document.activeElement : null
    if (
      ae &&
      ae !== document.body &&
      ae !== document.documentElement &&
      (!ae.closest || !ae.closest('.eg-panel, .eg-pill-main'))
    ) {
      return undefined
    }
    if (card || answered || item?.done) {
      primaryRef.current?.focus({ preventScroll: true })
      return
    }
    let cancelled = false
    let raf = 0
    if (!focusWordInput(refs.current, cellsRef.current) && typeof requestAnimationFrame === 'function') {
      raf = requestAnimationFrame(() => {
        raf = 0
        if (!cancelled) focusWordInput(refs.current, cellsRef.current)
      })
    }
    return () => {
      cancelled = true
      if (raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
    }
  }, [open, activeItemId, item?.done, answered, busy, cellCount, card, guide])

  const autoSentence = ttsOnCorrect || (ttsAutoWord === 'after' && ttsWordContent === 'sentence')
  const prepareId = open && ttsReady && ttsEnabled && autoSentence && item?.example?.trim() ? activeItemId : ''
  // 预取跟随题号和声音设置，不跟随 busy、判题结果。快答时播放器仍在等同一份音频。
  useIsoLayoutEffect(() => {
    if (!prepareId || res?.correct || abortRef.current) return
    const cancel = prefetchWordSentence(prepareId, ttsAccent, ttsRate)
    cancelPrefetch.current = cancel
    return cancel
  }, [prepareId, ttsAccent, ttsRate])

  // 只对真正的新题触发听写，缓存恢复或重新评分都不补播。
  useEffect(() => {
    const content = wordOpeningContent(ttsAutoWord, ttsWordContent, card)
    if (!open || !ttsReady || !ttsEnabled || !content) return
    if (!activeItemId || answered || busy || abortRef.current) return
    if (lastAutoBeforeIdRef.current === activeItemId) return
    lastAutoBeforeIdRef.current = activeItemId
    playTts({ ...wordListenTarget(activeItemId, card ? lesson.info : null, content), toggle: false })
  }, [open, ttsReady, ttsEnabled, ttsAutoWord, ttsWordContent, activeItemId, answered, busy, card, lesson])

  useEffect(() => {
    if (!open || !ttsEnabled || !activeItemId || busy) return undefined
    const onSpeakShortcut = (e) => {
      if (e.isComposing || e.keyCode === 229 || e.ctrlKey || e.metaKey || !e.altKey) return
      if (e.code !== 'KeyS' || e.repeat || abortRef.current) return
      e.preventDefault()
      playTts(wordListenTarget(activeItemId, disclosed, ttsWordContent))
    }
    window.addEventListener('keydown', onSpeakShortcut)
    return () => window.removeEventListener('keydown', onSpeakShortcut)
  }, [open, ttsEnabled, activeItemId, busy, disclosed, ttsWordContent])

  // 主按钮用原生回车，只有焦点落在非交互区域时才代为触发，防止一次前进两步。
  useEffect(() => {
    if (!open || (!res && !card && !item?.done)) return undefined
    const onKeyDown = (e) => {
      if (busy || rateBusy) return
      if (!canAdvance(e)) {
        if (e.key === 'Enter' && e.target === primaryRef.current) e.preventDefault()
        return
      }
      const el = e.target
      if (e.key === 'Enter') {
        if (isEditableElement(el) || (el && el.closest && el.closest('button, a'))) return
        e.preventDefault()
        primaryRef.current?.click()
        return
      }
      if (res?.correct && res.srs && res.srs.canRate && (e.key === '1' || e.key === '2' || e.key === '3')) {
        if (isEditableElement(el)) return
        e.preventDefault()
        rate(e.key === '1' ? 2 : e.key === '2' ? 3 : 4)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, res, card, item?.done, busy, rateBusy, rate])

  const switchMode = useCallback(
    (nextMode) => {
      if (busy || nextMode === modeRef.current) return
      setMode(nextMode)
      modeRef.current = nextMode
      load(nextMode)
    },
    [busy, load],
  )

  const submit = useCallback(async () => {
    if (!item || item.done || busy || rateBusy || res || card) return
    if (guide) {
      // 补空仅在客户端核对，绝不调用记录成绩的 /word/check。
      const target = spellingLetters(lesson.info.reference)
      const next = cells.map((ch, i) => ch.toLowerCase() === target[i] ? ch : '')
      if (next.includes('')) {
        setCells(next)
        setError('再试试空出的字母')
        focusWordInput(refs.current, next)
        return
      }
      if (lesson.retry) beginSpelling(true)
      else load(modeRef.current, item.id)
      return
    }
    if (cells.some((c) => !c)) return
    const gen = reqGenRef.current
    cancelSpeech()
    const round = speechRound.current
    setBusy(true)
    setRateBusy(false)
    setError('')
    setRevealed(false)
    try {
      const r = await api('/word/check', {
        method: 'POST',
        body: JSON.stringify({
          id: item.id,
          answer: cells.join(''),
          revealed: revealedEverRef.current,
        }),
      })
      if (gen !== reqGenRef.current) return
      setRes(r)
      if (r.correct && store.open && round === speechRound.current) {
        store.celebrate()
        speakAnswer(item.id, r, false, round)
      }
      if (r.srsStats) setSrsStats(r.srsStats)
      if (r.summary) store.setStats(r.summary)
      else if (r.srsStats) store.setWordSrs(r.srsStats)
    } catch (e) {
      if (gen !== reqGenRef.current) return
      setError(e.message || '判分失败')
    } finally {
      if (gen === reqGenRef.current) setBusy(false)
    }
  }, [item, cells, busy, rateBusy, res, cancelSpeech, speakAnswer, card, guide, lesson, beginSpelling, load])

  const markMastered = useCallback(async () => {
    if (!item || item.done || busy || rateBusy) return
    leaveWord()
    const gen = ++reqGenRef.current
    setBusy(true)
    setRateBusy(false)
    setError('')
    try {
      const r = await api('/word/master', {
        method: 'POST',
        body: JSON.stringify({ id: item.id, word: (res && res.reference) || '' }),
      })
      if (gen !== reqGenRef.current) return
      if (r.srsStats) setSrsStats(r.srsStats)
      if (r.summary) store.setStats(r.summary)
      else if (r.srsStats) store.setWordSrs(r.srsStats)
      setBusy(false)
      load(modeRef.current)
    } catch (e) {
      if (gen !== reqGenRef.current) return
      setError(e.message || '操作失败')
      setBusy(false)
    }
  }, [item, res, busy, rateBusy, load, leaveWord])

  const revealAnswer = useCallback(async () => {
    if (!item || item.done || busy || rateBusy || res) return
    const gen = reqGenRef.current
    cancelSpeech()
    const round = speechRound.current
    setBusy(true)
    setRateBusy(false)
    setError('')
    try {
      const r = await api('/word/check', {
        method: 'POST',
        body: JSON.stringify({
          id: item.id,
          answer: '',
          revealed: true,
          giveUp: true,
        }),
      })
      if (gen !== reqGenRef.current) return
      revealedEverRef.current = true
      setRevealed(true)
      setCells(new Array(Math.max(0, item.letters || 0)).fill(''))
      setRes(r)
      speakAnswer(item.id, r, true, round)
      if (r.srsStats) setSrsStats(r.srsStats)
      if (r.summary) store.setStats(r.summary)
      else if (r.srsStats) store.setWordSrs(r.srsStats)
    } catch (e) {
      if (gen !== reqGenRef.current) return
      setError(e.message || '查看答案失败')
    } finally {
      if (gen === reqGenRef.current) setBusy(false)
    }
  }, [item, busy, rateBusy, res, cancelSpeech, speakAnswer])

  const toggleReveal = useCallback(() => {
    if (revealed) cancelSpeech()
    else if (!revealedEverRef.current) {
      revealedEverRef.current = true
      speakAnswer(item.id, res, true, speechRound.current)
    }
    setRevealed(!revealed)
  }, [revealed, item, res, cancelSpeech, speakAnswer])

  const step = (i, direction) => guide ? nextEditable(lesson.given, i, direction) : i + direction
  const setCell = (i, v) => {
    if (guide && lesson.given[i]) return
    const ch = String(v || '').replace(/[^a-zA-Z]/g, '').slice(-1)
    if (guide) setError('')
    setCells((prev) => {
      const next = prev.slice()
      next[i] = ch
      return next
    })
    if (ch) {
      popElement(refs.current[i], 'is-pop', 180)
      refs.current[step(i, 1)]?.focus()
    }
  }

  // 支持整词粘贴：按序填入非固定格并聚焦到下一空格或末位。
  const pasteCells = (startIndex, rawText) => {
    const letters = String(rawText || '').replace(/[^a-zA-Z]/g, '')
    if (!letters) return
    if (guide) setError('')
    const current = cellsRef.current
    const next = current.slice()
    let cursor = startIndex
    let lastIdx = startIndex
    let li = 0
    while (cursor < next.length && li < letters.length) {
      if (guide && lesson.given[cursor]) {
        // 粘贴整词遇到引导固定字母且字符匹配时同步前进，避免后续字母右移错位。
        if (letters[li].toLowerCase() === String(lesson.given[cursor]).toLowerCase()) {
          li += 1
        }
        cursor += 1
        continue
      }
      next[cursor] = letters[li++]
      lastIdx = cursor
      cursor += 1
    }
    setCells(next)
    let focusIdx = lastIdx
    for (let j = cursor; j < next.length; j += 1) {
      if (!(guide && lesson.given[j])) {
        focusIdx = j
        break
      }
    }
    refs.current[focusIdx]?.focus()
  }

  const onKey = (i, e) => {
    if (e.isComposing || e.nativeEvent?.isComposing || e.keyCode === 229) return
    if (e.key === 'Enter') {
      const advance = canAdvance(e)
      e.preventDefault()
      if (!advance || busy) return
      if (guide && cells.includes('')) hint()
      else submit()
    } else if (e.key === 'Backspace' && !cells[i]) {
      e.preventDefault()
      const prev = step(i, -1)
      if (prev < 0) return
      setCells((old) => {
        const next = old.slice()
        next[prev] = ''
        return next
      })
      refs.current[prev]?.focus()
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault()
      refs.current[step(i, e.key === 'ArrowLeft' ? -1 : 1)]?.focus()
    }
  }

  const cyclePhoneticMode = useCallback(() => {
    const next = PHONETIC_NEXT[phoneticMode] || 'both'
    store.setSettings({ phoneticMode: next })
    api('/settings', {
      method: 'POST',
      body: JSON.stringify({ phoneticMode: next }),
    }).catch(() => {})
  }, [phoneticMode])

  const liveStats = statsWordSrs || srsStats || null
  const dueCount = liveStats ? Number(liveStats.due) || 0 : 0
  const learningCount = liveStats ? Number(liveStats.learning) || 0 : 0
  const masteredCount = liveStats ? Number(liveStats.mastered) || 0 : 0
  const bankLabel = shortBankName((item && item.bankName) || statsWordBankName || '')

  return {
    item,
    lesson,
    primaryRef,
    beginSpelling,
    restudy,
    hint,
    cells,
    res,
    revealed,
    busy,
    rateBusy,
    error,
    mode,
    refs,
    liveStats,
    firstLetterHint,
    listenTarget,
    listenSentence: ttsWordContent === 'sentence' && (!disclosed || Boolean(disclosed.example?.trim())),
    phoneticMode,
    dueCount,
    learningCount,
    masteredCount,
    bankLabel,
    load,
    rate,
    cyclePhoneticMode,
    switchMode,
    submit,
    revealAnswer,
    markMastered,
    retry,
    toggleReveal,
    setCell,
    pasteCells,
    onKey,
  }
}
