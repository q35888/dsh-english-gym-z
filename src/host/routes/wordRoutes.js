import { readBody, sendJson, sendServiceResult } from '#host/http.js'

export function createWordRoutes({ word, getSummary }) {
  return [
    {
      method: 'GET',
      path: '/wordbanks',
      handler: ({ res }) => sendJson(res, 200, word.listBanks()),
    },
    {
      method: 'POST',
      path: '/wordbanks/preview',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, word.previewImport(body && body.content))
      },
    },
    {
      method: 'POST',
      path: '/wordbanks/import',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = word.importBank({ name: body && body.name, filename: body && body.filename, content: body && body.content })
        return sendServiceResult(res, result, () => ({ summary: getSummary() }))
      },
    },
    {
      method: 'POST',
      path: '/wordbanks/active',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = word.setActiveBank(body && body.id)
        return sendServiceResult(res, result, () => ({ summary: getSummary() }))
      },
    },
    {
      method: 'POST',
      path: '/wordbanks/delete',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = word.deleteBank(body && body.id)
        return sendServiceResult(res, result, () => ({ summary: getSummary() }))
      },
    },
    {
      method: 'POST',
      path: '/word/next',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, word.nextWord({ mode: body?.mode, learning: body?.learning, guidedId: body?.guidedId }))
      },
    },
    {
      method: 'POST',
      path: '/word/check',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = word.checkWord(body || {})
        return sendJson(res, 200, { ...result, summary: getSummary({ wordSrs: result.srsStats }) })
      },
    },
    {
      method: 'POST',
      path: '/word/rate',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = word.rateWord(body || {})
        return sendServiceResult(res, result, () => ({
          summary: getSummary({ wordSrs: result.body && result.body.srsStats }),
        }))
      },
    },
    {
      method: 'POST',
      path: '/word/master',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = word.markMastered(body || {})
        return sendServiceResult(res, result, () => ({
          summary: getSummary({ wordSrs: result.body && result.body.srsStats }),
        }))
      },
    },
    {
      method: 'POST',
      path: '/word/morpheme',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, await word.explainMorpheme(body || {}))
      },
    },
    {
      method: 'POST',
      path: '/word/affix-family',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, word.getAffixFamily(body || {}))
      },
    },
  ]
}
