import { getDb } from '#core/db.js'
import { readJson } from '#core/store.js'
import {
  countBuiltinWordBanks,
  deleteCustomWordBank,
  getBuiltinLexiconVersion,
  getWordBankMeta,
  listAllWordBanks,
  loadCustomWordBank,
  loadWordBankFromDb,
  readWordBankId,
  saveCustomWordBank,
  syncBuiltinWordBanks,
} from './wordRepo.js'
import { normalizePhonetic } from './wordText.js'
import { ensureBuiltinMorphemes } from './wordMorphemes.js'

export const BUILTIN_BANK_ID = 'builtin'
export const BUILTIN_LEXICON_VERSION = 1

const BUILTIN_FILES = [
  { id: BUILTIN_BANK_ID, name: '内置 · CET4', file: './data/cet4.json' },
  { id: 'builtin-cet6', name: '内置 · 英语六级', file: './data/cet6.json' },
  { id: 'builtin-ielts', name: '内置 · 雅思', file: './data/ielts.json' },
  { id: 'builtin-toefl', name: '内置 · 托福', file: './data/toefl.json' },
]

const builtinSourceCache = new Map()
const builtinBankCache = new WeakMap()

function normalizeEntry(row) {
  if (!row || typeof row !== 'object') return null
  const word = String(row.word || '').trim()
  const meaning = String(row.meaning || '').trim()
  if (!word || !meaning) return null
  return {
    word,
    meaning,
    pos: String(row.pos || '').trim(),
    uk: normalizePhonetic(row.uk ?? row.ukphone ?? row.phoneticUk ?? row.phonetic_uk ?? ''),
    us: normalizePhonetic(row.us ?? row.usphone ?? row.phoneticUs ?? row.phonetic_us ?? ''),
    phonetic: normalizePhonetic(row.phonetic ?? row.ipa ?? ''),
    example: String(row.example || '').trim(),
    exampleZh: String(row.exampleZh || row.example_zh || '').trim(),
  }
}

function loadBuiltinSource(meta) {
  const cached = builtinSourceCache.get(meta.id)
  if (cached) return cached
  const data = readJson(new URL(meta.file, import.meta.url), null)
  const rows = data && Array.isArray(data.entries) ? data.entries : []
  const bank = {
    id: meta.id,
    name: (data && typeof data.name === 'string' && data.name) || meta.name,
    source: (data && typeof data.source === 'string' && data.source) || 'builtin',
    entries: rows.map(normalizeEntry).filter(Boolean),
  }
  builtinSourceCache.set(meta.id, bank)
  return bank
}

function loadAllBuiltinSources() {
  return BUILTIN_FILES.map((meta) => loadBuiltinSource(meta))
}

export function ensureBuiltinWordBanks(dir) {
  const db = getDb(dir)
  const version = getBuiltinLexiconVersion(dir)
  if (version !== BUILTIN_LEXICON_VERSION || countBuiltinWordBanks(dir) < BUILTIN_FILES.length) {
    builtinBankCache.delete(db)
    syncBuiltinWordBanks(dir, loadAllBuiltinSources(), BUILTIN_LEXICON_VERSION)
  }
  try {
    ensureBuiltinMorphemes(dir)
  } catch (error) {
    // A morpheme sync failure must not break the word-bank view; the next
    // call retries because builtin_morphemes_version is only set on success.
    console.warn('[english-gym] morpheme sync skipped:', error && error.message)
  }
  return db
}

function getBuiltinMeta(id) {
  return BUILTIN_FILES.find((meta) => meta.id === id)
}

export function isBuiltinBankId(id) {
  return Boolean(getBuiltinMeta(id))
}

export function isValidBankId(id) {
  return typeof id === 'string' && /^wb-[a-z0-9-]{4,64}$/.test(id)
}

export function listWordBanks(dir) {
  ensureBuiltinWordBanks(dir)
  return listAllWordBanks(dir)
}

export function loadWordBank(dir, id) {
  const targetId = id || BUILTIN_BANK_ID
  if (isBuiltinBankId(targetId)) {
    const db = ensureBuiltinWordBanks(dir)
    const cached = builtinBankCache.get(db)
    if (cached && cached.version === BUILTIN_LEXICON_VERSION) {
      const hit = cached.banks.get(targetId)
      if (hit) return hit
    }
    const bank = loadWordBankFromDb(dir, targetId)
    if (bank && Array.isArray(bank.entries)) {
      let entry = builtinBankCache.get(db)
      if (!entry || entry.version !== BUILTIN_LEXICON_VERSION) {
        entry = { version: BUILTIN_LEXICON_VERSION, banks: new Map() }
        builtinBankCache.set(db, entry)
      }
      entry.banks.set(targetId, bank)
      return bank
    }
    return loadBuiltinSource(getBuiltinMeta(targetId))
  }
  if (!isValidBankId(targetId)) return null
  const data = loadCustomWordBank(dir, targetId)
  if (!data || !Array.isArray(data.entries)) return null
  return {
    id: data.id,
    name: data.name || '未命名词库',
    entries: data.entries.map(normalizeEntry).filter(Boolean),
  }
}

export function saveWordBank(dir, bank) {
  const payload = {
    id: bank.id,
    name: bank.name,
    source: bank.source || 'import',
    createdAt: bank.createdAt || new Date().toISOString(),
    entries: (Array.isArray(bank.entries) ? bank.entries : []).map(normalizeEntry).filter(Boolean),
  }
  saveCustomWordBank(dir, payload)
  return payload
}

export function deleteWordBank(dir, id) {
  if (isBuiltinBankId(id) || !isValidBankId(id)) return false
  return deleteCustomWordBank(dir, id)
}

/** The active bank, falling back to the built-in bank when it vanished. */
export function resolveActiveBank(dir, bankIdOrState) {
  const bankId =
    typeof bankIdOrState === 'string'
      ? bankIdOrState
      : bankIdOrState && typeof bankIdOrState === 'object'
        ? bankIdOrState.wordBankId
        : readWordBankId(dir)
  const bank = loadWordBank(dir, bankId)
  if (bank) return bank
  return loadWordBank(dir, BUILTIN_BANK_ID)
}

/** 仅读取当前激活词库的轻量元数据（不加载词条列表），供 /state 等高频接口使用。 */
export function resolveActiveBankMeta(dir, bankIdOrState) {
  const bankId =
    typeof bankIdOrState === 'string'
      ? bankIdOrState
      : bankIdOrState && typeof bankIdOrState === 'object'
        ? bankIdOrState.wordBankId
        : readWordBankId(dir)
  const targetId = bankId || BUILTIN_BANK_ID
  if (isBuiltinBankId(targetId)) {
    ensureBuiltinWordBanks(dir)
    const meta = getWordBankMeta(dir, targetId)
    if (meta) return meta
  } else if (isValidBankId(targetId)) {
    const meta = getWordBankMeta(dir, targetId)
    if (meta) return meta
  }
  ensureBuiltinWordBanks(dir)
  return getWordBankMeta(dir, BUILTIN_BANK_ID) || {
    id: BUILTIN_BANK_ID,
    name: '单词',
    count: 0,
    source: 'builtin',
    createdAt: null,
    builtin: true,
  }
}

export function makeBankId() {
  return `wb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
