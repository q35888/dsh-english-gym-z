import React, { useEffect } from 'react'
import { isEditableElement } from '#client/core/text.js'
import { playTts } from '#client/core/tts.js'
import { bounceButton } from '#client/components/motion.js'
import { SpeakButton } from '#client/components/SpeakButton.jsx'

const CATEGORIES = [
  { id: 'all', label: '全部' },
  { id: 'phrasal', label: '短语动词' },
  { id: 'frame', label: '句型框架' },
  { id: 'collocation', label: '高频搭配' },
  { id: 'marker', label: '口语过渡' },
]

function normOpt(s) {
  return String(s || '').trim().toLowerCase()
}

export function PhraseChunkView({ chunkDrill, open, active }) {
  const {
    card,
    result,
    category,
    selected,
    busy,
    masterBusy,
    error,
    chooseOption,
    next,
    setCategory,
    toggleMaster,
    reload,
  } = chunkDrill

  const answered = Boolean(result)
  const beforeText = result ? result.before : card && !card.done ? card.before : ''
  const afterText = result ? result.after : card && !card.done ? card.after : ''
  const blankText = result ? result.correctAnswer : '______'
  const fullSentence = answered ? `${beforeText || ''}${blankText || ''}${afterText || ''}`.trim() : ''
  const listenKey = card && !card.done ? 'chunk-sent-' + (card.id || card.chunkKey) : ''

  // Keyboard shortcuts: 1-4 pick options; Enter/Space advance when answered; Alt+S speaks the full sentence.
  useEffect(() => {
    if (!open || !active || !card || card.done) return undefined
    const onKeyDown = (e) => {
      if (e.isComposing || e.keyCode === 229 || e.metaKey || e.ctrlKey) return
      if (e.altKey) {
        if (e.code === 'KeyS' && !e.repeat && fullSentence) {
          e.preventDefault()
          playTts({ key: listenKey, text: fullSentence })
        }
        return
      }
      const el = e.target
      const inInput = isEditableElement(el)
      if (!answered) {
        if (!inInput && !busy) {
          const idx = ['1', '2', '3', '4'].indexOf(e.key)
          if (idx >= 0 && Array.isArray(card.options) && card.options[idx]) {
            e.preventDefault()
            chooseOption(card.options[idx])
          }
        }
        return
      }
      if ((e.key === 'Enter' || e.key === ' ') && !inInput && !(el && el.closest && el.closest('button, a'))) {
        e.preventDefault()
        if (!busy) next()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, active, card, answered, busy, fullSentence, listenKey, chooseOption, next])

  const controls = (
    <div className="eg-chunk-controls" data-nodrag="true">
      <div className="eg-chunk-cats" role="group" aria-label="语块分类">
        {CATEGORIES.map((c) => (
          <button
            key={c.id}
            type="button"
            className={'eg-chunk-cat' + (category === c.id ? ' active' : '')}
            aria-pressed={category === c.id ? 'true' : 'false'}
            disabled={busy || masterBusy}
            onClick={() => setCategory(c.id)}
          >
            {c.label}
          </button>
        ))}
      </div>
    </div>
  )

  if (!card) {
    return (
      <div className="eg-chunk">
        {controls}
        <div className="eg-chunk-stage" key="empty">
          {error ? (
            <div>
              <div className="eg-err">{error}</div>
              <div className="eg-foot">
                <button className="eg-btn primary" onClick={() => reload()} disabled={busy}>
                  重试
                </button>
              </div>
            </div>
          ) : (
            <div className="eg-loading is-stage">
              <span className="eg-spin" />
              正在加载语块…
            </div>
          )}
        </div>
      </div>
    )
  }

  if (card.done) {
    return (
      <div className="eg-chunk">
        {controls}
        <div className="eg-chunk-stage" key={'done-' + (card.category || 'all')}>
          <div className="eg-chunk-done">
            <div className="eg-chunk-done-title">
              {card.category === 'all' ? '全部语块都已掌握 🎉' : `「${card.categoryLabel}」已全部掌握 🎉`}
            </div>
            <div className="eg-chunk-done-sub">
              {`已掌握 ${card.masteredCount || 0} / ${card.totalCount || 0} 个高频口语语块。`}
            </div>
            {card.category !== 'all' ? (
              <button className="eg-btn primary" onClick={() => setCategory('all')} disabled={busy}>
                查看全部分类
              </button>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  const zhText = result ? result.zh : card.zh
  const statusLabel = card.status === 'review' ? '复练' : '新语块'
  const options = Array.isArray(card.options) ? card.options : []
  const correctKey = result ? normOpt(result.correctAnswer) : ''
  const selectedKey = normOpt(selected)

  const altSentence =
    result && result.altExample
      ? `${result.altExample.before || ''}${result.altExample.answer || ''}${result.altExample.after || ''}`.trim()
      : ''

  return (
    <div className="eg-chunk">
      {controls}
      <div className="eg-chunk-stage" key={card.id || card.chunkKey || 'chunk-stage'} inert={busy && answered ? true : undefined}>
        <div className="eg-cap eg-cap-row">
          <span className={'eg-chunk-pill ' + (card.status === 'review' ? 'is-review' : 'is-new')}>{statusLabel}</span>
          {card.categoryLabel ? <span className="eg-chunk-pill">{card.categoryLabel}</span> : null}
          <span className="eg-chunk-subcap">
            {answered ? (result.ok ? '答对了 · 秒懂用法' : '记住这个搭配') : '选出最自然的口语语块（按 1-4）'}
          </span>
        </div>

        <div className="eg-chunk-sentence-row">
          <div className="eg-chunk-sentence">
            <span>{beforeText}</span>
            <span
              className={
                'eg-chunk-blank' +
                (result ? (result.ok ? ' is-ok' : ' is-bad') : ' is-empty')
              }
            >
              {blankText}
            </span>
            <span>{afterText}</span>
          </div>
          {fullSentence ? (
            <SpeakButton
              speakKey={listenKey}
              text={fullSentence}
              variant="icon"
              title="朗读完整例句（Alt+S）"
              ariaLabel="朗读完整例句"
            />
          ) : null}
        </div>

        <div className="eg-chunk-zh-line">{zhText}</div>

        {options.length ? (
          <div className="eg-chunk-opts" data-nodrag="true">
            {options.map((opt, idx) => {
              const key = normOpt(opt)
              const isCorrect = answered && key === correctKey
              const isWrong = answered && selectedKey && key === selectedKey && !isCorrect
              const isDim = answered && !isCorrect && !isWrong
              return (
                <button
                  key={opt + idx}
                  type="button"
                  className={
                    'eg-chunk-opt' +
                    (isCorrect ? ' is-correct' : '') +
                    (isWrong ? ' is-wrong' : '') +
                    (isDim ? ' is-dim' : '')
                  }
                  disabled={busy || answered}
                  onClick={() => chooseOption(opt)}
                >
                  <kbd aria-hidden="true">{idx + 1}</kbd>
                  <span className="txt">{opt}</span>
                </button>
              )
            })}
          </div>
        ) : null}

        {error ? <div className="eg-err">{error}</div> : null}

        {result ? (
          <div className="eg-chunk-reveal">
            <div className="eg-chunk-card">
              <div className="eg-chunk-card-head">
                <div className="eg-chunk-card-title">
                  <span className="en">{result.chunk.en}</span>
                  <SpeakButton
                    speakKey={'chunk-term-' + (card.chunkKey || result.chunk.en)}
                    text={result.chunk.en}
                    variant="mini"
                    title="朗读该语块"
                  />
                  <span className="zh">{result.chunk.zh}</span>
                </div>
                {result.nextReviewText ? (
                  <span className="eg-chunk-schedule">
                    {result.mastered ? '已掌握' : result.nextReviewText}
                  </span>
                ) : null}
              </div>

              {result.chunk.tip ? (
                <div className="eg-chunk-tip">
                  <span className="b">点拨</span>
                  <span>{result.chunk.tip}</span>
                </div>
              ) : null}

              {result.altExample ? (
                <div className="eg-chunk-alt">
                  <div className="eg-chunk-alt-head">
                    <span className="b">换个场景</span>
                    {altSentence ? (
                      <SpeakButton
                        speakKey={'chunk-alt-' + (card.id || card.chunkKey)}
                        text={altSentence}
                        variant="mini"
                        title="朗读场景例句"
                      />
                    ) : null}
                  </div>
                  <div className="eg-chunk-alt-en">
                    <span>{result.altExample.before}</span>
                    <mark className="eg-eg-hit">{result.altExample.answer}</mark>
                    <span>{result.altExample.after}</span>
                  </div>
                  <div className="eg-chunk-alt-zh">{result.altExample.zh}</div>
                </div>
              ) : null}
            </div>

            <div className="eg-chunk-foot">
              <button
                className="eg-btn primary"
                onClick={next}
                onPointerDown={bounceButton}
                disabled={busy || masterBusy}
                title="回车或空格进入下一题"
              >
                下一题 →
              </button>
              <button
                type="button"
                className={'eg-btn ghost eg-chunk-master-btn' + (result.mastered ? ' is-mastered' : '')}
                onClick={toggleMaster}
                disabled={busy || masterBusy}
                title={result.mastered ? '取消已掌握，重新加入后台复练' : '已彻底掌握，之后不再出这题'}
              >
                {result.mastered ? '✓ 已掌握' : '已掌握'}
              </button>
              <span className="eg-kbd" title="按 Enter 或 Space 进入下一题">
                <kbd>↵</kbd> 下一题
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </div>
  )
}
