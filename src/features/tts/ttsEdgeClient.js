import crypto from 'node:crypto'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import tls from 'node:tls'
import { detectSystemProxy, invalidateSystemProxyCache } from './ttsLocalSpeech.js'

const WIN_EPOCH = 11644473600n
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
const CHROMIUM_FULL_VERSION = '143.0.3650.75'
const CHROMIUM_MAJOR_VERSION = CHROMIUM_FULL_VERSION.split('.')[0]
const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`
const DEFAULT_WSS_HOST = 'speech.platform.bing.com'
const DEFAULT_WSS_PORT = 443
const DEFAULT_WSS_PATH =
  `/consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`
const USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ` +
  `(KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 ` +
  `Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`

// 微软 Edge ReadAloud v2 Sec-MS-GEC 预计算常量（对齐 FIPS 180-4 与 CS64 校验）
const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]
const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a,
  0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
]
const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba,
  0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33,
  0xd258b060, 0x72766564,
]
const SHA256_RC = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]
const SHA256_BLOCK_CONST = SHA256_RC.map((v, i) => (i === 14 ? 0xc9dc06a7 : v))
const CS64_COEFFS = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
]

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_CHUNK_BYTES = 4096

let clockSkewSeconds = 0
let cachedPrefix = ''
let cachedInitState = null

function rotr(v, n) {
  return ((v >>> n) | (v << (32 - n))) >>> 0
}

function rol16(v) {
  return ((v << 16) | (v >>> 16)) >>> 0
}

function sigma0(v) {
  return ((v >>> 7) ^ (v << 25) ^ (v >>> 18) ^ (v << 14) ^ (v >>> 3)) >>> 0
}

function sigma1(v) {
  return ((v >>> 17) ^ (v << 15) ^ (v >>> 19) ^ (v << 13) ^ (v >>> 10)) >>> 0
}

function sha256Rounds(st, words, first = 0) {
  let [a, b, c, d, e, f, g, h] = st
  const rc = first === 14 ? SHA256_BLOCK_CONST : SHA256_RC
  for (let i = first; i < 64; i += 1) {
    const s1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0
    const ch = (g ^ (e & (f ^ g))) >>> 0
    const t1 = (h + s1 + ch + rc[i] + words[i]) >>> 0
    const s0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0
    const maj = ((a & b) | (c & (a | b))) >>> 0
    const t2 = (s0 + maj) >>> 0
    h = g
    g = f
    f = e
    e = (d + t1) >>> 0
    d = c
    c = b
    b = a
    a = (t1 + t2) >>> 0
  }
  return [a, b, c, d, e, f, g, h]
}

function expandSchedule(words, first = 16) {
  for (let i = first; i < 64; i += 1) {
    words[i] = (sigma1(words[i - 2]) + words[i - 7] + sigma0(words[i - 15]) + words[i - 16]) >>> 0
  }
}

// 前 57 字节盐与时间戳前 7 字节固定，缓存其 SHA-256 中间状态以减少重复轮次。
function sha256Init(prefix7) {
  const key = prefix7.toString('ascii')
  if (cachedPrefix === key && cachedInitState) return cachedInitState
  const words = new Array(64).fill(0)
  words[14] = (prefix7[0] << 16) | (prefix7[1] << 8) | prefix7[2]
  words[15] = ((prefix7[3] << 24) | (prefix7[4] << 16) | (prefix7[5] << 8) | prefix7[6]) >>> 0
  for (let i = 16; i < 30; i += 1) {
    let v = SHA256_SCHEDULE[i - 16]
    if (i - 2 >= 14) {
      v = (v + (i === 16 ? (sigma1(words[i - 2]) ^ 0x000b92c0) : sigma1(words[i - 2]))) >>> 0
    }
    if (i - 7 >= 14) v = (v + words[i - 7]) >>> 0
    if (i - 15 >= 14) {
      v = (v + (i === 29 ? (sigma0(words[i - 15]) ^ 0x059c0b80) : sigma0(words[i - 15]))) >>> 0
    }
    words[i] = v >>> 0
  }
  words[30] = (
    sigma1(words[28]) +
    words[23] +
    sigma0(words[15]) +
    words[14] +
    0xc9dc06a7 -
    SHA256_RC[14]
  ) >>> 0
  expandSchedule(words, 31)
  const w = sha256Rounds(SHA256_STATE, words, 14)
  cachedPrefix = key
  cachedInitState = SHA256_INITIAL.map((x, i) => (x + w[i]) >>> 0)
  return cachedInitState
}

function tokenHash(buf) {
  const len = 57 + buf.length
  const rem = buf.subarray(7)
  const padZero = ((55 - len) % 64 + 64) % 64
  const padded = Buffer.alloc(rem.length + 1 + padZero + 8)
  rem.copy(padded, 0)
  padded[rem.length] = 0x80
  padded.writeBigUInt64BE(BigInt(len) * 8n, padded.length - 8)

  let state = sha256Init(buf.subarray(0, 7))
  for (let off = 0; off < padded.length; off += 64) {
    const words = new Array(64)
    for (let j = 0; j < 16; j += 1) words[j] = padded.readUInt32BE(off + j * 4)
    expandSchedule(words, 16)
    const w = sha256Rounds(state, words, 0)
    state = state.map((x, i) => (x + w[i]) >>> 0)
  }

  const digest = Buffer.alloc(32)
  state.forEach((x, i) => digest.writeUInt32BE(x, i * 4))

  const keyA = (digest.readUInt32LE(0) | 1) >>> 0
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0
  const factors = [Math.imul(keyA, 0x82893933) >>> 0, Math.imul(keyB, 0x82893933) >>> 0]
  const terms = CS64_COEFFS.map(([c], i) => Math.imul(c, factors[i % 2]) >>> 0)
  const offsets = CS64_COEFFS.map(([, o]) => o >>> 0)

  const prefixed = Buffer.concat([Buffer.from([0]), buf])
  const padLen = (-prefixed.length) & 3
  const pbuf = padLen ? Buffer.concat([prefixed, Buffer.alloc(padLen)]) : prefixed
  const wlen = pbuf.length / 4 + ((pbuf.length / 4) % 2)

  for (let idx = 0; idx < wlen; idx += 1) {
    const word = idx * 4 + 4 <= pbuf.length ? pbuf.readUInt32LE(idx * 4) : 0
    let term = Math.imul(word, idx % 2 === 0 ? keyA : keyB) >>> 0
    let offset = Math.imul(rol16(word), idx % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0
    if (idx === 0) {
      term = (term + Math.imul(0xf2f90b1a, factors[0])) >>> 0
      offset = (offset + 0x0b1a0000) >>> 0
    }
    terms.push(term)
    offsets.push(offset)
  }

  let swapAcc = 0
  let swapLast = 0
  let st = 0
  let acc = 0
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i]
    const y = terms[i + 1]
    let t = rol16((offsets[i] + x) >>> 0)
    let q = Math.imul(t, 0x76f50f34) >>> 0
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0

    t = rol16((offsets[i + 1] + y) >>> 0)
    q = Math.imul(t, 0x1881ce3c) >>> 0
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0
    swapAcc = (swapAcc + swapLast) >>> 0

    st = (Math.imul(st, keyA) + x) >>> 0
    st = Math.imul(rol16(st), 0xcf98b111) >>> 0
    st = Math.imul(rol16(st), 0x87085b9f) >>> 0
    st = Math.imul(rol16(st), 0x12ceb96d) >>> 0
    st = Math.imul(rol16(st), 0x257e1d83) >>> 0
    acc = (acc + st) >>> 0

    t = (Math.imul(st, keyB) + y) >>> 0
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0
    st = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0
    acc = (acc + st) >>> 0
  }

  const out = Buffer.alloc(8)
  out.writeUInt32LE((swapLast ^ st) >>> 0, 0)
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4)
  return `${out.toString('hex').toUpperCase()}-${digest.toString('hex').toUpperCase()}`
}

/** 生成微软 Edge ReadAloud v2 Sec-MS-GEC 令牌。 */
export function generateSecMsGec(unixSeconds = Date.now() / 1000 + clockSkewSeconds) {
  let ticks = BigInt(Math.floor(unixSeconds)) + WIN_EPOCH
  ticks -= ticks % 300n
  ticks *= 10000000n
  return tokenHash(Buffer.from(`${ticks}${TRUSTED_CLIENT_TOKEN}`, 'ascii'))
}

export function resetEdgeClockSkew() {
  clockSkewSeconds = 0
}

export function getEdgeClockSkew() {
  return clockSkewSeconds
}

/** 清理服务端不兼容的 ASCII 控制字符。 */
export function sanitizeEdgeText(raw) {
  const s = String(raw == null ? '' : raw)
  let out = ''
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if ((code >= 0 && code <= 8) || code === 11 || code === 12 || (code >= 14 && code <= 31)) {
      out += ' '
    } else {
      out += s[i]
    }
  }
  return out
}

/** 按 UTF-8 字节上限安全切分文本，避免截断多字节字符。 */
export function splitUtf8Chunks(raw, maxBytes = MAX_CHUNK_BYTES) {
  const clean = sanitizeEdgeText(raw).trim()
  if (!clean) return []
  const chunks = []
  let remaining = clean
  while (Buffer.byteLength(remaining, 'utf8') > maxBytes) {
    const buf = Buffer.from(remaining, 'utf8')
    // 找到不超过 maxBytes 的最大完整 UTF-8 字符边界
    let end = maxBytes
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
    const slice = buf.subarray(0, end).toString('utf8')
    let splitAt = slice.lastIndexOf('\n')
    if (splitAt <= 0) splitAt = slice.lastIndexOf(' ')
    let head
    if (splitAt > 0) {
      head = slice.slice(0, splitAt).trim()
      remaining = remaining.slice(splitAt).trim()
    } else {
      // 无空格可断时按 Unicode 码点退回一个字符，绝不截断 UTF-16 代理对或陷入死循环。
      const chars = [...slice]
      const cut = Math.max(1, chars.length - 1)
      head = chars.slice(0, cut).join('').trim()
      remaining = remaining.slice(head.length).trim()
    }
    if (head) chunks.push(head)
  }
  if (remaining) chunks.push(remaining)
  return chunks
}

export function escapeXml(raw) {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function buildSsml({ text, voice, rate = '+0%', pitch = '+0Hz', volume = '+0%' }) {
  return (
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'>" +
    `<voice name='${escapeXml(voice)}'>` +
    `<prosody pitch='${escapeXml(pitch)}' rate='${escapeXml(rate)}' volume='${escapeXml(volume)}'>` +
    `${escapeXml(text)}` +
    '</prosody></voice></speak>'
  )
}

function isNoProxyHost(host, noProxyRaw) {
  if (!noProxyRaw) return false
  const target = String(host || '').toLowerCase()
  for (const part of String(noProxyRaw).split(',')) {
    const rule = part.trim().toLowerCase()
    if (!rule) continue
    if (rule === '*') return true
    const clean = rule.replace(/^\*?\./, '')
    if (target === clean || target.endsWith(`.${clean}`)) return true
  }
  return false
}

/** 从环境变量解析 HTTP(S) 代理配置，尊重 NO_PROXY。 */
export function resolveProxyConfig(env = process.env, targetHost = DEFAULT_WSS_HOST, targetPort = DEFAULT_WSS_PORT) {
  const noProxy = env.no_proxy || env.NO_PROXY || ''
  if (isNoProxyHost(targetHost, noProxy)) return null
  const raw = env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY || env.http_proxy || env.HTTP_PROXY || ''
  const trimmed = String(raw).trim()
  if (!trimmed) return null
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80)
    const headers = { Host: `${targetHost}:${targetPort}` }
    if (u.username || u.password) {
      const cred = `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`
      headers['Proxy-Authorization'] = `Basic ${Buffer.from(cred, 'utf8').toString('base64')}`
    }
    return {
      protocol: u.protocol,
      hostname: u.hostname,
      port,
      headers,
    }
  } catch {
    return null
  }
}

function makeAbortError() {
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

function makeConnResetError(message) {
  const err = new Error(message)
  err.code = 'ECONNRESET'
  return err
}

/** 构造客户端发往服务端的 RFC 6455 掩码帧。 */
export function encodeWsFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload)
  const len = data.length
  let header
  if (len < 126) {
    header = Buffer.alloc(6)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | len
    crypto.randomBytes(4).copy(header, 2)
  } else if (len < 65536) {
    header = Buffer.alloc(8)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 126
    header.writeUInt16BE(len, 2)
    crypto.randomBytes(4).copy(header, 4)
  } else {
    header = Buffer.alloc(14)
    header[0] = 0x80 | opcode
    header[1] = 0x80 | 127
    header.writeBigUInt64BE(BigInt(len), 2)
    crypto.randomBytes(4).copy(header, 10)
  }
  const mask = header.subarray(header.length - 4)
  const masked = Buffer.allocUnsafe(len)
  for (let i = 0; i < len; i += 1) masked[i] = data[i] ^ mask[i & 3]
  return Buffer.concat([header, masked])
}

function formatUtcTimestamp() {
  return new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)')
}

function openProxyTunnel(proxy, targetHost, targetPort, remainingMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError())
    const transport = proxy.protocol === 'https:' ? https : http
    let settled = false
    let timer = null

    const finish = (err, socket) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) {
        req.destroy()
        reject(err)
      } else {
        resolve(socket)
      }
    }

    const onAbort = () => finish(makeAbortError())
    signal?.addEventListener('abort', onAbort, { once: true })

    const req = transport.request({
      host: proxy.hostname,
      port: proxy.port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers: proxy.headers,
    })
    timer = setTimeout(() => finish(new Error('proxy tunnel timeout')), Math.max(500, remainingMs))
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        return finish(new Error(`proxy connect rejected (${res.statusCode})`))
      }
      finish(null, socket)
    })
    // 代理返回 407/403/502 等普通 HTTP 响应时不触发 connect，需立即释放并失败。
    req.on('response', (res) => {
      res.resume()
      finish(new Error(`proxy connect rejected (${res.statusCode || 'unknown'})`))
    })
    req.on('error', (err) => finish(err))
    req.end()
  })
}

function connectSocket({ host, port, useTls, proxy, timeoutMs, signal }) {
  if (proxy) {
    return openProxyTunnel(proxy, host, port, timeoutMs, signal).then(
      (tunnelSocket) => {
        if (!useTls) return tunnelSocket
        return new Promise((resolve, reject) => {
          if (signal?.aborted) {
            tunnelSocket.destroy()
            return reject(makeAbortError())
          }
          const tlsSock = tls.connect({ socket: tunnelSocket, servername: host })
          let settled = false
          const finish = (err) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', onAbort)
            if (err) {
              tlsSock.destroy()
              reject(err)
            } else {
              resolve(tlsSock)
            }
          }
          const onAbort = () => finish(makeAbortError())
          const timer = setTimeout(() => finish(new Error('tls handshake timeout')), Math.max(500, timeoutMs))
          signal?.addEventListener('abort', onAbort, { once: true })
          tlsSock.once('secureConnect', () => finish(null))
          tlsSock.once('error', (err) => finish(err))
          tlsSock.once('close', () => finish(makeConnResetError('connection closed during tls handshake')))
        })
      },
      (proxyErr) => {
        if (signal?.aborted) throw makeAbortError()
        // 本地环境变量里可能留有失效代理，自动回退直连再试一次。
        return connectSocket({ host, port, useTls, proxy: null, timeoutMs, signal }).catch(() => {
          throw proxyErr
        })
      },
    )
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError())
    const sock = useTls
      ? tls.connect({ host, port, servername: host })
      : net.connect({ host, port })
    let settled = false
    const finish = (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (err) {
        sock.destroy()
        reject(err)
      } else {
        resolve(sock)
      }
    }
    const onAbort = () => finish(makeAbortError())
    const timer = setTimeout(() => finish(new Error('socket connect timeout')), Math.max(500, timeoutMs))
    signal?.addEventListener('abort', onAbort, { once: true })
    sock.once(useTls ? 'secureConnect' : 'connect', () => finish(null))
    sock.once('error', (err) => finish(err))
    sock.once('close', () => finish(makeConnResetError('connection closed before connect')))
  })
}

function synthesizeChunk({
  text,
  voice,
  rate,
  host,
  port,
  basePath,
  useTls,
  proxy,
  timeoutMs,
  signal,
}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError())
    const connId = crypto.randomUUID().replace(/-/g, '')
    const secMsGec = generateSecMsGec()
    const sep = basePath.includes('?') ? '&' : '?'
    const reqPath =
      `${basePath}${sep}ConnectionId=${connId}` +
      `&Sec-MS-GEC=${secMsGec}` +
      `&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`
    const wsKey = crypto.randomBytes(16).toString('base64')
    const expectedAccept = crypto.createHash('sha1').update(wsKey + WS_GUID).digest('base64')
    const muid = crypto.randomBytes(16).toString('hex').toUpperCase()
    const hostHeader = (useTls && port === 443) || (!useTls && port === 80) ? host : `${host}:${port}`

    const upgradeHeaders = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsKey}`,
      'Sec-WebSocket-Version: 13',
      'Pragma: no-cache',
      'Cache-Control: no-cache',
      'Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
      'Accept-Language: en-US,en;q=0.9',
      `Cookie: muid=${muid};`,
      `User-Agent: ${USER_AGENT}`,
      '',
      '',
    ].join('\r\n')

    let settled = false
    let sock = null
    let timer = null

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener('abort', onAbort)
    }

    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      if (sock) sock.destroy()
      reject(err)
    }

    const succeed = (audioBuf) => {
      if (settled) return
      settled = true
      cleanup()
      if (sock) sock.end()
      resolve(audioBuf)
    }

    const onAbort = () => fail(makeAbortError())
    signal?.addEventListener('abort', onAbort, { once: true })
    timer = setTimeout(() => fail(new Error('edge tts timeout')), timeoutMs)

    connectSocket({ host, port, useTls, proxy, timeoutMs, signal }).then(
      (connected) => {
        if (settled) {
          connected.destroy()
          return
        }
        sock = connected
        let rawBuf = Buffer.alloc(0)
        let upgraded = false
        let fragOp = 0
        let fragParts = []
        const audioChunks = []

        const handleMessage = (opcode, payload) => {
          if (opcode === 0x1) {
            const msg = payload.toString('utf8')
            if (/\bPath\s*:\s*turn\.end\b/i.test(msg)) {
              succeed(Buffer.concat(audioChunks))
            }
          } else if (opcode === 0x2) {
            if (payload.length < 2) return fail(new Error('malformed audio frame'))
            const headerLen = payload.readUInt16BE(0)
            if (2 + headerLen > payload.length) return fail(new Error('invalid audio header length'))
            const headers = payload.subarray(2, 2 + headerLen).toString('utf8')
            if (/\bPath\s*:\s*audio\b/i.test(headers)) {
              const audio = payload.subarray(2 + headerLen)
              if (audio.length > 0) audioChunks.push(audio)
            }
          } else if (opcode === 0x9) {
            try {
              sock.write(encodeWsFrame(0x0a, payload))
            } catch {
              /* ignore */
            }
          } else if (opcode === 0x8) {
            fail(new Error('remote closed websocket'))
          }
        }

        const parseFrames = () => {
          while (rawBuf.length >= 2) {
            const b0 = rawBuf[0]
            const b1 = rawBuf[1]
            const fin = (b0 & 0x80) !== 0
            const opcode = b0 & 0x0f
            const masked = (b1 & 0x80) !== 0
            let len = b1 & 0x7f
            let offset = 2
            if (len === 126) {
              if (rawBuf.length < 4) return
              len = rawBuf.readUInt16BE(2)
              offset = 4
            } else if (len === 127) {
              if (rawBuf.length < 10) return
              len = Number(rawBuf.readBigUInt64BE(2))
              offset = 10
            }
            const total = offset + (masked ? 4 : 0) + len
            if (rawBuf.length < total) return

            let payload = rawBuf.subarray(offset + (masked ? 4 : 0), total)
            if (masked) {
              const mask = rawBuf.subarray(offset, offset + 4)
              const unmasked = Buffer.allocUnsafe(len)
              for (let i = 0; i < len; i += 1) unmasked[i] = payload[i] ^ mask[i & 3]
              payload = unmasked
            }
            rawBuf = rawBuf.subarray(total)

            // RFC 6455: 控制帧可穿插在分片消息中，单独处理而不打断正在重组的数据帧。
            if (opcode >= 0x8) {
              handleMessage(opcode, payload)
              if (settled) return
              continue
            }
            if (opcode !== 0x0) {
              fragOp = opcode
              fragParts = [payload]
            } else {
              fragParts.push(payload)
            }
            if (fin && fragOp) {
              const full = fragParts.length === 1 ? fragParts[0] : Buffer.concat(fragParts)
              const op = fragOp
              fragOp = 0
              fragParts = []
              handleMessage(op, full)
              if (settled) return
            }
          }
        }

        sock.on('data', (chunk) => {
          if (settled) return
          rawBuf = rawBuf.length ? Buffer.concat([rawBuf, chunk]) : chunk
          if (!upgraded) {
            const headerEnd = rawBuf.indexOf('\r\n\r\n')
            if (headerEnd === -1) return
            const head = rawBuf.subarray(0, headerEnd).toString('utf8')
            const lines = head.split('\r\n')
            const statusLine = lines[0] || ''
            const statusCode = Number((statusLine.split(/\s+/)[1] || '0'))

            if (statusCode === 403) {
              // 系统时钟偏差会导致微软拒绝 Sec-MS-GEC，按响应头 Date 自动校正并重试。
              const dateLine = lines.find((l) => /^date\s*:/i.test(l))
              if (dateLine) {
                const serverMs = Date.parse(dateLine.slice(dateLine.indexOf(':') + 1).trim())
                if (Number.isFinite(serverMs)) {
                  // 直接覆盖偏移量，避免连续 403（限流/拦截）导致偏移倍增。
                  clockSkewSeconds = serverMs / 1000 - Date.now() / 1000
                }
              }
              return fail(new Error('edge tts rejected (403)'))
            }
            if (statusCode !== 101) {
              return fail(new Error(`edge tts upgrade failed (${statusCode || 'unknown'})`))
            }
            const acceptLine = lines.find((l) => /^sec-websocket-accept\s*:/i.test(l))
            const acceptVal = acceptLine ? acceptLine.slice(acceptLine.indexOf(':') + 1).trim() : ''
            if (!acceptVal || acceptVal !== expectedAccept) {
              return fail(new Error('websocket accept mismatch'))
            }

            upgraded = true
            rawBuf = rawBuf.subarray(headerEnd + 4)

            const ts = formatUtcTimestamp()
            const configFrame =
              `X-Timestamp:${ts}\r\n` +
              'Content-Type:application/json; charset=utf-8\r\n' +
              'Path:speech.config\r\n\r\n' +
              '{"context":{"synthesis":{"audio":{"metadataoptions":{' +
              '"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"true"},' +
              '"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n'
            const ssml = buildSsml({ text, voice, rate })
            const ssmlFrame =
              `X-RequestId:${connId}\r\n` +
              'Content-Type:application/ssml+xml\r\n' +
              `X-Timestamp:${ts}Z\r\n` +
              'Path:ssml\r\n\r\n' +
              ssml

            sock.write(
              Buffer.concat([
                encodeWsFrame(0x1, Buffer.from(configFrame, 'utf8')),
                encodeWsFrame(0x1, Buffer.from(ssmlFrame, 'utf8')),
              ]),
            )
          }
          parseFrames()
        })

        sock.on('error', (err) => fail(err))
        sock.on('close', (hadError) => {
          if (settled) return
          const err = new Error(
            hadError || !upgraded ? 'connection reset before turn.end' : 'connection closed before turn.end',
          )
          if (hadError || !upgraded) err.code = 'ECONNRESET'
          fail(err)
        })

        sock.write(upgradeHeaders)
      },
      (err) => fail(err),
    )
  })
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(makeAbortError())
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(makeAbortError())
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function isTransientNetworkError(err) {
  const code = String(err?.code || '')
  const msg = String(err?.message || '')
  return (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'ECONNABORTED' ||
    /ECONNRESET|socket hang up|disconnected before secure TLS/i.test(msg)
  )
}

/**
 * 零依赖纯 Node.js 微软 Edge ReadAloud 客户端。
 * 跨平台（Windows / macOS / Linux）开箱即用，无需安装 Python 或外部 edge-tts CLI。
 */
export async function synthesizeWithNativeEdge({
  text,
  voice,
  rate = '+0%',
  timeoutMs = 10_000,
  signal = null,
  env = process.env,
  host = DEFAULT_WSS_HOST,
  port = DEFAULT_WSS_PORT,
  basePath = DEFAULT_WSS_PATH,
  useTls = true,
  proxy = undefined,
  systemProxy = true,
  platform = process.platform,
} = {}) {
  const chunks = splitUtf8Chunks(text)
  if (!chunks.length) throw new Error('empty tts text')

  const envProxy = proxy !== undefined ? proxy : resolveProxyConfig(env, host, port)
  let resolvedProxy = envProxy
  let fromSystemProxy = false
  if (proxy === undefined && !resolvedProxy && systemProxy) {
    const detected = await detectSystemProxy({ platform, env })
    if (detected?.url) {
      resolvedProxy = resolveProxyConfig(
        { HTTPS_PROXY: detected.url, NO_PROXY: detected.noProxy },
        host,
        port,
      )
      fromSystemProxy = Boolean(resolvedProxy)
    }
  }

  const outputs = []

  for (const chunk of chunks) {
    if (signal?.aborted) throw makeAbortError()
    const deadline = Date.now() + timeoutMs
    let audio = null
    let retries = 0
    let retriedWithoutSystemProxy = false

    while (retries <= 2) {
      const remaining = deadline - Date.now()
      if (remaining <= 200) throw new Error('edge tts timeout')
      try {
        audio = await synthesizeChunk({
          text: chunk,
          voice,
          rate,
          host,
          port,
          basePath,
          useTls,
          proxy: resolvedProxy,
          timeoutMs: remaining,
          signal,
        })
        break
      } catch (err) {
        if (signal?.aborted || err?.name === 'AbortError') throw err
        // 1. 若系统代理刚被关闭导致连接失败，清缓存后立刻回退直连重试一次。
        if (fromSystemProxy && !retriedWithoutSystemProxy) {
          fromSystemProxy = false
          retriedWithoutSystemProxy = true
          invalidateSystemProxyCache()
          resolvedProxy = null
          continue
        }
        // 2. 403 时钟偏移已按响应头 Date 校准，立即重试一次。
        if (retries < 2 && /403/.test(String(err && err.message))) {
          retries += 1
          continue
        }
        // 3. 微软边缘节点偶发 TLS ECONNRESET 时短退避重试一次。
        if (retries < 1 && isTransientNetworkError(err) && deadline - Date.now() > 600) {
          retries += 1
          await sleep(150, signal)
          continue
        }
        throw err
      }
    }
    if (!audio || audio.length < 128) {
      throw new Error('edge tts returned empty audio')
    }
    outputs.push(audio)
  }

  return Buffer.concat(outputs)
}
