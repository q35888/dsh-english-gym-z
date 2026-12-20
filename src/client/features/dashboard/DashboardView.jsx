import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '#client/core/api.js'
import { useIsoLayoutEffect } from '#client/core/hooks.js'
import { shallowEqual, store, useSharedSelector } from '#client/core/store.js'
import { SlidingTabs } from '#client/components/SlidingTabs.jsx'
import { buildContributionGrid, getPageItems } from './dashboardHeatmap.js'
import { DashboardHeatmapCard } from './DashboardHeatmapCard.jsx'
import { DashboardHistoryList } from './DashboardHistoryList.jsx'
import { WeeklyView } from '#client/features/weekly/WeeklyView.jsx'

// Data dashboard: GitHub-style contribution graph + paginated daily words & sentences.
const PAGE_SIZE = 5

let cachedDashboard = null
let cachedDashboardRev = 0

export function invalidateDashboardCache() {
  cachedDashboard = null
}

export function DashboardView({ open = true, active = true }) {
  const { openWeeklyRequest, dataRev, weeklyUnread } = useSharedSelector(
    (s) => ({
      openWeeklyRequest: s.openWeeklyRequest,
      dataRev: s.dataRev || 0,
      weeklyUnread: Number(s.weekly && s.weekly.unread) || 0,
    }),
    shallowEqual,
  )
  const [view, setView] = useState(() => (openWeeklyRequest ? 'weekly' : 'heatmap'))
  const lastWeeklyTickRef = useRef(openWeeklyRequest ? openWeeklyRequest.tick : 0)
  const [data, setData] = useState(() => cachedDashboard)
  const [loading, setLoading] = useState(() => !cachedDashboard)
  const [error, setError] = useState('')
  const [range, setRange] = useState('last-year')
  const [page, setPage] = useState(1)
  const [flashDay, setFlashDay] = useState('')
  const flashTimerRef = useRef(null)
  const pendingJumpRef = useRef('')
  const histHeadRef = useRef(null)
  const loadGenRef = useRef(0)
  const loadAbortRef = useRef(null)

  useEffect(() => {
    const req = openWeeklyRequest
    if (!req || !req.tick || req.tick === lastWeeklyTickRef.current) return
    lastWeeklyTickRef.current = req.tick
    setView('weekly')
  }, [openWeeklyRequest])

  useEffect(() => {
    return () => {
      clearTimeout(flashTimerRef.current)
      loadAbortRef.current?.abort()
    }
  }, [])

  const load = useCallback(async () => {
    const gen = ++loadGenRef.current
    loadAbortRef.current?.abort()
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    loadAbortRef.current = ac
    if (!cachedDashboard) setLoading(true)
    setError('')
    try {
      const next = await api('/dashboard', ac ? { signal: ac.signal } : undefined)
      if (gen !== loadGenRef.current || ac?.signal.aborted) return
      cachedDashboard = next
      cachedDashboardRev = store.dataRev || 0
      setData(next)
    } catch (e) {
      if (gen !== loadGenRef.current || ac?.signal.aborted || e?.name === 'AbortError') return
      setError(e.message || '看板加载失败')
    } finally {
      if (gen === loadGenRef.current) {
        loadAbortRef.current = null
        setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    if (dataRev !== cachedDashboardRev) invalidateDashboardCache()
    load()
  }, [dataRev, load])

  const activity = useMemo(() => {
    const map = {}
    if (data && Array.isArray(data.activity)) {
      for (const a of data.activity) map[a.day] = a
    }
    return map
  }, [data])

  const today = data ? data.today : null
  const streak = data ? data.streak || 0 : 0
  const totals = data && data.totals ? data.totals : { days: 0, words: 0, phrases: 0 }

  const years = useMemo(() => {
    const set = new Set()
    const currentYear = (today || new Date().toISOString().slice(0, 10)).slice(0, 4)
    if (/^\d{4}$/.test(currentYear)) set.add(currentYear)
    for (const key of Object.keys(activity)) {
      const y = key.slice(0, 4)
      if (/^\d{4}$/.test(y)) set.add(y)
    }
    return Array.from(set).sort((a, b) => b.localeCompare(a)).slice(0, 4)
  }, [activity, today])

  const grid = useMemo(
    () => buildContributionGrid({ todayStr: today, range, activityMap: activity }),
    [today, range, activity],
  )

  const records = useMemo(() => (data && Array.isArray(data.days) ? data.days : []), [data])
  const filteredRecords = useMemo(
    () =>
      records.filter((r) => {
        const day = String((r && r.day) || '')
        return day >= grid.startKey && day <= grid.endKey
      }),
    [records, grid.startKey, grid.endKey],
  )
  const totalPages = Math.max(1, Math.ceil(filteredRecords.length / PAGE_SIZE))
  const safePage = Math.max(1, Math.min(page, totalPages))
  const pageRecords = useMemo(
    () => filteredRecords.slice((safePage - 1) * PAGE_SIZE, safePage * PAGE_SIZE),
    [filteredRecords, safePage],
  )
  const pageItems = useMemo(() => getPageItems(totalPages, safePage), [totalPages, safePage])

  useIsoLayoutEffect(() => {
    setPage(1)
  }, [range, data])

  const scrollAndFlash = useCallback((day) => {
    try {
      const el = document.getElementById('eg-hist-' + day)
      if (el && el.scrollIntoView) el.scrollIntoView({ block: 'start', behavior: 'smooth' })
    } catch {
      /* ignore */
    }
    setFlashDay('')
    clearTimeout(flashTimerRef.current)
    setTimeout(() => {
      setFlashDay(day)
      flashTimerRef.current = setTimeout(() => setFlashDay(''), 1200)
    }, 20)
  }, [])

  useEffect(() => {
    const pendingDay = pendingJumpRef.current
    if (!pendingDay) return
    if (!pageRecords.some((r) => r.day === pendingDay)) return
    pendingJumpRef.current = ''
    scrollAndFlash(pendingDay)
  }, [safePage, pageRecords, scrollAndFlash])

  const jumpTo = (day) => {
    const idx = filteredRecords.findIndex((r) => r.day === day)
    if (idx < 0) return
    const targetPage = Math.floor(idx / PAGE_SIZE) + 1
    if (targetPage !== safePage) {
      pendingJumpRef.current = day
      setPage(targetPage)
    } else {
      pendingJumpRef.current = ''
      scrollAndFlash(day)
    }
  }

  const goPage = (nextPage) => {
    const target = Math.max(1, Math.min(totalPages, nextPage))
    if (target === safePage) return
    pendingJumpRef.current = ''
    setPage(target)
    try {
      if (histHeadRef.current && histHeadRef.current.scrollIntoView) {
        histHeadRef.current.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      }
    } catch {
      /* ignore */
    }
  }

  if (loading && !data) {
    return (
      <div className="eg-dash">
        <div className="eg-loading">
          <span className="eg-spin" />
          正在加载看板…
        </div>
      </div>
    )
  }

  const rangeLabel = range === 'last-year' ? '近一年' : range + ' 年'
  const subtabItems = [
    { id: 'heatmap', label: '学习看板' },
    { id: 'weekly', label: '学习周报', dot: weeklyUnread > 0, dotLabel: '有未读周报' },
  ]
  const rangeItems = [
    { id: 'last-year', label: '近一年' },
    ...years.map((y) => ({ id: y, label: y })),
  ]

  return (
    <div className="eg-dash">
      <div className="eg-dash-top">
        <SlidingTabs
          items={subtabItems}
          value={view}
          onChange={setView}
          ariaLabel="看板视图"
          className="eg-dash-subtabs"
          itemClassName="eg-dash-subtab"
          measureDeps={[weeklyUnread]}
        />
        {view === 'heatmap' ? (
          <SlidingTabs
            items={rangeItems}
            value={range}
            onChange={setRange}
            ariaLabel="统计范围"
            className="eg-dash-ranges"
            itemClassName="eg-rangebtn"
            measureDeps={[years.length]}
          />
        ) : null}
      </div>
      {view === 'weekly' ? (
        <div className="eg-dash-panel" key="weekly">
          <WeeklyView open={open} active={active && view === 'weekly'} />
        </div>
      ) : (
        <div className="eg-dash-panel" key="heatmap">
          <div className="eg-dash-sum">
            <div className="eg-stat">
              <b>{streak}</b>
              <span title="连续学习天数">连续</span>
            </div>
            <div className="eg-stat">
              <b>{totals.words || 0}</b>
              <span title="累计单词">单词</span>
            </div>
            <div className="eg-stat">
              <b>{totals.phrases || 0}</b>
              <span title="累计句子">句子</span>
            </div>
            <div className="eg-stat">
              <b>{totals.days || 0}</b>
              <span title="累计学习天数">累计</span>
            </div>
          </div>
          <DashboardHeatmapCard range={range} rangeLabel={rangeLabel} grid={grid} onSelectDay={jumpTo} />
          {error ? <div className="eg-dash-error">{error}</div> : null}
          {filteredRecords.length ? (
            <DashboardHistoryList
              pageRecords={pageRecords}
              totalFilteredCount={filteredRecords.length}
              safePage={safePage}
              totalPages={totalPages}
              pageItems={pageItems}
              flashDay={flashDay}
              histHeadRef={histHeadRef}
              onGoPage={goPage}
            />
          ) : (
            <div className="eg-dash-empty">
              {loading ? '正在加载…' : records.length ? rangeLabel + '还没有详细学习记录。' : '还没有学习记录，去练几题吧。'}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
