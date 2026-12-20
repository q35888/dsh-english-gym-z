import { hasLlm } from '#core/llm.js'
import { buildDashboardFromDb } from '#features/activity/activityService.js'
import { executeCleanup, previewCleanup } from '#features/maintenance/maintenanceService.js'
import { listLearningModels, validateLearningModel } from '#features/settings/settingsModels.js'
import { readBody, sendJson } from '#host/http.js'

export function createCoreRoutes({ ctx, conf, dir, settings, coach, weekly, word, getSummary }) {
  return [
    {
      method: 'GET',
      path: '/',
      handler: ({ res }) => sendJson(res, 200, { ok: true, llm: hasLlm(ctx), level: conf.level }),
    },
    {
      method: 'GET',
      path: '/health',
      handler: ({ res }) => sendJson(res, 200, { ok: true, llm: hasLlm(ctx), level: conf.level }),
    },
    {
      method: 'GET',
      path: '/state',
      handler: ({ url, res }) => {
        const sessionId = (url && url.searchParams && url.searchParams.get('sessionId')) || ''
        return sendJson(res, 200, getSummary({ sessionId }))
      },
    },
    {
      method: 'GET',
      path: '/dashboard',
      handler: ({ res }) => sendJson(res, 200, buildDashboardFromDb(dir)),
    },
    {
      method: 'POST',
      path: '/data/preview',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        return sendJson(res, 200, previewCleanup(dir, body || {}))
      },
    },
    {
      method: 'POST',
      path: '/data/clear',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        const result = executeCleanup(dir, body || {})
        if (body && (body.range === 'all' || body.clearMemory === true)) {
          word.clearQuestion()
        }
        if (result && result.removed && result.removed.coachEntries > 0) {
          coach.notifyCleared()
        }
        if (result && result.removed && result.removed.weeklyReports > 0) {
          weekly.notifyCleared()
        }
        return sendJson(res, 200, { ...result, summary: getSummary() })
      },
    },
    {
      method: 'GET',
      path: '/models',
      handler: async ({ url, res }) => sendJson(res, 200, await listLearningModels(ctx, url.searchParams.get('provider'))),
    },
    {
      method: 'GET',
      path: '/settings',
      handler: ({ res }) => sendJson(res, 200, settings.get()),
    },
    {
      method: 'POST',
      path: '/settings',
      handler: async ({ req, res }) => {
        const body = await readBody(req)
        if (body?.learningModel !== undefined) await validateLearningModel(ctx, body.learningModel)
        const prevSettings = settings.get().settings
        if (body && typeof body.weeklyReport === 'boolean') {
          const curEnabled = Boolean(prevSettings.weeklyReport)
          if (body.weeklyReport !== curEnabled) {
            await weekly.setSubscribed(body.weeklyReport, { syncSetting: false })
          }
        }
        const updated = settings.update(body || {})
        word.onSettingsChange(prevSettings, updated.settings)
        if (
          updated.settings.liveCoach !== prevSettings.liveCoach ||
          updated.settings.liveCoachMode !== prevSettings.liveCoachMode
        ) {
          coach.onSettingsChange(updated.settings)
        }
        return sendJson(res, 200, { ...updated, weekly: weekly.getQuickSummary() })
      },
    },
  ]
}
