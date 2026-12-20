import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { getDb, writeWordBankToDb } from '#core/db.js'
import {
  getEdgeClockSkew,
  resetEdgeClockSkew,
  resolveProxyConfig,
  synthesizeWithNativeEdge,
} from '#features/tts/ttsEdgeClient.js'
import {
  buildWinBatchArgs,
  execCliFile,
  synthesizeWithMacSay,
} from '#features/tts/ttsLocalSpeech.js'
import { createTtsService } from '#features/tts/ttsService.js'
import { summarizeBankMemoryFromDb, upsertWordMemory, writeWordBankId } from '#features/word/wordRepo.js'
import { summarizeBankMemory } from '#features/word/wordScheduler.js'
import { createWordService } from '#features/word/wordService.js'
import { readBody } from '#host/http.js'
import { createCoreRoutes } from '#host/routes/coreRoutes.js'

function makeFakeReq() {
  const req = new EventEmitter()
  req.readableEnded = false
  req.resume = () => {}
  return req
}

test('readBody 正确拼接跨 chunk 截断的多字节 UTF-8 中文 JSON', async () => {
  const req = makeFakeReq()
  const promise = readBody(req)
  const payload = Buffer.from(JSON.stringify({ zh: '英语健身房测试中文分片解码' }), 'utf8')
  // 按每 2 字节切分，确保 3 字节中文字符被截断到不同 chunk。
  for (let i = 0; i < payload.length; i += 2) {
    req.emit('data', payload.subarray(i, i + 2))
  }
  req.readableEnded = true
  req.emit('end')
  const parsed = await promise
  assert.deepEqual(parsed, { zh: '英语健身房测试中文分片解码' })
})

test('readBody 在 error / aborted / 未完成 close 时 reject 而非静默返回 {}', async () => {
  const reqErr = makeFakeReq()
  const pErr = readBody(reqErr)
  reqErr.emit('error', new Error('boom'))
  await assert.rejects(pErr, { status: 400 })

  const reqAbort = makeFakeReq()
  const pAbort = readBody(reqAbort)
  reqAbort.emit('aborted')
  await assert.rejects(pAbort, { status: 400 })

  const reqClose = makeFakeReq()
  const pClose = readBody(reqClose)
  reqClose.emit('close')
  await assert.rejects(pClose, { status: 400 })
})

test('ttsEdgeClient 连续 403 仅覆盖 clockSkewSeconds 而不倍增累加', async (t) => {
  resetEdgeClockSkew()
  t.after(resetEdgeClockSkew)
  const targetMs = Date.now() + 600_000
  const dateHeader = new Date(targetMs).toUTCString()
  let hits = 0
  const server = net.createServer((sock) => {
    sock.once('data', () => {
      hits += 1
      sock.write(`HTTP/1.1 403 Forbidden\r\nDate: ${dateHeader}\r\nConnection: close\r\n\r\n`)
      sock.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const { port } = server.address()

  await assert.rejects(
    synthesizeWithNativeEdge({
      text: 'clock skew test',
      voice: 'en-US-JennyNeural',
      host: '127.0.0.1',
      port,
      basePath: '/ws',
      useTls: false,
      proxy: null,
      systemProxy: false,
      timeoutMs: 3000,
    }),
    /403/,
  )
  assert.ok(hits >= 2, '应触发至少 2 次 403 以检验幂等性')
  const skew = getEdgeClockSkew()
  assert.ok(skew > 500 && skew < 700, `clockSkewSeconds 不应累加倍增，实测: ${skew}`)
})

test('ttsEdgeClient 代理返回 407 HTTP response 时立即失败，且缺失 Sec-WebSocket-Accept 被拒绝', async (t) => {
  const proxyCfg = resolveProxyConfig({ HTTPS_PROXY: 'http://127.0.0.1:8888' }, 'example.com', 8443)
  assert.equal(proxyCfg.headers.Host, 'example.com:8443')

  const proxyServer = http.createServer((req, res) => {
    res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="test"' })
    res.end('auth required')
  })
  proxyServer.on('connect', (_req, clientSocket) => {
    clientSocket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
    clientSocket.destroy()
  })
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
  t.after(() => proxyServer.close())
  const proxyPort = proxyServer.address().port

  const started = Date.now()
  await assert.rejects(
    synthesizeWithNativeEdge({
      text: 'proxy fail fast',
      voice: 'en-US-JennyNeural',
      host: 'speech.invalid',
      port: 443,
      useTls: true,
      proxy: {
        protocol: 'http:',
        hostname: '127.0.0.1',
        port: proxyPort,
        headers: { Host: 'speech.invalid:443' },
      },
      systemProxy: false,
      timeoutMs: 4000,
    }),
    /407/,
  )
  assert.ok(Date.now() - started < 2000, '代理 407 应快速失败而非等到超时')

  // 验证 101 升级响应缺失 Sec-WebSocket-Accept 时必须拒绝。
  const wsServer = net.createServer((sock) => {
    sock.once('data', () => {
      sock.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    })
  })
  await new Promise((resolve) => wsServer.listen(0, '127.0.0.1', resolve))
  t.after(() => wsServer.close())
  await assert.rejects(
    synthesizeWithNativeEdge({
      text: 'missing accept',
      voice: 'en-US-JennyNeural',
      host: '127.0.0.1',
      port: wsServer.address().port,
      basePath: '/ws',
      useTls: false,
      proxy: null,
      systemProxy: false,
      timeoutMs: 2000,
    }),
    /accept mismatch/,
  )
})

test('ttsLocalSpeech buildWinBatchArgs 禁用延迟扩展并拒绝危险元字符', () => {
  const safe = buildWinBatchArgs('C:\\tools\\edge-tts.cmd', ['--voice', 'en-US-JennyNeural', '--file', 'C:\\tmp\\a.txt'])
  assert.deepEqual(safe.slice(0, 4), ['/d', '/s', '/v:off', '/c'])
  for (const bad of ['%TEMP%', 'a"b', 'a&b', 'a|b', 'a^b', 'a<b>b', 'line1\nline2', 'x\0y']) {
    assert.throws(() => buildWinBatchArgs('edge-tts.cmd', [bad]), /unsafe characters/)
  }
})

test('execCliFile 正确透传 AbortSignal 并终止子进程', async () => {
  const ac = new AbortController()
  const promise = execCliFile(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
    timeoutMs: 10_000,
    signal: ac.signal,
  })
  setTimeout(() => ac.abort(), 50)
  await assert.rejects(promise, (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR'))
})

test('macOS say 在 text 前传 -- 分隔符，且 CLI 使用 --text= 避免选项注入', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-tts-opt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dumpFile = path.join(dir, 'args.json')
  const fakeCli = path.join(dir, 'fake-cli.cjs')
  fs.writeFileSync(
    fakeCli,
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(dumpFile)}, JSON.stringify(args));
const outIdx = args.indexOf('--write-media');
if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], Buffer.alloc(256, 7));
`,
    { mode: 0o700 },
  )

  const tts = createTtsService({ dir, getSettings: () => ({ ttsEnabled: true }), edgeTtsBin: fakeCli })
  const evil = '-f /etc/passwd'
  await tts.synthesize({ text: evil })
  const cliArgs = JSON.parse(fs.readFileSync(dumpFile, 'utf8'))
  assert.ok(cliArgs.includes(`--text=${evil}`), `应使用 --text= 传参，实测: ${JSON.stringify(cliArgs)}`)

  // 清理孤儿 .tmp.txt
  const orphanTxt = path.join(tts.cacheDir, 'orphan.tmp.txt')
  fs.writeFileSync(orphanTxt, 'leftover', 'utf8')
  tts.clearCache()
  assert.equal(fs.existsSync(orphanTxt), false)

  if (process.platform === 'darwin') {
    const sayDump = path.join(dir, 'say-args.json')
    const fakeSay = path.join(dir, 'fake-say.cjs')
    fs.writeFileSync(
      fakeSay,
      `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(sayDump)}, JSON.stringify(args));
const outIdx = args.indexOf('-o');
if (outIdx >= 0) fs.writeFileSync(args[outIdx + 1], Buffer.alloc(256, 3));
`,
      { mode: 0o700 },
    )
    await synthesizeWithMacSay({
      text: evil,
      accent: 'us',
      rate: 'normal',
      sayBin: fakeSay,
      afconvertBin: '',
      tmpPath: path.join(dir, 'say-out'),
    })
    const sayArgs = JSON.parse(fs.readFileSync(sayDump, 'utf8'))
    const sepIdx = sayArgs.indexOf('--')
    assert.ok(sepIdx > 0 && sayArgs[sepIdx + 1] === evil, `say 必须在 text 前传 --，实测: ${JSON.stringify(sayArgs)}`)
  }
})

test('summarizeBankMemoryFromDb 与 summarizeBankMemory 在边界状态下语义完全一致', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-srs-sql-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const now = 1_700_000_000_000
  const entries = [
    { word: 'alpha', meaning: '甲' },
    { word: 'beta', meaning: '乙' },
    { word: 'gamma', meaning: '丙' },
    { word: 'delta', meaning: '丁' },
    { word: 'epsilon', meaning: '戊' },
    { word: 'RÉSUMÉ', meaning: '简历' },
    { word: 'Café', meaning: '咖啡馆' },
  ]
  const bankId = 'wb-test-sql-agg'
  writeWordBankToDb(getDb(dir), { id: bankId, name: 'Test', entries }, { kind: 'custom' })

  const memMap = {
    alpha: { state: 'review', stability: 95, difficulty: 3, dueAt: null, lastAt: now - 1000, reps: 5, lapses: 0, mastered: true, fsrs: 6 },
    beta: { state: 'learning', stability: 0.5, difficulty: 5, dueAt: now - 10, lastAt: now - 20, reps: 1, lapses: 1, mastered: false, fsrs: 6 },
    gamma: { state: 'review', stability: 5, difficulty: 4, dueAt: now + 86400_000, lastAt: now - 1000, reps: 2, lapses: 0, mastered: false, fsrs: 6 },
    delta: { state: 'review', stability: 3, difficulty: 4, dueAt: now, lastAt: now - 1000, reps: 2, lapses: 0, mastered: false, fsrs: 6 },
    'résumé': { state: 'learning', stability: 1, difficulty: 5, dueAt: now - 5, lastAt: now - 10, reps: 1, lapses: 0, mastered: false, fsrs: 6 },
  }
  for (const [k, m] of Object.entries(memMap)) {
    upsertWordMemory(dir, k, m)
  }

  const sqlStats = summarizeBankMemoryFromDb(dir, bankId, now)
  const jsStats = summarizeBankMemory(entries, memMap, now)
  assert.deepEqual(sqlStats, jsStats)
  assert.deepEqual(sqlStats, { total: 7, due: 3, learning: 4, mastered: 1, unseen: 2 })
})

test('wordService 词库已失效时 markMastered 回退内置词库返回有效 srsStats', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-bank-fallback-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  writeWordBankId(dir, 'wb-deleted-999')
  const wordSvc = createWordService({ dir, onWordChange: () => {} })
  const res = wordSvc.markMastered({ word: 'abandon' })
  assert.equal(res.ok, true)
  assert.ok(res.body.srsStats.total > 0, `回退内置词库后 total 应 > 0，实测: ${JSON.stringify(res.body.srsStats)}`)
  assert.ok(res.body.srsStats.mastered >= 1)
})

test('ttsService 共享 in-flight 消费者时单方取消不中止其他消费者且保留去重', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-tts-shared-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const slowCli = path.join(dir, 'slow-cli.cjs')
  const countFile = path.join(dir, 'calls.log')
  fs.writeFileSync(
    slowCli,
    `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(${JSON.stringify(countFile)}, '1\\n');
const args = process.argv.slice(2);
const outIdx = args.indexOf('--write-media');
setTimeout(() => fs.writeFileSync(args[outIdx + 1], Buffer.alloc(256, 9)), 200);
`,
    { mode: 0o700 },
  )
  const tts = createTtsService({ dir, getSettings: () => ({ ttsEnabled: true }), edgeTtsBin: slowCli })
  t.after(() => tts.close())
  const ac1 = new AbortController()
  const ac2 = new AbortController()
  const p1 = tts.synthesize({ text: 'shared word' }, false, { signal: ac1.signal })
  const p2 = tts.synthesize({ text: 'shared word' }, false, { signal: ac2.signal })
  setTimeout(() => ac1.abort(), 30)
  await assert.rejects(p1, { name: 'AbortError' })
  // 消费者 1 取消后、消费者 2 仍在等待时，消费者 3 加入应继续复用同一 in-flight 任务
  const p3 = tts.synthesize({ text: 'shared word' }, false)
  const [r2, r3] = await Promise.all([p2, p3])
  assert.equal(r2.buffer.length, 256)
  assert.equal(r3.buffer.length, 256)
  const calls = fs.readFileSync(countFile, 'utf8').trim().split('\n').filter(Boolean).length
  assert.equal(calls, 1, `应仅触发 1 次 CLI 合成，实测: ${calls}`)
})

test('/data/clear 清理全部或清除记忆时同步调用 word.clearQuestion()', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eg-clear-q-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let cleared = 0
  const routes = createCoreRoutes({
    ctx: { get: () => null },
    conf: { level: 'B1' },
    dir,
    settings: { get: () => ({ settings: {} }), update: () => ({ settings: {} }) },
    coach: { notifyCleared: () => {}, onSettingsChange: () => {} },
    weekly: { notifyCleared: () => {}, setSubscribed: async () => {}, getQuickSummary: () => ({}) },
    word: { clearQuestion: () => { cleared += 1 }, onSettingsChange: () => {} },
    getSummary: () => ({}),
  })
  const clearRoute = routes.find((r) => r.method === 'POST' && r.path === '/data/clear')
  assert.ok(clearRoute)

  const invoke = async (bodyObj) => {
    const req = makeFakeReq()
    const res = {
      statusCode: 0,
      headers: {},
      setHeader(k, v) { this.headers[k] = v },
      end() {},
    }
    const p = clearRoute.handler({ req, res })
    const buf = Buffer.from(JSON.stringify(bodyObj), 'utf8')
    req.emit('data', buf)
    req.readableEnded = true
    req.emit('end')
    await p
  }

  await invoke({ range: '30d', clearMemory: false })
  assert.equal(cleared, 0)
  await invoke({ range: '30d', clearMemory: true })
  assert.equal(cleared, 1)
  await invoke({ range: 'all', clearMemory: false })
  assert.equal(cleared, 2)
})
