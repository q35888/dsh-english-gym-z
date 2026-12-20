import { HttpError } from '#core/errors.js'

/** Minimal Node request/response helpers for the widget's JSON & SSE API. */

export const MAX_BODY_BYTES = 5_000_000

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    let settled = false

    const finishResolve = (val) => {
      if (settled) return
      settled = true
      resolve(val)
    }

    const finishReject = (err) => {
      if (settled) return
      settled = true
      reject(err)
    }

    req.on('data', (chunk) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      bytes += buf.length
      if (bytes > MAX_BODY_BYTES) {
        chunks.length = 0
        if (typeof req.resume === 'function') req.resume()
        finishReject(new HttpError(413, '请求体过大，单次上传不能超过 5MB'))
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (settled) return
      // 全部 chunk 拼合后再统一按 UTF-8 解码，避免多字节字符跨包截断损坏。
      const data = chunks.length ? Buffer.concat(chunks, bytes).toString('utf8') : ''
      if (!data.trim()) {
        finishResolve({})
        return
      }
      try {
        finishResolve(JSON.parse(data))
      } catch {
        finishReject(new HttpError(400, '请求体 JSON 格式无效'))
      }
    })
    req.on('error', (err) => finishReject(new HttpError(400, (err && err.message) || '请求体读取失败')))
    req.on('aborted', () => finishReject(new HttpError(400, '请求已中断')))
    req.on('close', () => {
      if (!req.readableEnded) finishReject(new HttpError(400, '请求连接已提前关闭'))
    })
  })
}

export function sendJson(res, status, obj) {
  let body
  try {
    body = JSON.stringify(obj)
  } catch {
    body = JSON.stringify({ error: 'serialization failed' })
  }
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

export function sendBinary(res, status, buffer, contentType = 'application/octet-stream', extraHeaders = null) {
  const payload = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '')
  res.statusCode = status
  res.setHeader('content-type', contentType)
  res.setHeader('content-length', String(payload.length))
  res.setHeader('cache-control', 'private, max-age=86400')
  if (extraHeaders && typeof extraHeaders === 'object') {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v !== undefined && v !== null) res.setHeader(k, String(v))
    }
  }
  res.end(payload)
}

export function sendServiceResult(res, result, extraOnSuccess = null) {
  if (!result || !result.ok) {
    return sendJson(res, (result && result.status) || 400, (result && result.body) || { error: 'request failed' })
  }
  const extra = typeof extraOnSuccess === 'function' ? extraOnSuccess() : extraOnSuccess
  return sendJson(res, 200, extra ? { ...result.body, ...extra } : result.body)
}

export function startSse(res) {
  res.statusCode = 200
  res.setHeader('content-type', 'text/event-stream; charset=utf-8')
  res.setHeader('cache-control', 'no-cache, no-transform')
  res.setHeader('connection', 'keep-alive')
  res.setHeader('x-accel-buffering', 'no')
  if (res.socket && typeof res.socket.setNoDelay === 'function') res.socket.setNoDelay(true)
  if (typeof res.flushHeaders === 'function') res.flushHeaders()
  if (!res.writableEnded && !res.destroyed) {
    res.write(': ok\n\n')
    if (typeof res.flush === 'function') res.flush()
  }
}

export function sendSse(res, event, data) {
  if (!res || res.writableEnded || res.destroyed) return
  let json
  try {
    json = JSON.stringify(data)
  } catch {
    json = '{}'
  }
  res.write(`event: ${event}\ndata: ${json}\n\n`)
  if (typeof res.flush === 'function') res.flush()
}
