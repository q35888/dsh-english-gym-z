import { closeDb, resolveDataDir } from '#core/store.js'
import { createCoachService } from '#features/coach/coachService.js'
import { createLookupService } from '#features/lookup/lookupService.js'
import { createPhraseService } from '#features/phrase/phraseService.js'
import { createReportService } from '#features/report/reportService.js'
import { createSettingsService } from '#features/settings/settingsService.js'
import { buildSummary, summarize } from '#features/summary/summaryService.js'
import { createTtsService } from '#features/tts/ttsService.js'
import { createWeeklyService } from '#features/weekly/weeklyService.js'
import { createWordService } from '#features/word/wordService.js'
import { createRouter } from './router.js'
import { createCoachRoutes } from './routes/coachRoutes.js'
import { createCoreRoutes } from './routes/coreRoutes.js'
import { createLookupRoutes } from './routes/lookupRoutes.js'
import { createPhraseRoutes } from './routes/phraseRoutes.js'
import { createReportRoutes } from './routes/reportRoutes.js'
import { createTtsRoutes } from './routes/ttsRoutes.js'
import { createWeeklyRoutes } from './routes/weeklyRoutes.js'
import { createWordRoutes } from './routes/wordRoutes.js'
import { createSseHub } from './sseHub.js'
import { registerEnglishGymTools } from './tools.js'

const API_PREFIX = '/api/english-gym'

const DEFAULTS = {
  level: 'B1',
  reportHour: 9,
  provider: '',
  model: '',
  topic: 'AI and technology',
  dataDir: '',
}

/**
 * Compose the English Gym host: feature services + declarative HTTP router + SSE hubs + optional tools.
 */
export function createEnglishGym(ctx, rawConfig) {
  const conf = { ...DEFAULTS, ...(rawConfig || {}) }
  const dir = resolveDataDir(conf)
  const settings = createSettingsService({ dir, conf })
  conf.getLearningModel = settings.getLearningModel
  const getTopic = () => settings.getTopic()
  const getReportLevel = () => settings.getReportLevel()
  const getReasoningEffort = () => settings.getReasoningEffort()

  const phrase = createPhraseService({ ctx, conf, dir, getTopic, getReasoningEffort })
  const tts = createTtsService({ dir, getSettings: () => settings.get().settings })
  const word = createWordService({ ctx, conf, dir, getReasoningEffort, prepareSpeech: tts.prepareWord })
  const lookup = createLookupService({ ctx, conf, dir, getReasoningEffort })
  const report = createReportService({ ctx, conf, dir, getTopic, getReportLevel, getReasoningEffort })
  const weekly = createWeeklyService({ ctx, conf, dir, getReasoningEffort })
  const coach = createCoachService({
    ctx,
    conf,
    dir,
    getSettings: () => settings.get().settings,
    shouldIgnoreSession: weekly.isWeeklySession,
  })

  const coachSseHub = createSseHub()
  const weeklySseHub = createSseHub()
  const offCoachEvents = coach.subscribe((event, payload) =>
    coachSseHub.broadcast(event, (meta) => coach.projectEvent(event, payload, (meta && meta.sessionId) || '')),
  )
  const offWeeklyEvents = weekly.onEvent((event, payload) => weeklySseHub.broadcast(event, payload))

  const getSummary = (opts = {}) =>
    buildSummary({
      dir,
      conf,
      weeklySvc: weekly,
      sessionId: (opts && opts.sessionId) || '',
      wordSrs: (opts && opts.wordSrs) || null,
    })

  const handler = createRouter({
    ctx,
    apiPrefix: API_PREFIX,
    routes: [
      ...createCoreRoutes({ ctx, conf, dir, settings, coach, weekly, word, getSummary }),
      ...createPhraseRoutes({ phrase, getSummary }),
      ...createWordRoutes({ word, getSummary }),
      ...createLookupRoutes({ lookup }),
      ...createReportRoutes({ report }),
      ...createCoachRoutes({ coach, sseHub: coachSseHub }),
      ...createWeeklyRoutes({ weekly, sseHub: weeklySseHub }),
      ...createTtsRoutes({ tts }),
    ],
  })

  // Host authentication is enforced by the webServer + connection before this
  // handler runs: the Host/Origin fence plus a live owner Peer (the desktop
  // session cookie) must verify, and the route fails closed otherwise. This route
  // reads/writes progress files and can trigger host model calls, so it must
  // never be anonymous.
  const route = {
    kind: 'prefix',
    path: API_PREFIX,
    auth: 'required',
    handler,
  }

  return {
    route,
    registerTools: () => registerEnglishGymTools({ ctx, conf, settings, weekly }),
    startCoachWatcher: coach.startWatcher,
    startDailyReporter: report.startDailyReporter,
    getReport: report.getReport,
    enrichReport: report.enrichReport,
    weekly,
    summarize: (state, c, d) => summarize(state, c, d, weekly),
    close: () => {
      offCoachEvents()
      offWeeklyEvents()
      coachSseHub.close()
      weeklySseHub.close()
      coach.stopWatcher()
      weekly.close()
      word.clearQuestion()
      tts.close()
      closeDb(dir)
    },
  }
}
