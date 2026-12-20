import { readBody, sendBinary, sendJson } from '#host/http.js'

export function createTtsRoutes({ tts }) {
  return [
    {
      method: 'POST',
      path: '/tts',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const ac = new AbortController()
        const onClose = () => {
          if (!res.writableEnded) ac.abort()
        }
        if (typeof res.on === 'function') res.on('close', onClose)
        try {
          const result = await tts.synthesize(body || {}, false, { signal: ac.signal })
          if (res.writableEnded || res.destroyed || ac.signal.aborted) return
          return sendBinary(res, 200, result.buffer, result.contentType, {
            'cache-control': 'private, no-store',
            'x-tts-engine': result.engine,
            'x-tts-accent': result.accent,
            'x-tts-rate': result.rate,
          })
        } catch (err) {
          if (ac.signal.aborted || res.writableEnded || res.destroyed) return
          throw err
        } finally {
          if (typeof res.off === 'function') res.off('close', onClose)
          else if (typeof res.removeListener === 'function') res.removeListener('close', onClose)
        }
      },
    },
    {
      method: 'GET',
      path: '/tts/cache',
      handler: ({ res }) => sendJson(res, 200, tts.getCacheStats()),
    },
    {
      method: 'POST',
      path: '/tts/cache/clear',
      handler: ({ res }) => sendJson(res, 200, tts.clearCache()),
    },
  ]
}
