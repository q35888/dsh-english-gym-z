import {
  deleteWordBankFromDb,
  getDb,
  getMeta,
  safeJsonParse,
  syncBuiltinWordBanksToDb,
  upsertMeta,
  writeAffixToDb,
  writeWordBankToDb,
  writeWordMorphemeToDb,
} from '#core/db.js'

export function readWordBankId(dir) {
  const raw = getMeta(getDb(dir), 'word_bank_id', 'builtin')
  return typeof raw === 'string' && raw ? raw : 'builtin'
}

export function writeWordBankId(dir, bankId) {
  upsertMeta(getDb(dir), 'word_bank_id', typeof bankId === 'string' && bankId ? bankId : 'builtin')
}

function mapBankMetaRow(row) {
  const isBuiltin = row.kind === 'builtin'
  return {
    id: row.bank_id,
    name: row.name || '未命名词库',
    count: row.word_count,
    source: row.source || (isBuiltin ? 'builtin' : 'import'),
    createdAt: isBuiltin ? null : row.created_at || null,
    builtin: isBuiltin,
  }
}

export function getWordBankMeta(dir, bankId) {
  const row = getDb(dir)
    .prepare('SELECT bank_id, name, kind, source, word_count, created_at FROM word_banks WHERE bank_id = ?')
    .get(String(bankId))
  return row ? mapBankMetaRow(row) : null
}

/** 纯 SQL 聚合词库 FSRS 进度统计，直接复用已由 JS 归一化的 word_key 以兼容非 ASCII 大小写。 */
export function summarizeBankMemoryFromDb(dir, bankId, now = Date.now()) {
  const ts = Number.isFinite(Number(now)) ? Math.trunc(Number(now)) : Date.now()
  const row = getDb(dir)
    .prepare(
      `SELECT
         COUNT(*) AS total,
         COALESCE(SUM(CASE WHEN wm.id IS NOT NULL AND wm.mastered = 1 THEN 1 ELSE 0 END), 0) AS mastered,
         COALESCE(SUM(CASE WHEN wm.id IS NOT NULL AND wm.mastered = 0 THEN 1 ELSE 0 END), 0) AS learning,
         COALESCE(SUM(CASE
           WHEN wm.id IS NOT NULL AND wm.mastered = 0 AND wm.due_at IS NOT NULL AND wm.due_at <= ?
           THEN 1 ELSE 0
         END), 0) AS due
       FROM (
         SELECT DISTINCT wbi.word_key AS word_key
         FROM word_bank_items wbi
         JOIN words w ON w.word_key = wbi.word_key
         WHERE wbi.bank_id = ?
           AND TRIM(COALESCE(wbi.word_override, w.word)) != ''
           AND wbi.word_key != ''
       ) items
       LEFT JOIN word_memory wm ON wm.word_key = items.word_key`,
    )
    .get(ts, String(bankId || ''))
  const total = Number(row && row.total) || 0
  const mastered = Number(row && row.mastered) || 0
  const learning = Number(row && row.learning) || 0
  const due = Number(row && row.due) || 0
  return {
    total,
    due,
    learning,
    mastered,
    unseen: Math.max(0, total - learning - mastered),
  }
}

export function listCustomWordBanks(dir) {
  const db = getDb(dir)
  return db
    .prepare("SELECT bank_id, name, kind, source, word_count, created_at FROM word_banks WHERE kind = 'custom' ORDER BY created_at DESC, id DESC")
    .all()
    .map(mapBankMetaRow)
}

export function listAllWordBanks(dir) {
  const db = getDb(dir)
  return db
    .prepare(
      `SELECT bank_id, name, kind, source, word_count, created_at
       FROM word_banks
       ORDER BY CASE WHEN kind = 'builtin' THEN 0 ELSE 1 END ASC, sort_order ASC, created_at DESC, id DESC`,
    )
    .all()
    .map(mapBankMetaRow)
}

export function loadWordBankFromDb(dir, bankId, { onlyCustom = false } = {}) {
  const db = getDb(dir)
  const metaSql = onlyCustom
    ? "SELECT bank_id, name, kind, source, created_at FROM word_banks WHERE bank_id = ? AND kind = 'custom'"
    : 'SELECT bank_id, name, kind, source, created_at FROM word_banks WHERE bank_id = ?'
  const row = db.prepare(metaSql).get(String(bankId))
  if (!row) return null
  const entries = db
    .prepare(
      `SELECT
         COALESCE(wbi.word_override, w.word) AS word,
         COALESCE(wbi.meaning_override, w.meaning) AS meaning,
         COALESCE(wbi.pos_override, w.pos) AS pos,
         COALESCE(wbi.uk_override, w.uk) AS uk,
         COALESCE(wbi.us_override, w.us) AS us,
         COALESCE(wbi.phonetic_override, w.phonetic) AS phonetic,
         COALESCE(wbi.example_override, w.example) AS example,
         COALESCE(wbi.example_zh_override, w.example_zh) AS exampleZh
       FROM word_bank_items wbi
       JOIN words w ON w.word_key = wbi.word_key
       WHERE wbi.bank_id = ?
       ORDER BY wbi.sort_order ASC, wbi.id ASC`,
    )
    .all(row.bank_id)
  const isBuiltin = row.kind === 'builtin'
  return {
    id: row.bank_id,
    name: row.name || '未命名词库',
    source: row.source || (isBuiltin ? 'builtin' : 'import'),
    createdAt: isBuiltin ? null : row.created_at || null,
    builtin: isBuiltin,
    entries,
  }
}

export function loadCustomWordBank(dir, bankId) {
  return loadWordBankFromDb(dir, bankId, { onlyCustom: true })
}

export function saveCustomWordBank(dir, bank) {
  writeWordBankToDb(getDb(dir), bank, { kind: 'custom' })
}

export function deleteCustomWordBank(dir, bankId) {
  return deleteWordBankFromDb(getDb(dir), bankId, { onlyCustom: true })
}

export function getBuiltinLexiconVersion(dir) {
  return Number(getMeta(getDb(dir), 'builtin_lexicon_version', 0)) || 0
}

export function countBuiltinWordBanks(dir) {
  const row = getDb(dir).prepare("SELECT COUNT(*) AS cnt FROM word_banks WHERE kind = 'builtin'").get()
  return Number(row && row.cnt) || 0
}

export function syncBuiltinWordBanks(dir, banks, version) {
  syncBuiltinWordBanksToDb(getDb(dir), banks, version)
}

export function readWordRecent(dir) {
  const raw = getMeta(getDb(dir), 'word_recent', [])
  return Array.isArray(raw) ? raw : []
}

export function writeWordRecent(dir, list) {
  upsertMeta(getDb(dir), 'word_recent', Array.isArray(list) ? list : [])
}

export function readWordReviewStreak(dir) {
  const raw = getMeta(getDb(dir), 'word_review_streak', 0)
  return Number.isFinite(Number(raw)) ? Number(raw) : 0
}

export function writeWordReviewStreak(dir, count) {
  upsertMeta(getDb(dir), 'word_review_streak', Number.isFinite(Number(count)) ? Number(count) : 0)
}

function mapWordMemoryRow(row) {
  if (!row) return null
  if (row.stability !== null && row.difficulty !== null) {
    return {
      state: row.state || 'review',
      stability: row.stability,
      difficulty: row.difficulty,
      dueAt: row.due_at,
      lastAt: row.last_at,
      reps: row.reps,
      lapses: row.lapses,
      mastered: Boolean(row.mastered),
      fsrs: row.fsrs_version || 6,
    }
  }
  return {
    stage: row.legacy_stage ?? 0,
    dueAt: row.due_at,
    lastAt: row.last_at,
    reps: row.reps,
    lapses: row.lapses,
    mastered: Boolean(row.mastered),
  }
}

export function getWordMemory(dir, wordKey) {
  const key = String(wordKey || '').trim().toLowerCase()
  if (!key) return null
  const row = getDb(dir)
    .prepare(
      `SELECT word_key, state, stability, difficulty, due_at, last_at,
              reps, lapses, mastered, fsrs_version, legacy_stage
       FROM word_memory WHERE word_key = ?`,
    )
    .get(key)
  return mapWordMemoryRow(row)
}

export function getAllWordMemory(dir) {
  const rows = getDb(dir)
    .prepare(
      `SELECT word_key, state, stability, difficulty, due_at, last_at,
              reps, lapses, mastered, fsrs_version, legacy_stage
       FROM word_memory`,
    )
    .all()
  const out = {}
  for (const row of rows) {
    out[row.word_key] = mapWordMemoryRow(row)
  }
  return out
}

/** Upsert a single word's FSRS memory row (UPDATE-first preserves AUTOINCREMENT id). */
export function upsertWordMemory(dir, rawKey, mem, now = new Date().toISOString()) {
  const wordKey = String(rawKey || '').trim().toLowerCase()
  if (!wordKey || !mem || typeof mem !== 'object') return
  const db = getDb(dir)
  const hasFsrs =
    mem.stability !== null &&
    mem.stability !== undefined &&
    mem.difficulty !== null &&
    mem.difficulty !== undefined &&
    Number.isFinite(Number(mem.stability)) &&
    Number.isFinite(Number(mem.difficulty))
  const stateVal = typeof mem.state === 'string' ? mem.state : ''
  const stabilityVal = hasFsrs ? Number(mem.stability) : null
  const difficultyVal = hasFsrs ? Number(mem.difficulty) : null
  const dueAtVal =
    mem.dueAt !== null && mem.dueAt !== undefined && Number.isFinite(Number(mem.dueAt))
      ? Math.trunc(Number(mem.dueAt))
      : null
  const lastAtVal = Number.isFinite(Number(mem.lastAt)) ? Math.trunc(Number(mem.lastAt)) : 0
  const repsVal = Math.max(0, Math.trunc(Number(mem.reps) || 0))
  const lapsesVal = Math.max(0, Math.trunc(Number(mem.lapses) || 0))
  const masteredVal = mem.mastered === true || mem.mastered === 1 ? 1 : 0
  const fsrsVersionVal = hasFsrs
    ? Number.isFinite(Number(mem.fsrs))
      ? Math.trunc(Number(mem.fsrs))
      : 6
    : null
  const legacyStageVal =
    !hasFsrs && mem.stage !== null && mem.stage !== undefined && Number.isFinite(Number(mem.stage))
      ? Math.trunc(Number(mem.stage))
      : null

  const res = db
    .prepare(
      `UPDATE word_memory
       SET state = ?, stability = ?, difficulty = ?, due_at = ?, last_at = ?,
           reps = ?, lapses = ?, mastered = ?, fsrs_version = ?, legacy_stage = ?, updated_at = ?
       WHERE word_key = ?`,
    )
    .run(
      stateVal,
      stabilityVal,
      difficultyVal,
      dueAtVal,
      lastAtVal,
      repsVal,
      lapsesVal,
      masteredVal,
      fsrsVersionVal,
      legacyStageVal,
      now,
      wordKey,
    )
  if (!res.changes) {
    db.prepare(
      `INSERT INTO word_memory (
         word_key, state, stability, difficulty, due_at, last_at,
         reps, lapses, mastered, fsrs_version, legacy_stage, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      wordKey,
      stateVal,
      stabilityVal,
      difficultyVal,
      dueAtVal,
      lastAtVal,
      repsVal,
      lapsesVal,
      masteredVal,
      fsrsVersionVal,
      legacyStageVal,
      now,
    )
  }
}

export function deleteWordMemoryKeys(dir, keys) {
  const list = Array.isArray(keys) ? keys.map((k) => String(k || '').trim().toLowerCase()).filter(Boolean) : []
  if (!list.length) return 0
  const db = getDb(dir)
  const del = db.prepare('DELETE FROM word_memory WHERE word_key = ?')
  let removed = 0
  for (const k of list) {
    removed += Number(del.run(k).changes || 0)
  }
  return removed
}

export function getPendingWord(dir, id) {
  if (!id) return null
  const row = getDb(dir)
    .prepare("SELECT payload_json FROM pending_items WHERE kind = 'word' AND item_uuid = ?")
    .get(String(id))
  return row ? safeJsonParse(row.payload_json, null) : null
}

// 引导完成的词仍是未判分的题，沿用原有的十题缓存和清理规则。
export function listGuidedWords(dir, bankId, guidedId) {
  const rows = getDb(dir)
    .prepare("SELECT item_uuid, payload_json FROM pending_items WHERE kind = 'word' ORDER BY id ASC")
    .all()
  return rows.flatMap(({ item_uuid: id, payload_json }) => {
    const p = safeJsonParse(payload_json, null)
    if (!p?.studyCard || p.bankId !== bankId || p.checked || p.hadMiss || (!p.guided && id !== guidedId)) return []
    return [{ id, pending: p }]
  })
}

export function savePendingWord(dir, id, payload) {
  if (!id || !payload || typeof payload !== 'object') return
  const db = getDb(dir)
  const uuid = String(id)
  const json = JSON.stringify(payload)
  const createdAt = typeof payload.createdAt === 'string' && payload.createdAt ? payload.createdAt : new Date().toISOString()
  const res = db
    .prepare("UPDATE pending_items SET payload_json = ?, created_at = ? WHERE kind = 'word' AND item_uuid = ?")
    .run(json, createdAt, uuid)
  if (!res.changes) {
    db.prepare("INSERT INTO pending_items (kind, item_uuid, payload_json, created_at) VALUES ('word', ?, ?, ?)").run(
      uuid,
      json,
      createdAt,
    )
  }
}

export function deletePendingWord(dir, id) {
  if (!id) return false
  return Number(
    getDb(dir).prepare("DELETE FROM pending_items WHERE kind = 'word' AND item_uuid = ?").run(String(id)).changes || 0,
  ) > 0
}

export function clearPendingWords(dir) {
  getDb(dir).prepare("DELETE FROM pending_items WHERE kind = 'word'").run()
}

export function prunePendingWords(dir, maxKeep = 10) {
  const db = getDb(dir)
  const cap = Math.max(1, Math.trunc(Number(maxKeep) || 10))
  db.prepare(
    `DELETE FROM pending_items
     WHERE kind = 'word'
       AND id NOT IN (SELECT id FROM pending_items WHERE kind = 'word' ORDER BY created_at DESC, id DESC LIMIT ?)`,
  ).run(cap)
}

function mapAffixRow(row) {
  const variants = safeJsonParse(row.variants_json, [])
  return {
    affixKey: row.affix_key,
    affixKind: row.affix_kind,
    display: row.display || row.affix_key,
    variants: Array.isArray(variants) ? variants : [],
    meaningZh: row.meaning_zh || '',
    origin: row.origin || '',
    note: row.note || '',
    source: row.source || 'builtin',
  }
}

export function getWordByKey(dir, wordKey) {
  const key = String(wordKey || '').trim().toLowerCase()
  if (!key) return null
  const row = getDb(dir)
    .prepare('SELECT word, meaning, pos FROM words WHERE word_key = ?')
    .get(key)
  if (!row) return null
  return {
    word: row.word || key,
    meaning: row.meaning || '',
    pos: row.pos || '',
  }
}

export function getAffix(dir, { affixKey, affixKind } = {}) {
  const key = String(affixKey || '').trim().toLowerCase()
  const kind = String(affixKind || '').trim().toLowerCase()
  if (!key || !kind) return null
  const row = getDb(dir)
    .prepare(
      `SELECT affix_key, affix_kind, display, variants_json, meaning_zh, origin, note, source
       FROM affixes WHERE affix_key = ? AND affix_kind = ?`,
    )
    .get(key, kind)
  return row ? mapAffixRow(row) : null
}

export function listAllAffixes(dir) {
  return getDb(dir)
    .prepare(
      `SELECT affix_key, affix_kind, display, variants_json, meaning_zh, origin, note, source
       FROM affixes ORDER BY affix_kind ASC, affix_key ASC`,
    )
    .all()
    .map(mapAffixRow)
}

export function listMatchingAffixes(dir, wordKey, limit = 18) {
  const cleanKey = String(wordKey || '').trim().toLowerCase().replace(/[^a-z]/g, '')
  if (!cleanKey) return []
  const cap = Math.max(1, Math.min(50, Math.trunc(Number(limit) || 18)))
  const matches = []
  for (const affix of listAllAffixes(dir)) {
    const surfaces = affix.variants.length ? affix.variants : [affix.affixKey]
    let bestLen = 0
    for (const rawSurface of surfaces) {
      const surface = String(rawSurface || '').trim().toLowerCase().replace(/^-+|-+$/g, '')
      const isPrefixE = affix.affixKind === 'prefix' && surface === 'e'
      if (!surface || (surface.length < 2 && !isPrefixE)) continue
      let hit = false
      if (affix.affixKind === 'prefix') {
        hit = isPrefixE ? cleanKey.startsWith('e') : cleanKey.startsWith(surface) || (surface.length >= 3 && cleanKey.includes(surface))
      } else if (affix.affixKind === 'suffix') {
        hit = cleanKey.endsWith(surface) || (surface.length >= 3 && cleanKey.includes(surface))
      } else {
        hit = cleanKey.includes(surface)
      }
      if (hit && surface.length > bestLen) bestLen = surface.length
    }
    if (bestLen > 0) matches.push({ affix, bestLen })
  }
  const kindRank = { root: 0, prefix: 1, suffix: 2 }
  matches.sort((a, b) => {
    if (b.bestLen !== a.bestLen) return b.bestLen - a.bestLen
    const kr = (kindRank[a.affix.affixKind] ?? 9) - (kindRank[b.affix.affixKind] ?? 9)
    if (kr !== 0) return kr
    return a.affix.affixKey.localeCompare(b.affix.affixKey)
  })
  return matches.slice(0, cap).map((item) => item.affix)
}

export function saveAffix(dir, affix) {
  return writeAffixToDb(getDb(dir), affix)
}

export function getWordMorpheme(dir, wordKey) {
  const key = String(wordKey || '').trim().toLowerCase()
  if (!key) return null
  const row = getDb(dir)
    .prepare(
      `SELECT word_key, splittable, parts_json, mnemonic, etymology, source, updated_at
       FROM word_morphemes WHERE word_key = ?`,
    )
    .get(key)
  if (!row) return null
  const parts = safeJsonParse(row.parts_json, [])
  return {
    wordKey: row.word_key,
    splittable: Boolean(row.splittable),
    parts: Array.isArray(parts) ? parts : [],
    mnemonic: row.mnemonic || '',
    etymology: row.etymology || '',
    source: row.source || 'builtin',
    updatedAt: row.updated_at || '',
  }
}

export function saveWordMorpheme(dir, record) {
  return writeWordMorphemeToDb(getDb(dir), record)
}

export function listWordFamilyByAffix(dir, { affixKey, affixKind = 'root', bankId = '', limit = 50 } = {}) {
  const key = String(affixKey || '').trim().toLowerCase()
  const kind = String(affixKind || 'root').trim().toLowerCase()
  if (!key || !kind) return []
  const cap = Math.max(1, Math.min(200, Math.trunc(Number(limit) || 50)))
  const db = getDb(dir)
  if (bankId) {
    return db
      .prepare(
        `SELECT
           wal.word_key AS wordKey,
           COALESCE(wbi.word_override, w.word, wal.word_key) AS word,
           COALESCE(wbi.meaning_override, w.meaning, '') AS meaning,
           COALESCE(wbi.pos_override, w.pos, '') AS pos,
           MIN(wal.part_text) AS partText
         FROM word_affix_links wal
         JOIN word_bank_items wbi ON wbi.word_key = wal.word_key AND wbi.bank_id = ?
         JOIN words w ON w.word_key = wbi.word_key
         WHERE wal.affix_key = ? AND wal.affix_kind = ?
         GROUP BY wal.word_key
         ORDER BY MIN(wbi.sort_order) ASC, MIN(wbi.id) ASC
         LIMIT ?`,
      )
      .all(String(bankId), key, kind, cap)
  }
  return db
    .prepare(
      `SELECT
         wal.word_key AS wordKey,
         COALESCE(w.word, wal.word_key) AS word,
         COALESCE(w.meaning, '') AS meaning,
         COALESCE(w.pos, '') AS pos,
         MIN(wal.part_text) AS partText
       FROM word_affix_links wal
       LEFT JOIN words w ON w.word_key = wal.word_key
       WHERE wal.affix_key = ? AND wal.affix_kind = ?
       GROUP BY wal.word_key
       ORDER BY wal.word_key ASC
       LIMIT ?`,
    )
    .all(key, kind, cap)
}
