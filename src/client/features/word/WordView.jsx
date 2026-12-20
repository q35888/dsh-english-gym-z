import React, { useCallback, useRef, useState } from 'react'
import { useIsoLayoutEffect, useScrollFade } from '#client/core/hooks.js'
import { formatMeaning, formatPos } from '#client/core/text.js'
import { bounceButton } from '#client/components/motion.js'
import { SpeakButton } from '#client/components/SpeakButton.jsx'
import { WordExampleBlock } from './WordExampleBlock.jsx'
import { memoryLabel, memoryTooltip } from './wordSrsFormat.js'
import { useWordPractice } from './useWordPractice.js'
import { WordTopBar } from './WordTopBar.jsx'
import { WordLetterGrid } from './WordLetterGrid.jsx'
import { WordStudyCard, WordLessonActions } from './WordStudyCard.jsx'
import { WordFeedback } from './WordFeedback.jsx'

// Static word bank drill: FSRS-6 SRS + Chinese gloss + one underline per letter.
export function WordView({ open = true, bankRev = 0 } = {}) {
  const {
    item,
    lesson,
    primaryRef,
    beginSpelling,
    hint,
    restudy,
    cells,
    res,
    revealed,
    busy,
    rateBusy,
    error,
    mode,
    refs,
    liveStats,
    firstLetterHint,
    listenTarget,
    listenSentence,
    phoneticMode,
    cyclePhoneticMode,
    dueCount,
    learningCount,
    masteredCount,
    bankLabel,
    load,
    rate,
    switchMode,
    submit,
    revealAnswer,
    markMastered,
    retry,
    toggleReveal,
    setCell,
    pasteCells,
    onKey,
  } = useWordPractice({ open, bankRev })
  const mainRef = useRef(null)
  const [layoutTick, setLayoutTick] = useState(0)
  const bumpLayout = useCallback(() => setLayoutTick((n) => n + 1), [])
  const card = lesson?.phase === 'card'
  const guide = lesson?.phase === 'guide'
  const answered = !!res
  const mainFade = useScrollFade(mainRef, [item && item.id, card, guide, answered, revealed, phoneticMode, error, layoutTick])

  const topBar = (
    <WordTopBar
      mode={mode}
      dueCount={dueCount}
      busy={busy}
      liveStats={liveStats}
      learningCount={learningCount}
      masteredCount={masteredCount}
      bankLabel={bankLabel}
      onSwitchMode={switchMode}
    />
  )

  const showAnswer = Boolean(res && (res.correct || revealed))
  useIsoLayoutEffect(() => {
    const main = mainRef.current
    if (!main) return
    // 极矮面板优先露出题卡和主操作，向上滚仍可切换出词模式。
    const board = main.parentElement
    if (board.scrollHeight > board.clientHeight) board.scrollTop = board.scrollHeight
    if (card) {
      main.scrollTop = 0
      return
    }
    // 只滚动题卡。拼写时露出输入格，揭晓后优先露出完整例句和播放按钮。
    const target = showAnswer
      ? main.querySelector('.eg-eg.done') || main.querySelector('.eg-phonetics-wrap')
      : main.querySelector(answered ? '.eg-word-miss' : '.eg-letters')
    if (!target) return
    const reveal = () => {
      const box = main.getBoundingClientRect()
      const row = target.getBoundingClientRect()
      const offset = Math.min(row.bottom - box.bottom + 18, row.top - box.top - 16)
      main.scrollTop = Math.max(0, main.scrollTop + offset)
    }
    reveal()
    // 填空和答案的折叠动画会改变位置；只在这次过渡结束时重新对齐。
    const sync = (e) => {
      if (e.propertyName === 'grid-template-rows' && e.target.matches('.eg-word-pre-eg, .eg-word-reveal, .eg-word-miss-wrap')) reveal()
    }
    main.addEventListener('transitionend', sync)
    return () => main.removeEventListener('transitionend', sync)
  }, [item?.id, card, guide, answered, showAnswer])

  if (!item) {
    return (
      <div className="eg-word">
        {topBar}
        <div className="eg-word-main">
          {error ? (
            <div className="eg-err">{error}</div>
          ) : (
            <div className="eg-loading">
              <span className="eg-spin" />
              正在取词…
            </div>
          )}
          {error ? (
            <div className="eg-foot">
              <button className="eg-btn primary" onClick={() => load()} disabled={busy}>
                重试
              </button>
            </div>
          ) : null}
        </div>
      </div>
    )
  }

  if (item.done) {
    return (
      <div className="eg-word">
        {topBar}
        <div className="eg-word-main">
          <div className="eg-srs-done" key={'done-' + mode}>
            <div className="eg-srs-done-title">到期单词已全部复习完成</div>
            <div className="eg-srs-done-sub">
              {(bankLabel ? bankLabel + '：' : '当前词库：') + '学习中 ' + learningCount + ' 词 · 已掌握 ' + masteredCount + ' 词'}
            </div>
            <button ref={primaryRef} type="button" className="eg-btn primary" disabled={busy} onClick={() => switchMode('smart')}>
              切回智能模式继续学习
            </button>
          </div>
        </div>
      </div>
    )
  }

  const ok = answered && !!res.correct
  const relearn = item.learningMode && item.learningMode !== 'test'
  const srsInfo = item.srs || null
  const activeSrs = (res && res.srs) || srsInfo
  const srsFam = activeSrs ? Number(activeSrs.familiarity) || 0 : 0
  const srsMaxFam = (activeSrs && Number(activeSrs.maxFamiliarity)) || 5
  const showDots = srsInfo && srsInfo.kind !== 'new' && srsFam > 0
  const cleanMeaning = formatMeaning(item.zh)
  const meaningClass = 'eg-zh' + (cleanMeaning.length > 28 ? ' is-xlong' : cleanMeaning.length > 16 ? ' is-long' : '')

  const footerActions = lesson ? (
    <WordLessonActions
      lesson={lesson} item={item} primaryRef={primaryRef} busy={busy} start={beginSpelling}
      submit={submit} hint={hint} restudy={restudy} incomplete={cells.includes('')}
    />
  ) : answered ? (
    <div className="eg-word-foot">
      {ok ? (
        <>
          <button
            ref={primaryRef}
            className="eg-btn primary"
            onClick={() => load()}
            disabled={busy || rateBusy}
            title="回车继续"
            aria-keyshortcuts="Enter"
          >
            下一个<kbd className="eg-enter-icon" aria-hidden="true">↵</kbd>
          </button>
          {!(res.srs && res.srs.mastered) ? (
            <button className="eg-btn" onClick={markMastered} disabled={busy || rateBusy} title="太简单，直接标为已掌握">
              已掌握
            </button>
          ) : null}
        </>
      ) : (
        <>
          <button
            ref={primaryRef}
            className="eg-btn primary"
            onClick={retry}
            disabled={busy}
            title={relearn ? '回车重新学习' : '回车重新拼写'}
            aria-keyshortcuts="Enter"
          >
            {relearn ? '重新学习' : '再试一次'}<kbd className="eg-enter-icon" aria-hidden="true">↵</kbd>
          </button>
          <button
            className="eg-btn"
            onClick={toggleReveal}
            disabled={busy}
            aria-expanded={revealed ? 'true' : 'false'}
          >
            {revealed ? '收起答案' : '显示答案'}
          </button>
          <button className="eg-btn" onClick={() => load()} disabled={busy}>
            下一个
          </button>
        </>
      )}
      <span className="eg-kbd" title={ok ? '按 Enter 进入下一个' : relearn ? '按 Enter 重新学习' : '按 Enter 重新拼写'}>
        <kbd>↵</kbd> {ok ? '下一个' : relearn ? '重学' : '再试'}
      </span>
    </div>
  ) : (
    <div className="eg-word-foot">
      <button
        className={'eg-btn primary' + (busy ? ' is-loading' : '')}
        onClick={submit}
        onPointerDown={bounceButton}
        disabled={busy || cells.some((c) => !c)}
      >
        提交<kbd className="eg-enter-icon" aria-hidden="true">↵</kbd>
      </button>
      <button
        className="eg-btn"
        onClick={revealAnswer}
        disabled={busy}
        title="直接查看答案并按错误记录，方便记下后重新拼写"
      >
        查看答案
      </button>
      <button className="eg-btn" onClick={() => load()} disabled={busy}>
        换一个
      </button>
      <button className="eg-btn" onClick={markMastered} disabled={busy} title="太简单，直接标为已掌握">
        已掌握
      </button>
      <span className="eg-kbd" title="回车提交">
        <kbd>↵</kbd>
      </span>
    </div>
  )

  return (
    <div
      className="eg-word"
      onKeyDown={(e) => {
        if (!card || e.target !== primaryRef.current || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
        const main = mainRef.current
        const page = Math.max(40, main.clientHeight - 28)
        const distance = { ArrowUp: -40, ArrowDown: 40, PageUp: -page, PageDown: page }[e.key]
        if (!distance) return
        e.preventDefault()
        main.scrollTop += distance
      }}
    >
      {topBar}
      <div
        ref={mainRef}
        inert={busy ? true : undefined}
        onMouseDown={(e) => {
          // 点播时留住字母格焦点，键盘 Tab 仍能正常访问朗读按钮。
          if (e.target.closest('.eg-spk')) e.preventDefault()
        }}
        className={
          'eg-word-main eg-scroll-fade' +
          (mainFade.top ? ' has-fade-top' : '') +
          (mainFade.bottom ? ' has-fade-bottom' : '')
        }
      >
        {card ? (
          <WordStudyCard key={item.id} item={item} lesson={lesson} phoneticMode={phoneticMode}
            onCycle={cyclePhoneticMode} onLayoutChange={bumpLayout} />
        ) : (
          <div className="eg-word-stage" key={item.id}>
            <div className="eg-word-meta">
              {item.pos ? (
                <span className="eg-pos-text" title="词性提示">
                  {formatPos(item.pos)}
                </span>
              ) : null}
              {item.pos ? (
                <span className="eg-meta-sep" aria-hidden="true">
                  ·
                </span>
              ) : null}
              <span
                className={'eg-srs-tag' + (srsInfo && srsInfo.kind === 'review' ? ' is-review' : '')}
                title={memoryTooltip(srsInfo)}
              >
                {guide ? '引导拼写' : item.recall && !answered ? '独立回忆' : memoryLabel(srsInfo)}
                {showDots ? (
                  <span className="eg-srs-dots" aria-hidden="true">
                    {Array.from({ length: srsMaxFam }, (_, idx) => (
                      <i key={idx} className={'eg-srs-dot' + (idx < srsFam ? ' on' : '')} />
                    ))}
                  </span>
                ) : null}
                {srsInfo && srsInfo.isHardWord ? (
                  <span className="eg-srs-hard" title="高难度或多次遗忘词汇">
                    易错
                  </span>
                ) : null}
              </span>
              <SpeakButton
                className="eg-word-listen"
                speakKey={listenTarget.key}
                wordId={busy ? '' : listenTarget.wordId}
                content={listenTarget.content}
                text={busy ? '' : listenTarget.text}
                variant="icon"
                title={listenSentence ? '听整句（Alt+S）' : '听单词（Alt+S）'}
                ariaLabel={listenSentence ? '朗读当前例句' : '朗读当前单词'}
              />
            </div>
            <div className={meaningClass}>{cleanMeaning}</div>
            {item.example ? (
              <div className={'eg-collapse eg-word-pre-eg' + (!answered ? ' open' : '')} aria-hidden={answered ? 'true' : 'false'}>
                <div className="eg-collapse-inner">
                  <WordExampleBlock example={item.example} />
                </div>
              </div>
            ) : null}
            <WordLetterGrid
              cells={cells}
              answered={answered}
              ok={ok}
              reference={res && res.reference}
              given={guide ? lesson.given : null}
              hints={guide ? lesson.hints : null}
              firstLetterHint={firstLetterHint && !guide && !answered ? item.firstLetter || '' : ''}
              busy={busy}
              inputRefs={refs}
              onSetCell={setCell}
              onPasteCells={pasteCells}
              onKey={onKey}
            />
            <WordFeedback
              itemId={item.id}
              res={res}
              revealed={revealed}
              busy={busy}
              rateBusy={rateBusy}
              phoneticMode={phoneticMode}
              bankId={item && item.bankId}
              onLayoutChange={bumpLayout}
              onCyclePhoneticMode={cyclePhoneticMode}
              onRate={rate}
            />
          </div>
        )}
        {error ? <div className="eg-err" role="alert">{error}</div> : null}
      </div>
      {footerActions}
    </div>
  )
}
