import { randomUUID } from 'node:crypto'
import { getDb, runInTransaction } from '#core/db.js'
import { HttpError } from '#core/errors.js'
import { normalize } from '#shared/text.js'
import { recordWordStudy } from '#features/activity/activityService.js'
import { readSettings } from '#features/settings/settingsRepo.js'
import { normalizeFsrsRetention, normalizeSettings } from '#features/settings/settingsService.js'
import {
  BUILTIN_BANK_ID,
  deleteWordBank,
  isBuiltinBankId,
  listWordBanks,
  loadWordBank,
  makeBankId,
  resolveActiveBank,
  resolveActiveBankMeta,
  saveWordBank,
} from './wordBanks.js'
import { parseWordBank, summarizeParse } from './wordImport.js'
import { generateWordMorpheme } from './wordMorphemeExplain.js'
import { ensureBuiltinMorphemes } from './wordMorphemes.js'
import {
  deletePendingWord,
  getAffix,
  getAllWordMemory,
  getPendingWord,
  getWordByKey,
  getWordMemory,
  getWordMorpheme,
  listGuidedWords,
  listMatchingAffixes,
  listWordFamilyByAffix,
  prunePendingWords,
  readWordBankId,
  readWordRecent,
  readWordReviewStreak,
  savePendingWord,
  saveWordMorpheme,
  summarizeBankMemoryFromDb,
  upsertWordMemory,
  writeWordBankId,
  writeWordRecent,
  writeWordReviewStreak,
} from './wordRepo.js'
import {
  applyWordReview,
  FSRS_RATING,
  inspectWordMemory,
  markWordMastered,
  normalizeRating,
  normalizeWordKey,
  pickWordSrs,
  previewWordRatings,
} from './wordSrs.js'
import { scrubExample } from './wordText.js'

const spellingKey = (en) => normalize(en).replace(/[^a-z]/g, '')
const letterCount = (en) => spellingKey(en).length

const VALID_AFFIX_KINDS = new Set(['prefix', 'root', 'suffix'])

function buildWordFamilyPayload(dir, morpheme, { bankId, excludeWord } = {}) {
  const rootPart =
    morpheme && morpheme.splittable && Array.isArray(morpheme.parts)
      ? morpheme.parts.find((p) => p && p.kind === 'root' && p.affixKey)
      : null
  if (!rootPart) return null
  const affix = getAffix(dir, { affixKey: rootPart.affixKey, affixKind: 'root' })
  const excludeKey = normalizeWordKey(excludeWord || '')
  const rows = listWordFamilyByAffix(dir, {
    affixKey: rootPart.affixKey,
    affixKind: 'root',
    bankId,
    limit: 8,
  })
  const words = rows.filter((r) => r && normalizeWordKey(r.wordKey || r.word) !== excludeKey).slice(0, 6)
  return {
    affixKey: rootPart.affixKey,
    affixKind: 'root',
    affix,
    words,
  }
}

/** Word spelling drill + word-bank management (incremental SQLite persistence). */
export function createWordService({ dir, ctx = null, conf = null, getReasoningEffort = null, prepareSpeech = null }) {
  const morphemeInflight = new Map()
  let currentQuestion = null
  let queuedWarm = null
  let background = null
  let warming = false

  // 预选和正式出题走同一套规则。预选只排除当前词，不创建题目，也不推进复习进度。
  function selectWord(bank, wordMemory, { mode, learningMode, guidedId, recent, reviewStreak, now, rng, excludeKey }) {
    const waiting = learningMode === 'progressive' && mode !== 'review'
      ? listGuidedWords(dir, bank.id, guidedId).filter(({ pending }) => !wordMemory[normalizeWordKey(pending.en)])
      : []
    const held = new Set(waiting.map(({ pending }) => normalizeWordKey(pending.en)))
    if (excludeKey) held.add(excludeKey)
    const available = held.size ? bank.entries.filter((e) => !held.has(normalizeWordKey(e.word))) : bank.entries
    let pick = pickWordSrs(available, wordMemory, { mode, recent, reviewStreak, now, rng })
    // 优先穿插两题。只剩未到期或已掌握的词时，直接回忆，不用它们填空档。
    const first = waiting[0]?.pending.en
    const recall = first && (!recent.slice(-2).includes(first) || !['new', 'review'].includes(pick.kind))
    if (recall) {
      pick = { entry: bank.entries.find((e) => e.word === first), kind: 'new', nextReviewStreak: 0 }
    }
    const studyCard = learningMode !== 'test' && pick.kind === 'new' && !recall
    return { pick, waiting, recall, first, studyCard }
  }

  function nextWord(options = {}) {
    const bank = resolveActiveBank(dir)
    if (!bank || !Array.isArray(bank.entries) || !bank.entries.length) {
      throw new HttpError(500, '词库数据缺失或为空，请检查词库文件或重新安装插件。')
    }
    const mode = options && (options.mode === 'review' || options.mode === 'new') ? options.mode : 'smart'
    const now = Date.now()
    const wordMemory = getAllWordMemory(dir)
    const wordRecent = readWordRecent(dir)
    const wordReviewStreak = readWordReviewStreak(dir)
    const srsStats = summarizeBankMemoryFromDb(dir, bank.id, now)
    // 老客户端不接收答案；学习卡只发给支持分阶段练习的新客户端。
    const settings = normalizeSettings(readSettings(dir))
    const learningMode = options?.learning === true ? settings.wordLearningMode : 'test'
    // 只复用一次随机数，不锁定词。期间有复习到期、标记掌握等变化，仍按最新候选池出题。
    const previous = currentQuestion
    const reuse = previous?.roll != null &&
      previous.bankId === bank.id && previous.mode === mode && previous.learningMode === learningMode
    const { pick, waiting, recall, first, studyCard } = selectWord(bank, wordMemory, {
      mode, learningMode, guidedId: options?.guidedId, recent: wordRecent, reviewStreak: wordReviewStreak, now,
      rng: reuse ? () => previous.roll : Math.random,
    })
    if (!pick.entry) {
      clearQuestion()
      return {
        done: true,
        reason: pick.reason || 'no_due',
        mode,
        bankSize: bank.entries.length,
        bankId: bank.id,
        bankName: bank.name,
        srsStats,
      }
    }

    const picked = pick.entry
    const id = randomUUID()
    const nextRecent = wordRecent.concat(picked.word).slice(-200)

    runInTransaction(getDb(dir), () => {
      for (const q of waiting) {
        if (recall && q.pending.en === first) deletePendingWord(dir, q.id)
        else if (!q.pending.guided) savePendingWord(dir, q.id, { ...q.pending, guided: true })
      }
      savePendingWord(dir, id, {
        ...(studyCard && learningMode === 'progressive' ? { studyCard: true } : {}),
        en: picked.word,
        zh: picked.meaning,
        pos: picked.pos || '',
        uk: picked.uk || '',
        us: picked.us || '',
        phonetic: picked.phonetic || '',
        example: picked.example || '',
        exampleZh: picked.exampleZh || '',
        bankId: bank.id,
        createdAt: new Date().toISOString(),
        hadMiss: false,
        missRecorded: false,
        studyRecorded: false,
        checked: false,
      })
      prunePendingWords(dir, 10)
      writeWordRecent(dir, nextRecent)
      writeWordReviewStreak(dir, pick.nextReviewStreak)
    })

    const mem = wordMemory[normalizeWordKey(picked.word)] || null
    const cleanLetters = spellingKey(picked.word)
    const breakdown = studyCard && settings.wordAutoExpandMorpheme ? cachedBreakdown(picked.word, bank.id) : null
    if (ctx || prepareSpeech) {
      currentQuestion = { id, bankId: bank.id, mode, learningMode, current: picked, studyCard, learning: options?.learning === true }
      setMorphemeWarmup(settings.wordAutoExpandMorpheme, bank)
      warmSpeech(settings, bank)
    }
    return {
      id,
      zh: picked.meaning,
      pos: picked.pos || '',
      letters: cleanLetters.length,
      firstLetter: cleanLetters.slice(0, 1),
      ...(options?.learning === true ? { learningMode } : {}),
      ...(recall ? { recall: true } : {}),
      ...(studyCard ? { study: {
        reference: picked.word,
        ...(breakdown ? { breakdown } : {}),
        uk: picked.uk || '', us: picked.us || '', phonetic: picked.phonetic || '',
        example: picked.example || '', exampleZh: picked.exampleZh || '',
      } } : {}),
      // 正式默写始终只拿到挖空后的例句。
      example: scrubExample(picked.word, picked.example || ''),
      bankSize: bank.entries.length,
      bankId: bank.id,
      bankName: bank.name,
      mode,
      srsStats,
      srs: {
        kind: pick.kind,
        ...inspectWordMemory(mem, now),
      },
    }
  }

  function buildCheckSrsPayload(outcome, ratingPreviews) {
    return {
      rating: outcome.rating,
      state: outcome.state,
      stability: outcome.stability,
      difficulty: outcome.difficulty,
      retrievability: outcome.retrievability,
      familiarity: outcome.familiarity,
      maxFamiliarity: outcome.maxFamiliarity,
      mastered: outcome.mastered,
      nextIntervalMs: outcome.nextIntervalMs,
      nextReviewText: outcome.nextReviewText,
      clean: outcome.clean,
      early: Boolean(outcome.early),
      canRate: Boolean(ratingPreviews),
      ratingPreviews,
    }
  }

  function checkWord({ id, answer, revealed, giveUp } = {}) {
    const pending = getPendingWord(dir, id)
    if (!pending || pending.checked || pending.guided) {
      throw new HttpError(409, '题目已过期，请点“换一个”重新开始。')
    }
    const isGiveUp = giveUp === true
    const typed = isGiveUp ? '' : spellingKey(answer || '')
    const target = spellingKey(pending.en)
    const correct = !isGiveUp && typed === target && typed.length > 0
    const now = Date.now()
    const key = normalizeWordKey(pending.en)
    const clean = correct && !pending.hadMiss && !revealed && !isGiveUp
    const settings = readSettings(dir)
    const requestRetention = normalizeFsrsRetention(settings && settings.fsrsRetention)
    const existingMem = getWordMemory(dir, key)
    const beforeMem = existingMem ? { ...existingMem } : null
    const outcome = applyWordReview(beforeMem, {
      correct,
      clean,
      rating: correct && clean ? FSRS_RATING.GOOD : FSRS_RATING.AGAIN,
      countLapse: !correct && !pending.missRecorded,
      now,
      requestRetention,
    })

    const ratingPreviews =
      correct && clean && !outcome.early && !outcome.wasMastered
        ? previewWordRatings(beforeMem, { now, requestRetention })
        : null

    runInTransaction(getDb(dir), () => {
      upsertWordMemory(dir, key, outcome.memory)
      if (!pending.studyRecorded) {
        recordWordStudy(dir, { en: pending.en, zh: pending.zh, pos: pending.pos || '', ok: correct })
      }
      if (correct) {
        if (ratingPreviews) {
          savePendingWord(dir, id, {
            ...pending,
            checked: true,
            studyRecorded: true,
            beforeMem,
            checkedAt: now,
            retention: requestRetention,
            rating: outcome.rating,
          })
        } else {
          deletePendingWord(dir, id)
        }
      } else {
        savePendingWord(dir, id, {
          ...pending,
          hadMiss: true,
          missRecorded: true,
          studyRecorded: true,
        })
      }
    })

    const activeBankId = resolveActiveBankMeta(dir).id
    const srsStats = summarizeBankMemoryFromDb(dir, activeBankId, now)

    return {
      correct,
      revealed: isGiveUp,
      reference: pending.en,
      zh: pending.zh,
      pos: pending.pos || '',
      uk: pending.uk || '',
      us: pending.us || '',
      phonetic: pending.phonetic || '',
      letters: letterCount(pending.en),
      example: pending.example || '',
      exampleZh: pending.exampleZh || '',
      srs: buildCheckSrsPayload(outcome, ratingPreviews),
      srsStats,
    }
  }

  function rateWord({ id, rating } = {}) {
    const normRating = normalizeRating(rating, 0)
    if (normRating !== FSRS_RATING.HARD && normRating !== FSRS_RATING.GOOD && normRating !== FSRS_RATING.EASY) {
      return { ok: false, status: 400, body: { error: '无效的评分档位' } }
    }
    const pending = getPendingWord(dir, id)
    if (!pending || !pending.checked) {
      return { ok: false, status: 409, body: { error: '当前题目已过期，无法调整评分' } }
    }
    const key = normalizeWordKey(pending.en)
    const now = Number.isFinite(Number(pending.checkedAt)) ? Number(pending.checkedAt) : Date.now()
    const requestRetention = normalizeFsrsRetention(
      pending.retention !== undefined ? pending.retention : readSettings(dir).fsrsRetention,
    )
    const outcome = applyWordReview(pending.beforeMem || null, {
      correct: true,
      clean: true,
      rating: normRating,
      now,
      requestRetention,
    })

    runInTransaction(getDb(dir), () => {
      upsertWordMemory(dir, key, outcome.memory)
      savePendingWord(dir, id, { ...pending, rating: normRating })
    })

    const ratingPreviews = previewWordRatings(pending.beforeMem || null, { now, requestRetention })
    const activeBankId = resolveActiveBankMeta(dir).id
    const srsStats = summarizeBankMemoryFromDb(dir, activeBankId, Date.now())

    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        srs: buildCheckSrsPayload(outcome, ratingPreviews),
        srsStats,
      },
    }
  }

  function markMastered({ id, word } = {}) {
    const pending = getPendingWord(dir, id)
    const targetWord = (pending && pending.en) || String(word || '').trim()
    if (!targetWord) {
      return { ok: false, status: 400, body: { error: '缺少单词' } }
    }
    const now = Date.now()
    const key = normalizeWordKey(targetWord)
    const nextMem = markWordMastered(getWordMemory(dir, key), now)

    runInTransaction(getDb(dir), () => {
      upsertWordMemory(dir, key, nextMem)
      if (pending) deletePendingWord(dir, id)
    })

    const activeBankId = resolveActiveBankMeta(dir).id
    const srsStats = summarizeBankMemoryFromDb(dir, activeBankId, now)
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        word: targetWord,
        srsStats,
      },
    }
  }

  function listBanks() {
    const active = resolveActiveBank(dir)
    return { active: active.id, banks: listWordBanks(dir) }
  }

  function previewImport(content) {
    return summarizeParse(parseWordBank(content))
  }

  function importBank({ name, filename, content }) {
    const parsed = parseWordBank(content)
    if (!parsed.entries.length) {
      return {
        ok: false,
        status: 400,
        body: { error: '没有识别到有效词条，请检查文件格式', report: summarizeParse(parsed) },
      }
    }
    const fallbackName = String(filename || '')
      .replace(/\.[^.]+$/, '')
      .trim()
    const bankName =
      String(name || fallbackName || '我的词库')
        .trim()
        .slice(0, 60) || '我的词库'
    const bank = {
      id: makeBankId(),
      name: bankName,
      source: String(filename || 'paste').slice(0, 200),
      createdAt: new Date().toISOString(),
      entries: parsed.entries,
    }
    runInTransaction(getDb(dir), () => {
      saveWordBank(dir, bank)
      writeWordBankId(dir, bank.id)
    })
    clearQuestion()
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        bank: { id: bank.id, name: bank.name, count: bank.entries.length },
        report: summarizeParse(parsed, 8),
      },
    }
  }

  function setActiveBank(id) {
    if (!id) return { ok: false, status: 400, body: { error: '缺少词库 id' } }
    const bank = loadWordBank(dir, id)
    if (!bank) return { ok: false, status: 404, body: { error: '词库不存在' } }
    writeWordBankId(dir, bank.id)
    if (currentQuestion?.bankId !== bank.id) clearQuestion()
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        active: bank.id,
        bank: { id: bank.id, name: bank.name, count: bank.entries.length },
      },
    }
  }

  function deleteBank(id) {
    if (!id || isBuiltinBankId(id)) return { ok: false, status: 400, body: { error: '内置词库不能删除' } }
    let activeId = readWordBankId(dir)
    const removed = deleteWordBank(dir, id)
    if (!removed) return { ok: false, status: 404, body: { error: '词库不存在' } }
    if (activeId === id) {
      clearQuestion()
      activeId = BUILTIN_BANK_ID
      writeWordBankId(dir, activeId)
    }
    return { ok: true, status: 200, body: { ok: true, active: activeId, banks: listWordBanks(dir) } }
  }

  async function loadMorpheme({ word, meaning = '', pos = '', force = false }) {
    const cleanWord = String(word || '').trim().slice(0, 64)
    const wordKey = normalizeWordKey(cleanWord)
    if (!wordKey) {
      throw new HttpError(400, '缺少单词，无法生成构词拆解。')
    }
    ensureBuiltinMorphemes(dir)
    if (!force) {
      const cached = getWordMorpheme(dir, wordKey)
      if (cached) return { morpheme: cached, cached: true }
    }

    if (!ctx) {
      throw new HttpError(503, '当前未配置可用模型，无法生成构词拆解。')
    }

    let job = morphemeInflight.get(wordKey)
    if (!job) {
      job = (async () => {
        const wordMeta = getWordByKey(dir, wordKey)
        const resolvedMeaning = String(meaning || (wordMeta && wordMeta.meaning) || '').trim()
        const resolvedPos = String(pos || (wordMeta && wordMeta.pos) || '').trim()
        const candidateAffixes = listMatchingAffixes(dir, wordKey)
        const reasoningEffort =
          typeof getReasoningEffort === 'function'
            ? getReasoningEffort()
            : normalizeSettings(readSettings(dir)).reasoningEffort
        const generated = await generateWordMorpheme(ctx, conf, {
          word: cleanWord,
          meaning: resolvedMeaning,
          pos: resolvedPos,
          candidateAffixes,
          reasoningEffort,
        })
        saveWordMorpheme(dir, generated)
        return getWordMorpheme(dir, wordKey) || generated
      })()
      morphemeInflight.set(wordKey, job)
    }

    try {
      return { morpheme: await job, cached: false }
    } finally {
      if (morphemeInflight.get(wordKey) === job) morphemeInflight.delete(wordKey)
    }
  }

  function withFamily(result, bankId) {
    return {
      ...result,
      family: buildWordFamilyPayload(dir, result.morpheme, { bankId, excludeWord: result.morpheme.wordKey }),
    }
  }

  // 学习卡可直接带上已生成的拆解。缓存故障不能让出题失败，更不能在这里等模型。
  function cachedBreakdown(word, bankId) {
    try {
      ensureBuiltinMorphemes(dir)
      const morpheme = getWordMorpheme(dir, normalizeWordKey(word))
      return morpheme ? withFamily({ morpheme, cached: true }, bankId) : null
    } catch {
      return null
    }
  }

  async function explainMorpheme(params = {}) {
    const { bankId } = params
    const activeBankId =
      typeof bankId === 'string' && bankId.trim() ? bankId.trim() : readWordBankId(dir) || BUILTIN_BANK_ID
    // 前台接手同一请求后，后台可以去准备下一词，不必等当前词生成完。
    if (background && background.key === normalizeWordKey(params.word)) background.release()
    const result = await loadMorpheme(params)
    return withFamily(result, activeBankId)
  }

  async function warmEntry(entry) {
    const key = normalizeWordKey(entry.word)
    if (morphemeInflight.has(key)) return
    const takeover = Promise.withResolvers()
    background = { key, release: takeover.resolve }
    try {
      await Promise.race([loadMorpheme(entry), takeover.promise])
    } catch {
      // 预热失败时，前台仍能按原来的方式重试。
    } finally {
      background = null
    }
  }

  function clearQuestion() {
    currentQuestion = null
    queuedWarm = null
    prepareSpeech?.(null)
  }

  // 两个后台任务谁先就绪谁预选，另一方复用。正式出题只复用随机数，不承诺命中。
  function previewNext(question, activeBank) {
    if (question !== currentQuestion || readWordBankId(dir) !== question.bankId) return null
    if (question.preview !== undefined) return question.preview
    const bank = activeBank || loadWordBank(dir, question.bankId)
    if (!bank) return null
    const { id, current, mode, learningMode } = question
    const excludeKey = normalizeWordKey(current.word)
    question.roll = Math.random()
    const { pick, studyCard } = selectWord(bank, getAllWordMemory(dir), {
      mode, learningMode, guidedId: id, excludeKey, rng: () => question.roll,
      recent: readWordRecent(dir), reviewStreak: readWordReviewStreak(dir), now: Date.now(),
    })
    question.preview = pick.entry && normalizeWordKey(pick.entry.word) !== excludeKey && ['new', 'review'].includes(pick.kind)
      ? { entry: pick.entry, studyCard }
      : null
    return question.preview
  }

  function warmSpeech(settings, bank) {
    if (!prepareSpeech) return
    const question = currentQuestion
    if (!question?.learning || !settings.ttsEnabled || (settings.ttsAutoWord === 'off' && !settings.ttsOnCorrect)) {
      return prepareSpeech(null)
    }
    prepareSpeech({
      settings, entry: question.current, studyCard: question.studyCard,
      next: () => previewNext(question, bank),
    })
  }

  function onSettingsChange(prev, settings) {
    if (!currentQuestion) return
    if (prev.wordLearningMode !== settings.wordLearningMode) return clearQuestion()
    if (prev.wordAutoExpandMorpheme !== settings.wordAutoExpandMorpheme) {
      setMorphemeWarmup(settings.wordAutoExpandMorpheme)
    }
    const speechKeys = ['ttsEnabled', 'ttsAccent', 'ttsRate', 'ttsAutoWord', 'ttsWordContent', 'ttsOnCorrect']
    if (speechKeys.some((key) => prev[key] !== settings[key])) warmSpeech(settings)
  }

  function stillCurrent(question) {
    if (currentQuestion !== question || readWordBankId(dir) !== question.bankId) return false
    const settings = normalizeSettings(readSettings(dir))
    return settings.wordAutoExpandMorpheme && (!question.learning || settings.wordLearningMode === question.learningMode)
  }

  // 中途开启沿用当前题号。关闭时让旧任务失效，已发出的请求只能写入自己的词条。
  function setMorphemeWarmup(enabled, activeBank) {
    if (!currentQuestion) return
    queuedWarm = ctx && enabled ? { question: currentQuestion, activeBank } : null
    if (!queuedWarm || warming) return
    warming = true
    setImmediate(async () => {
      try {
        while (queuedWarm) {
          const { question, activeBank } = queuedWarm
          queuedWarm = null
          if (!stillCurrent(question)) continue
          const { id, current } = question
          const item = getPendingWord(dir, id)
          if (item && !item.checked && !item.guided) await warmEntry(current)
          if (!stillCurrent(question)) continue
          const next = previewNext(question, activeBank)
          if (next) await warmEntry(next.entry)
        }
      } catch {
        // 预热失败不影响答题，展开时可重新获取。
      } finally {
        warming = false
      }
    })
  }

  function getAffixFamily({ affixKey, affixKind = 'root', bankId = '', excludeWord = '', limit = 30 } = {}) {
    const key = String(affixKey || '').trim().toLowerCase()
    const kind = String(affixKind || 'root').trim().toLowerCase()
    if (!key || !VALID_AFFIX_KINDS.has(kind)) {
      throw new HttpError(400, '无效的词缀参数。')
    }
    ensureBuiltinMorphemes(dir)
    const activeBankId = typeof bankId === 'string' ? bankId.trim() : ''
    const excludeKey = normalizeWordKey(excludeWord || '')
    const cap = Math.max(1, Math.min(100, Math.trunc(Number(limit) || 30)))
    const rows = listWordFamilyByAffix(dir, {
      affixKey: key,
      affixKind: kind,
      bankId: activeBankId,
      limit: excludeKey ? cap + 1 : cap,
    })
    const words = excludeKey
      ? rows.filter((r) => r && normalizeWordKey(r.wordKey || r.word) !== excludeKey).slice(0, cap)
      : rows.slice(0, cap)
    return {
      affix: getAffix(dir, { affixKey: key, affixKind: kind }),
      words,
    }
  }

  return {
    nextWord,
    checkWord,
    rateWord,
    markMastered,
    listBanks,
    previewImport,
    importBank,
    setActiveBank,
    deleteBank,
    setMorphemeWarmup,
    onSettingsChange,
    clearQuestion,
    explainMorpheme,
    getAffixFamily,
  }
}
