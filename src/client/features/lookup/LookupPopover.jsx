import React, { useEffect, useRef, useState } from 'react'
import { useIsoLayoutEffect } from '#client/core/hooks.js'
import { useSharedSelector } from '#client/core/store.js'
import { playTts, useTtsState } from '#client/core/tts.js'
import { formatMeaning, formatPos } from '#client/core/text.js'
import { SpeakButton, SpeakIcon } from '#client/components/SpeakButton.jsx'
import { computeLookupPosition } from './lookupText.js'

/** 浮窗内统一查词卡：本地秒查 + 词形还原 + 英美双口音 + 独立模型按需/自动语境解析。 */
export function LookupPopover({ lookup, panelRef, bodyRef, onClose, onExplainContext, onRetry }) {
  const popRef = useRef(null)
  const [pos, setPos] = useState(null)
  const ttsEnabled = useSharedSelector((s) => !(s.settings && s.settings.ttsEnabled === false))
  const ttsState = useTtsState()

  const measure = () => {
    const popEl = popRef.current
    const panelEl = panelRef && panelRef.current
    const bodyEl = bodyRef && bodyRef.current
    if (!popEl || !panelEl || !bodyEl || !lookup || !lookup.anchorRect) return
    const popRect = popEl.getBoundingClientRect()
    const panelRect = panelEl.getBoundingClientRect()
    const bodyRect = bodyEl.getBoundingClientRect()
    const next = computeLookupPosition({
      anchorRect: lookup.anchorRect,
      panelRect,
      bodyRect,
      popWidth: Math.min(312, Math.max(210, Math.round(popRect.width || 260))),
      popHeight: Math.max(56, Math.round(popRect.height || 96)),
    })
    setPos((prev) => {
      if (
        prev &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.placement === next.placement &&
        prev.arrowX === next.arrowX
      ) {
        return prev
      }
      return next
    })
  }

  useIsoLayoutEffect(() => {
    measure()
  }, [
    lookup && lookup.id,
    lookup && lookup.text,
    lookup && lookup.loadingLocal,
    lookup && lookup.aiLoading,
    lookup && lookup.local,
    lookup && lookup.aiData,
    lookup && lookup.localError,
    lookup && lookup.aiError,
    lookup && lookup.showContextDetail,
    lookup && lookup.layoutTick,
  ])

  useEffect(() => {
    if (!lookup || typeof window === 'undefined') return undefined
    const onResize = () => measure()
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [lookup && lookup.id])

  if (!lookup) return null

  const local = lookup.local
  const ai = lookup.aiData
  const lemmaFrom = local && local.lemmaFrom ? local.lemmaFrom : ''
  const speechText = (local && local.matchedWord) || lookup.text
  const speechKeyBase = speechText.toLowerCase()

  const uk = (local && local.uk) || (ai && ai.uk) || ''
  const us = (local && local.us) || (ai && ai.us) || ''
  const singlePhonetic = !uk && !us ? (local && local.phonetic) || (ai && ai.phonetic) || '' : ''
  const hasSplitPhonetic = Boolean(uk || us)

  const posText = formatPos((local && local.pos) || (ai && ai.pos) || '')
  const hasLocalMeaning = Boolean(local && local.found && local.meaning)
  const hasAiMeaning = Boolean(ai && ai.meaning)
  const isAiOnly = !hasLocalMeaning
  const displayMeaning = hasLocalMeaning
    ? formatMeaning(local.meaning)
    : hasAiMeaning
      ? formatMeaning(ai.meaning)
      : lookup.highlightItem && lookup.highlightItem.zh
        ? formatMeaning(lookup.highlightItem.zh)
        : ''

  const canExplainContext = hasLocalMeaning && Boolean(lookup.context) && !lookup.showContextDetail && !hasAiMeaning

  const playAccent = (accent, e) => {
    if (e) e.stopPropagation()
    playTts({
      key: `lookup-${accent || 'def'}-${speechKeyBase}`,
      text: speechText,
      content: 'word',
      accent,
      force: true,
    })
  }

  const renderPhoneticBtn = (accent, label, ipa) => {
    const key = `lookup-${accent}-${speechKeyBase}`
    const active = ttsState.activeKey === key
    const status = active ? ttsState.status : 'idle'
    const isPlaying = status === 'playing'
    const isLoading = status === 'loading'
    const isError = status === 'error'
    return (
      <button
        key={accent}
        type="button"
        className={'eg-phonetic-btn' + (isPlaying ? ' is-playing' : '') + (isError ? ' is-error' : '')}
        title={isPlaying ? '停止发音' : `朗读${label}发音`}
        aria-label={isPlaying ? '停止发音' : `朗读${label}发音`}
        aria-pressed={isPlaying ? 'true' : 'false'}
        onClick={(e) => playAccent(accent, e)}
      >
        <span className="eg-phonetic-tag">{label}</span>
        <span className="eg-phonetic-ipa">/{ipa}/</span>
        {isLoading ? (
          <span className="eg-spin eg-spk-spin" aria-hidden="true" />
        ) : (
          <SpeakIcon status={status} muted={!ttsEnabled} size={11.5} />
        )}
      </button>
    )
  }

  return (
    <div
      ref={popRef}
      className={'eg-lpop' + (pos ? ' is-placed is-' + pos.placement : '')}
      style={pos ? { left: pos.left + 'px', top: pos.top + 'px', width: pos.width + 'px' } : undefined}
      role="dialog"
      aria-label="查词释义"
      data-nodrag="true"
      onMouseDown={(e) => e.stopPropagation()}
      onMouseUp={(e) => e.stopPropagation()}
    >
      <span className="eg-lpop-arrow" style={pos ? { left: pos.arrowX + 'px' } : undefined} aria-hidden="true" />

      <div className="eg-lpop-head">
        <div className="eg-lpop-word-wrap">
          <span className="eg-lpop-word">{lookup.text}</span>
          {lemmaFrom && lemmaFrom.toLowerCase() !== lookup.text.toLowerCase() ? (
            <span className="eg-lpop-lemma" title={`词形还原：${lemmaFrom}`}>
              → {lemmaFrom}
            </span>
          ) : null}
        </div>
        <div className="eg-lpop-actions">
          {ttsEnabled && !hasSplitPhonetic ? (
            <SpeakButton
              speakKey={`lookup-def-${speechKeyBase}`}
              text={speechText}
              content="word"
              variant="mini"
              title="朗读"
              ariaLabel="朗读"
            />
          ) : null}
          <button
            type="button"
            className="eg-lpop-close"
            title="关闭 (Esc)"
            aria-label="关闭查词卡"
            onClick={(e) => {
              e.stopPropagation()
              onClose({ stopAudio: true })
            }}
          >
            ×
          </button>
        </div>
      </div>

      {hasSplitPhonetic || singlePhonetic ? (
        <div className="eg-lpop-phonetics">
          {uk ? renderPhoneticBtn('uk', '英', uk) : null}
          {us ? renderPhoneticBtn('us', '美', us) : null}
          {!hasSplitPhonetic && singlePhonetic ? renderPhoneticBtn('', '', singlePhonetic) : null}
        </div>
      ) : null}

      {posText || (isAiOnly && hasAiMeaning) ? (
        <div className="eg-lpop-meta">
          {posText ? <span className="eg-lpop-pos">{posText}</span> : null}
          {isAiOnly && hasAiMeaning ? <span className="eg-lpop-src">语境</span> : null}
        </div>
      ) : null}

      <div className="eg-lpop-body">
        {displayMeaning ? <div className="eg-lpop-meaning">{displayMeaning}</div> : null}

        {lookup.loadingLocal && !displayMeaning ? (
          <div className="eg-lpop-status">
            <span className="eg-spin" />
            查询中…
          </div>
        ) : null}

        {!hasLocalMeaning && lookup.aiLoading ? (
          <div className="eg-lpop-status">
            <span className="eg-spin" />
            {displayMeaning ? '语境解析中…' : '结合语境解析中…'}
          </div>
        ) : null}

        {!hasLocalMeaning && !lookup.aiLoading && lookup.aiError ? (
          <div className="eg-lpop-err">
            <span>{lookup.aiError}</span>
            <button type="button" className="eg-lpop-link" onClick={onRetry}>
              重试
            </button>
          </div>
        ) : null}

        {!hasLocalMeaning && lookup.localError ? (
          <div className="eg-lpop-err">
            <span>{lookup.localError}</span>
            <button type="button" className="eg-lpop-link" onClick={onRetry}>
              重试
            </button>
          </div>
        ) : null}

        {!hasLocalMeaning && !lookup.loadingLocal && !lookup.aiLoading && !lookup.aiError && !lookup.localError && !displayMeaning ? (
          <div className="eg-lpop-empty">未找到释义</div>
        ) : null}

        {!hasLocalMeaning && hasAiMeaning && ai.contextNote ? (
          <div className="eg-lpop-note">{ai.contextNote}</div>
        ) : null}
      </div>

      {canExplainContext ? (
        <div className="eg-lpop-foot">
          <button type="button" className="eg-lpop-ctx-btn" onClick={() => onExplainContext()}>
            结合语境解析
          </button>
        </div>
      ) : null}

      {hasLocalMeaning && lookup.showContextDetail ? (
        <div className="eg-lpop-ctx">
          {lookup.aiLoading ? (
            <div className="eg-lpop-status">
              <span className="eg-spin" />
              语境解析中…
            </div>
          ) : lookup.aiError ? (
            <div className="eg-lpop-err">
              <span>{lookup.aiError}</span>
              <button type="button" className="eg-lpop-link" onClick={() => onExplainContext({ force: true })}>
                重试
              </button>
            </div>
          ) : ai ? (
            <>
              {ai.meaning ? <div className="eg-lpop-ctx-meaning">语境：{formatMeaning(ai.meaning)}</div> : null}
              {ai.contextNote ? <div className="eg-lpop-note">{ai.contextNote}</div> : null}
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
