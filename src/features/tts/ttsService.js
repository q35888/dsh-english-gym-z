import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HttpError } from '#core/errors.js'
import { wordAnswerContents, wordOpeningContent } from '#shared/wordSpeech.js'
import { normalizeTtsAccent, normalizeTtsRate } from '#features/settings/settingsService.js'
import { getPendingWord } from '#features/word/wordRepo.js'
import { synthesizeWithNativeEdge } from './ttsEdgeClient.js'
import {
  execCliFile,
  findAfconvertBin,
  findEdgeTtsBin,
  findPowerShellBin,
  findSayBin,
  resolveExecutable,
  synthesizeWithMacSay,
  synthesizeWithWindowsSpeech,
} from './ttsLocalSpeech.js'

const MAX_TEXT_CHARS = 1200
const MAX_CACHE_FILES = 800
const MAX_CACHE_BYTES = 50 * 1024 * 1024
const CACHE_VERSION = 'v1'
const PRUNE_EVERY_WRITES = 20

const EDGE_VOICES = {
  us: 'en-US-JennyNeural',
  uk: 'en-GB-SoniaNeural',
}

const EDGE_RATES = {
  slow: '-20%',
  normal: '+0%',
  fast: '+15%',
}

/** 清理用于朗读的英文文本：去除重读星号与多余空白并限制长度。 */
export function sanitizeTtsText(raw) {
  const cleaned = String(raw == null ? '' : raw)
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/[`*_~]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  // 长度按 Unicode 码点计算。超限时整段拒绝，不把残缺的录音当作成功结果缓存。
  if (cleaned.length > MAX_TEXT_CHARS && (cleaned.length > MAX_TEXT_CHARS * 2 || [...cleaned].length > MAX_TEXT_CHARS)) {
    throw new HttpError(413, `单次朗读最多 ${MAX_TEXT_CHARS} 个字符，请缩短文本后重试`)
  }
  return cleaned
}

/** 计算语音缓存哈希键。 */
export function buildTtsCacheKey(text, accent, rate) {
  return createHash('sha256')
    .update(`${CACHE_VERSION}|${accent}|${rate}|${text}`)
    .digest('hex')
    .slice(0, 24)
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true })
}

function pruneCacheDir(cacheDir) {
  try {
    const names = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.mp3'))
    if (names.length <= MAX_CACHE_FILES) {
      let total = 0
      const stats = []
      for (const name of names) {
        const full = path.join(cacheDir, name)
        try {
          const st = fs.statSync(full)
          total += st.size
          stats.push({ full, mtimeMs: st.mtimeMs, size: st.size })
        } catch {
          /* ignore */
        }
      }
      if (total <= MAX_CACHE_BYTES) return
      stats.sort((a, b) => a.mtimeMs - b.mtimeMs)
      for (const item of stats) {
        if (total <= MAX_CACHE_BYTES * 0.85) break
        try {
          fs.unlinkSync(item.full)
          total -= item.size
        } catch {
          /* ignore */
        }
      }
      return
    }
    const stats = names
      .map((name) => {
        const full = path.join(cacheDir, name)
        try {
          const st = fs.statSync(full)
          return { full, mtimeMs: st.mtimeMs, size: st.size }
        } catch {
          return null
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.mtimeMs - b.mtimeMs)
    let total = stats.reduce((sum, item) => sum + item.size, 0)
    let remaining = stats.length
    for (const item of stats) {
      if (remaining <= Math.floor(MAX_CACHE_FILES * 0.85) && total <= MAX_CACHE_BYTES * 0.85) break
      try {
        fs.unlinkSync(item.full)
        total -= item.size
        remaining -= 1
      } catch {
        /* ignore */
      }
    }
  } catch {
    /* ignore */
  }
}

/** 原子落盘缓存；在 Windows 上若重命名遇短暂文件锁，回退复制且不阻断本次音频交付。 */
function persistCacheFile(tmpPath, cachedPath, cacheDir, schedulePrune = null) {
  try {
    fs.renameSync(tmpPath, cachedPath)
  } catch {
    try {
      fs.copyFileSync(tmpPath, cachedPath)
    } catch {
      return
    }
  }
  if (typeof schedulePrune === 'function') schedulePrune()
  else pruneCacheDir(cacheDir)
}

async function synthesizeWithEdgeCli({
  text,
  accent,
  rate,
  tmpPath,
  edgeBin,
  publish,
  signal,
  generation,
  inflightRef,
  activeTempFiles,
}) {
  const voice = EDGE_VOICES[accent] || EDGE_VOICES.us
  const rateArg = EDGE_RATES[rate] || EDGE_RATES.normal
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(edgeBin)
  const tmpTxtPath = isWinBatch ? `${tmpPath}.txt` : ''
  if (tmpTxtPath && activeTempFiles) activeTempFiles.add(tmpTxtPath)
  try {
    if (isWinBatch) {
      fs.writeFileSync(tmpTxtPath, text, 'utf8')
      await execCliFile(
        edgeBin,
        ['--voice', voice, `--rate=${rateArg}`, '--file', tmpTxtPath, '--write-media', tmpPath],
        { signal },
      )
    } else {
      await execCliFile(
        edgeBin,
        ['--voice', voice, `--rate=${rateArg}`, `--text=${text}`, '--write-media', tmpPath],
        { signal },
      )
    }
    const buf = fs.readFileSync(tmpPath)
    if (!buf || buf.length < 128) {
      throw new Error('edge-tts returned empty audio')
    }
    if (generation === inflightRef.current && !signal?.aborted) {
      publish(tmpPath)
    }
    return { buffer: buf, contentType: 'audio/mpeg', engine: 'edge-tts' }
  } finally {
    fs.rmSync(tmpPath, { force: true })
    if (tmpTxtPath) {
      fs.rmSync(tmpTxtPath, { force: true })
      if (activeTempFiles) activeTempFiles.delete(tmpTxtPath)
    }
  }
}

// 只准备可能自动播放的原文。按实际播放顺序去重，缺例句时跟读退回单词。
function wordClips({ entry, studyCard }, settings) {
  const { ttsAccent: accent, ttsRate: rate } = settings
  const opening = wordOpeningContent(settings.ttsAutoWord, settings.ttsWordContent, studyCard)
  const contents = [opening, ...wordAnswerContents(settings, true, entry.example)]
  const clips = new Map()
  for (const content of contents) {
    if (!content) continue
    try {
      const sentence = content === 'sentence' && sanitizeTtsText(entry.example)
      const text = sentence || sanitizeTtsText(entry.word)
      if (text) clips.set(buildTtsCacheKey(text, accent, rate), { text, accent, rate })
    } catch {
      // 导入的超长例句单独跳过，不影响单词和出题。
    }
  }
  return clips
}

/**
 * 创建跨平台语音朗读服务：
 * 1. 优先命中本地 MP3 缓存；
 * 2. 在线神经语音默认使用零依赖纯 Node.js Edge ReadAloud 客户端（跨平台开箱即用，支持代理与 403 校准），
 *    若显式指定 edgeTtsBin 或系统安装了 edge-tts CLI 则按规则兼容/兜底；
 * 3. 断网或在线合成失败时，前台请求自动回退平台原生离线语音（Windows WinRT/SAPI 或 macOS say），回退音频不落盘。
 */
export function createTtsService({
  dir,
  getSettings = null,
  edgeTtsBin = null,
  sayBin = null,
  afconvertBin = null,
  powershellBin = null,
  nativeEdgeSynthesize = synthesizeWithNativeEdge,
  windowsSpeechSynthesize = synthesizeWithWindowsSpeech,
  macSaySynthesize = synthesizeWithMacSay,
  edgeCliFinder = findEdgeTtsBin,
} = {}) {
  const cacheDir = path.join(dir, 'tts-cache')
  let inflight = new Map()
  const inflightRef = {
    get current() {
      return inflight
    },
  }
  let wordPlan = null
  const activeTempFiles = new Set()
  let writesSincePrune = 0
  let pruneScheduled = false

  function schedulePrune() {
    writesSincePrune += 1
    if (writesSincePrune < PRUNE_EVERY_WRITES || pruneScheduled) return
    writesSincePrune = 0
    pruneScheduled = true
    // 节流并延后到下一轮事件循环，避免每次落盘阻塞全量目录扫描。
    setImmediate(() => {
      pruneScheduled = false
      pruneCacheDir(cacheDir)
    })
  }

  // 测试或高级调用方显式传入 edgeTtsBin 时严格按其值决定是否启用 CLI，避免测试意外访问外网。
  const hasExplicitEdgeBin = edgeTtsBin !== null
  const resolvedExplicitEdgeBin = hasExplicitEdgeBin ? resolveExecutable([edgeTtsBin]) : ''
  const resolvedSayBin = sayBin !== null ? sayBin : findSayBin()
  const resolvedAfconvertBin = afconvertBin !== null ? afconvertBin : findAfconvertBin()
  const resolvedPowershellBin = powershellBin !== null ? powershellBin : findPowerShellBin()
  let lazyFallbackEdgeBin = undefined

  function getFallbackEdgeCli() {
    if (hasExplicitEdgeBin) return ''
    if (lazyFallbackEdgeBin === undefined) {
      lazyFallbackEdgeBin = edgeCliFinder() || ''
    }
    return lazyFallbackEdgeBin
  }

  function resolveText(params = {}) {
    if (params.wordId) {
      const pending = getPendingWord(dir, String(params.wordId).trim())
      if (!pending || !pending.en) {
        throw new HttpError(404, '当前题目已失效，请刷新后重试')
      }
      if (params.content === 'sentence' && pending.example) {
        const sentence = sanitizeTtsText(pending.example)
        if (sentence) return sentence
      }
      return sanitizeTtsText(pending.en)
    }
    return sanitizeTtsText(params.text)
  }

  async function runOnlineTts({ text, accent, rate, cachedPath, generation, controller, isBackground }) {
    const voice = EDGE_VOICES[accent] || EDGE_VOICES.us
    const rateArg = EDGE_RATES[rate] || EDGE_RATES.normal
    const publish = (tmpPath) => {
      // 已清理的旧请求仍可交付本次音频，但不能重新填充缓存。
      if (generation !== inflight || controller?.signal.aborted) return
      persistCacheFile(tmpPath, cachedPath, cacheDir, schedulePrune)
    }

    if (hasExplicitEdgeBin) {
      if (!resolvedExplicitEdgeBin) throw new Error('explicit edge-tts unavailable')
      const tmpPath = `${cachedPath}.${randomUUID()}.tmp`
      activeTempFiles.add(tmpPath)
      try {
        return await synthesizeWithEdgeCli({
          text,
          accent,
          rate,
          tmpPath,
          edgeBin: resolvedExplicitEdgeBin,
          publish,
          signal: controller?.signal,
          generation,
          inflightRef,
          activeTempFiles,
        })
      } finally {
        activeTempFiles.delete(tmpPath)
      }
    }

    // 若用户显式配置了环境变量 EDGE_TTS_BIN 且文件存在，优先尊重用户指定。
    const envEdgeBin = process.env.EDGE_TTS_BIN ? resolveExecutable([process.env.EDGE_TTS_BIN]) : ''
    if (envEdgeBin) {
      const tmpPath = `${cachedPath}.${randomUUID()}.tmp`
      activeTempFiles.add(tmpPath)
      try {
        return await synthesizeWithEdgeCli({
          text,
          accent,
          rate,
          tmpPath,
          edgeBin: envEdgeBin,
          publish,
          signal: controller?.signal,
          generation,
          inflightRef,
          activeTempFiles,
        })
      } catch (err) {
        if (controller?.signal.aborted || err?.name === 'AbortError') throw err
      } finally {
        activeTempFiles.delete(tmpPath)
      }
    }

    // 主引擎：零依赖纯 Node.js Edge ReadAloud，跨平台开箱即用且原生支持 AbortSignal。
    try {
      const buffer = await nativeEdgeSynthesize({
        text,
        voice,
        rate: rateArg,
        signal: controller?.signal,
      })
      if (!buffer || buffer.length < 128) {
        throw new Error('native edge returned empty audio')
      }
      if (generation === inflight && !controller?.signal.aborted) {
        const tmpPath = `${cachedPath}.${randomUUID()}.tmp`
        activeTempFiles.add(tmpPath)
        try {
          fs.writeFileSync(tmpPath, buffer)
          publish(tmpPath)
        } catch {
          /* 缓存落盘失败不阻断本次音频交付 */
        } finally {
          fs.rmSync(tmpPath, { force: true })
          activeTempFiles.delete(tmpPath)
        }
      }
      return { buffer, contentType: 'audio/mpeg', engine: 'edge-tts' }
    } catch (err) {
      if (controller?.signal.aborted || err?.name === 'AbortError') throw err
      // 若本机已安装 edge-tts CLI（如用户配置了独立代理环境），再做一次在线重试。
      const fallbackCli = !isBackground ? getFallbackEdgeCli() : ''
      if (fallbackCli) {
        const tmpPath = `${cachedPath}.${randomUUID()}.tmp`
        activeTempFiles.add(tmpPath)
        try {
          return await synthesizeWithEdgeCli({
            text,
            accent,
            rate,
            tmpPath,
            edgeBin: fallbackCli,
            publish,
            signal: controller?.signal,
            generation,
            inflightRef,
            activeTempFiles,
          })
        } catch {
          /* 进入离线系统语音回退 */
        } finally {
          activeTempFiles.delete(tmpPath)
        }
      }
      throw err
    }
  }

  async function runOfflineFallback({ text, accent, rate }) {
    if (process.platform === 'win32') {
      return windowsSpeechSynthesize({
        text,
        accent,
        rate,
        powershellBin: resolvedPowershellBin || null,
      })
    }
    if (process.platform === 'darwin') {
      const tmpPath = path.join(os.tmpdir(), `eg-tts-${randomUUID().slice(0, 10)}`)
      return macSaySynthesize({
        text,
        accent,
        rate,
        sayBin: resolvedSayBin,
        afconvertBin: resolvedAfconvertBin,
        tmpPath,
      })
    }
    throw new Error('no local speech fallback on this platform')
  }

  function makeAbortError() {
    const err = new Error('The operation was aborted')
    err.name = 'AbortError'
    return err
  }

  function awaitForConsumer(job, signal) {
    if (!signal) return job.task
    if (signal.aborted) return Promise.reject(makeAbortError())
    const token = {}
    job.consumers.add(token)
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort)
        job.consumers.delete(token)
      }
      const onAbort = () => {
        cleanup()
        // 仅当无其他前台消费者且非后台预热时，才中止底层合成。
        if (job.consumers.size === 0 && !job.warmController) {
          if (inflight.get(job.key) === job) inflight.delete(job.key)
          job.controller.abort()
        }
        reject(makeAbortError())
      }
      signal.addEventListener('abort', onAbort, { once: true })
      job.task.then(
        (val) => {
          cleanup()
          resolve(val)
        },
        (err) => {
          cleanup()
          reject(err)
        },
      )
    })
  }

  async function synthesize(params = {}, background = false, { signal = null } = {}) {
    if (signal?.aborted) throw makeAbortError()
    const prefs = typeof getSettings === 'function' ? getSettings() || {} : {}
    if (prefs.ttsEnabled === false) throw new HttpError(403, '语音朗读已关闭')
    const accent = normalizeTtsAccent(params.accent, prefs.ttsAccent || 'us')
    const rate = normalizeTtsRate(params.rate, prefs.ttsRate || 'normal')
    const text = resolveText(params)
    if (!text) {
      throw new HttpError(400, '缺少可朗读的英文内容')
    }

    ensureDir(cacheDir)
    const key = buildTtsCacheKey(text, accent, rate)
    const cachedPath = path.join(cacheDir, `${key}.mp3`)

    // 优先命中本地缓存，更新 mtime 维护 LRU 顺序
    try {
      const buf = fs.readFileSync(cachedPath)
      if (buf && buf.length >= 128) {
        try {
          const now = new Date()
          fs.utimesSync(cachedPath, now, now)
        } catch {
          /* ignore */
        }
        return { buffer: buf, contentType: 'audio/mpeg', engine: 'cache', key, accent, rate }
      }
    } catch {
      /* cache miss */
    }

    // 前台接手正在预热的音频后，换预热计划不能杀掉它。
    const existing = inflight.get(key)
    if (existing) {
      if (!background) existing.warmController = null
      return awaitForConsumer(existing, signal)
    }

    const generation = inflight
    const controller = new AbortController()
    const job = { key, controller, warmController: background ? controller : null, consumers: new Set() }
    const canOnline = !hasExplicitEdgeBin || Boolean(resolvedExplicitEdgeBin)

    job.task = (async () => {
      if (canOnline) {
        try {
          const res = await runOnlineTts({
            text,
            accent,
            rate,
            cachedPath,
            generation,
            controller,
            isBackground: background,
          })
          return { ...res, key, accent, rate }
        } catch {
          // 系统声音不进磁盘缓存，只在有前台听众时回退。
          if (job.warmController) return null
          if (controller.signal.aborted) throw makeAbortError()
          // 不向日志输出朗读文本或供应商底层诊断。
          console.warn('[english-gym] online tts failed, falling back to local speech')
        }
      }
      if (job.warmController) return null
      if (controller.signal.aborted) throw makeAbortError()
      try {
        const fallback = await runOfflineFallback({ text, accent, rate })
        return { ...fallback, key, accent, rate }
      } catch {
        throw new HttpError(503, '语音合成暂不可用，请检查网络或系统语音后重试')
      }
    })()

    generation.set(key, job)
    // 仅在底层合成任务真正结束时移出 inflight，避免某个消费者提前取消时把仍有其他听众的存活任务驱逐。
    const cleanupInflight = () => {
      if (generation.get(key) === job) generation.delete(key)
    }
    job.task.then(cleanupInflight, cleanupInflight)
    return await awaitForConsumer(job, signal)
  }

  function prepareWord(plan) {
    const canOnline = !hasExplicitEdgeBin || Boolean(resolvedExplicitEdgeBin)
    if (!canOnline) return
    wordPlan = plan
    const current = plan ? wordClips(plan, plan.settings) : new Map()
    // 快速切到 B 时保留它已经开始的合成，只撤销无人接手的过时任务。
    for (const [key, job] of inflight) {
      if (!job.warmController || current.has(key)) continue
      inflight.delete(key)
      job.warmController.abort()
    }
    if (!plan) return
    setImmediate(async () => {
      try {
        if (wordPlan !== plan) return
        await Promise.allSettled(Array.from(current.values(), (clip) => synthesize(clip, true)))
        if (wordPlan !== plan) return
        const next = plan.next()
        if (!next) return
        // 本题先行，下一题只用一个后台合成槽位。点播不进这条队列。
        for (const clip of wordClips(next, plan.settings).values()) {
          if (wordPlan !== plan) break
          await synthesize(clip, true)
        }
      } catch {
        // 预选或预热失败不影响正式出题和朗读。
      } finally {
        if (wordPlan === plan) wordPlan = null
      }
    })
  }

  function getCacheStats() {
    try {
      const names = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.mp3'))
      let bytes = 0
      for (const name of names) {
        try {
          bytes += fs.statSync(path.join(cacheDir, name)).size
        } catch {
          /* ignore */
        }
      }
      return { files: names.length, bytes }
    } catch {
      return { files: 0, bytes: 0 }
    }
  }

  function clearCache() {
    prepareWord(null)
    inflight = new Map()
    writesSincePrune = 0
    let removedFiles = 0
    let removedBytes = 0
    try {
      const names = fs
        .readdirSync(cacheDir)
        .filter((n) => n.endsWith('.mp3') || n.endsWith('.tmp') || n.endsWith('.tmp.txt'))
      for (const name of names) {
        const full = path.join(cacheDir, name)
        if (activeTempFiles.has(full)) continue
        try {
          const st = fs.statSync(full)
          fs.unlinkSync(full)
          if (name.endsWith('.mp3')) {
            removedFiles += 1
            removedBytes += st.size
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
    return { ok: true, removedFiles, removedBytes }
  }

  function close() {
    prepareWord(null)
    const prev = inflight
    inflight = new Map()
    for (const job of prev.values()) {
      try {
        job.controller?.abort()
      } catch {
        /* ignore */
      }
    }
  }

  return { synthesize, prepareWord, getCacheStats, clearCache, close, cacheDir }
}
