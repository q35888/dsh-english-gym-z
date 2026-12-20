import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { api } from '#client/core/api.js'
import { useEventSource } from '#client/core/sse.js'
import { shallowEqual, store, useSharedSelector } from '#client/core/store.js'

/**
 * Subscribe to the live coach SSE stream while `settings.liveCoach` is enabled.
 * Mounted once on `EnglishGymPill` so the composer pill stays live with zero polling.
 */
export function useCoachSubscription() {
  const { enabled, sessionId } = useSharedSelector(
    (s) => ({
      enabled: Boolean(s.settings && s.settings.liveCoach),
      sessionId: s.sessionId || '',
    }),
    shallowEqual,
  )

  const url = useMemo(() => {
    const query = sessionId ? '?sessionId=' + encodeURIComponent(sessionId) : ''
    return '/coach/stream' + query
  }, [sessionId])

  const handlers = useMemo(
    () => ({
      init(data) {
        store.setCoach({
          analyzing: Boolean(data.analyzing),
          unread: Number(data.unread) || 0,
          latest: data.latest !== undefined ? data.latest : null,
        })
      },
      analyzing(data) {
        if (sessionId && data && data.sessionId && data.sessionId !== sessionId) return
        store.setCoach({ analyzing: Boolean(data.analyzing) })
      },
      entry(data) {
        const entrySid =
          (data && data.entry && data.entry.sessionId) ||
          (data && data.latest && data.latest.sessionId) ||
          (data && data.sessionId) ||
          ''
        if (sessionId && entrySid && entrySid !== sessionId) return
        store.setCoach({
          analyzing: false,
          unread: Number(data.unread) || 0,
          latest: data.latest || data.entry || null,
        })
        store.bumpCoachRev()
      },
      read(data) {
        if (sessionId && data && data.scope === 'session' && data.sessionId && data.sessionId !== sessionId) return
        store.setCoach({
          unread: Number(data.unread) || 0,
          ...(data.latest !== undefined ? { latest: data.latest } : {}),
        })
      },
      cleared(data) {
        if (sessionId && data && data.scope === 'session' && data.sessionId && data.sessionId !== sessionId) return
        store.setCoach({
          unread: Number(data.unread) || 0,
          latest: data.latest !== undefined ? data.latest : null,
        })
        store.bumpCoachRev()
      },
    }),
    [sessionId],
  )

  useEventSource({
    url,
    enabled,
    handlers,
    onDisabled: () => store.setCoach({ analyzing: false }),
  })
}

/**
 * Manage the coach timeline view inside the floating board's `口语` tab.
 */
export function useCoachFeed({ open, active, sessionId }) {
  const { coachRev, unread, analyzing, enabled, liveCoachMode } = useSharedSelector(
    (s) => ({
      coachRev: (s.coach && s.coach.rev) || 0,
      unread: (s.coach && s.coach.unread) || 0,
      analyzing: Boolean(s.coach && s.coach.analyzing),
      enabled: Boolean(s.settings && s.settings.liveCoach),
      liveCoachMode: (s.settings && s.settings.liveCoachMode) || 'both',
    }),
    shallowEqual,
  )

  const [scope, setScope] = useState(() => (sessionId ? 'session' : 'all'))
  const [modeFilter, setModeFilter] = useState('all')
  const [entries, setEntries] = useState([])
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const prevSidRef = useRef(sessionId)
  const loadGenRef = useRef(0)
  const loadAbortRef = useRef(null)
  const entriesCountRef = useRef(0)
  entriesCountRef.current = entries.length

  useEffect(() => {
    return () => {
      loadAbortRef.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!prevSidRef.current && sessionId) {
      setScope('session')
    }
    prevSidRef.current = sessionId
  }, [sessionId])

  const effectiveScope = scope === 'session' && sessionId ? 'session' : 'all'

  const load = useCallback(async () => {
    const gen = ++loadGenRef.current
    loadAbortRef.current?.abort()
    const ac = typeof AbortController === 'function' ? new AbortController() : null
    loadAbortRef.current = ac
    setLoading((prev) => (entriesCountRef.current ? prev : true))
    setError('')
    try {
      const qs = new URLSearchParams({
        scope: effectiveScope,
        mode: modeFilter,
        limit: '60',
      })
      if (sessionId) qs.set('sessionId', sessionId)
      const res = await api('/coach/entries?' + qs.toString(), ac ? { signal: ac.signal } : undefined)
      if (gen !== loadGenRef.current || ac?.signal.aborted) return
      setEntries(Array.isArray(res.entries) ? res.entries : [])
      if (!sessionId || effectiveScope === 'session') {
        store.setCoach({
          analyzing: Boolean(res.analyzing),
          unread: Number(res.unread) || 0,
          latest: res.latest !== undefined ? res.latest : null,
        })
      }
      if (typeof res.enabled === 'boolean') {
        store.setSettings({
          liveCoach: res.enabled,
          ...(res.mode ? { liveCoachMode: res.mode } : {}),
        })
      }
    } catch (e) {
      if (gen !== loadGenRef.current || ac?.signal.aborted || e?.name === 'AbortError') return
      setError((e && e.message) || '加载口语记录失败')
    } finally {
      if (gen === loadGenRef.current) {
        loadAbortRef.current = null
        setLoading(false)
      }
    }
  }, [effectiveScope, modeFilter, sessionId])

  useEffect(() => {
    if (!open || !active) return
    load()
  }, [open, active, coachRev, enabled, load])

  const hasUnreadEntries = entries.some((e) => !e.seen)

  useEffect(() => {
    if (!open || !active) return
    if (!sessionId || effectiveScope === 'session') {
      if (unread <= 0) return
      api('/coach/read', {
        method: 'POST',
        body: JSON.stringify({ sessionId, scope: effectiveScope }),
      })
        .then((res) => {
          store.setCoach({
            unread: Number(res.unread) || 0,
            ...(res.latest !== undefined ? { latest: res.latest } : {}),
          })
        })
        .catch(() => {
          /* ignore */
        })
      return
    }
    if (!hasUnreadEntries) return
    api('/coach/read', {
      method: 'POST',
      body: JSON.stringify({ sessionId: '', scope: 'all' }),
    })
      .then(() => {
        setEntries((prev) => prev.map((e) => (e.seen ? e : { ...e, seen: true })))
      })
      .catch(() => {
        /* ignore */
      })
  }, [open, active, unread, hasUnreadEntries, sessionId, effectiveScope])

  const toggleEnabled = async (nextVal) => {
    if (busy) return
    const target = typeof nextVal === 'boolean' ? nextVal : !enabled
    setBusy(true)
    setError('')
    store.setSettings({ liveCoach: target })
    try {
      const res = await api('/settings', {
        method: 'POST',
        body: JSON.stringify({ liveCoach: target }),
      })
      if (res && res.settings) store.setSettings(res.settings)
    } catch (e) {
      store.setSettings({ liveCoach: !target })
      setError((e && e.message) || '更新口语伴随开关失败')
    } finally {
      setBusy(false)
    }
  }

  const setCoachMode = async (mode) => {
    if (busy || !mode || mode === liveCoachMode) return
    const prev = liveCoachMode
    setBusy(true)
    setError('')
    store.setSettings({ liveCoachMode: mode })
    try {
      const res = await api('/settings', {
        method: 'POST',
        body: JSON.stringify({ liveCoachMode: mode }),
      })
      if (res && res.settings) store.setSettings(res.settings)
    } catch (e) {
      store.setSettings({ liveCoachMode: prev })
      setError((e && e.message) || '切换监听方向失败')
    } finally {
      setBusy(false)
    }
  }

  const deleteItem = async (id) => {
    if (!id || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await api('/coach/delete', {
        method: 'POST',
        body: JSON.stringify({ id, sessionId }),
      })
      setEntries((prev) => prev.filter((item) => item.id !== id))
      store.setCoach({
        unread: Number(res.unread) || 0,
        latest: res.latest !== undefined ? res.latest : null,
      })
    } catch (e) {
      setError((e && e.message) || '删除失败')
    } finally {
      setBusy(false)
    }
  }

  const clearAll = async () => {
    if (busy || !entries.length) return
    setBusy(true)
    setError('')
    try {
      const res = await api('/coach/delete', {
        method: 'POST',
        body: JSON.stringify({ scope: effectiveScope, sessionId }),
      })
      setEntries([])
      store.setCoach({
        unread: Number(res.unread) || 0,
        latest: res.latest !== undefined ? res.latest : null,
      })
    } catch (e) {
      setError((e && e.message) || '清空失败')
    } finally {
      setBusy(false)
    }
  }

  return {
    scope: effectiveScope,
    setScope,
    modeFilter,
    setModeFilter,
    entries,
    loading,
    busy,
    error,
    enabled,
    liveCoachMode,
    analyzing,
    hasSession: Boolean(sessionId),
    toggleEnabled,
    setCoachMode,
    deleteItem,
    clearAll,
    refresh: load,
  }
}
