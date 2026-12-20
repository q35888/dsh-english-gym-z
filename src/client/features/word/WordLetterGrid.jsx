import React from 'react'

export function WordLetterGrid({
  cells,
  given,
  hints,
  answered,
  ok,
  reference,
  firstLetterHint = '',
  busy,
  inputRefs,
  onSetCell,
  onPasteCells,
  onKey,
}) {
  const target = String(reference || '').toLowerCase().replace(/[^a-z]/g, '')
  const letterGap = cells.length > 7 ? 8 : 10
  const letterFont = cells.length > 12 ? 15 : cells.length > 9 ? 17 : 22

  return (
    <div
      className={'eg-letters' + (answered ? ' answered' + (ok ? ' is-ok' : ' is-bad') : '')}
      style={{ gap: letterGap }}
    >
      {cells.map((ch, i) => {
        const fixed = Boolean(given?.[i])
        const hint = hints?.[i] || (!answered && i === 0 ? firstLetterHint : '')
        let cls = fixed ? 'eg-letter is-given' : 'eg-letter'
        if (answered) {
          if (ok) {
            cls += ' ok'
          } else {
            const typed = String(ch || '').toLowerCase()
            const expected = target[i] || ''
            if (typed && expected && typed === expected) cls += ' ok'
            else if (!typed && expected) cls += ' miss'
            else cls += ' bad'
          }
        } else if (hint) {
          cls += ' has-hint'
        }
        return (
          <input
            key={i}
            ref={(el) => {
              inputRefs.current[i] = el
            }}
            className={cls}
            value={answered ? ch || target[i] || '' : ch}
            placeholder={hint || undefined}
            style={{ fontSize: letterFont, '--i': i }}
            maxLength={1}
            inputMode="text"
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            disabled={fixed || answered || busy}
            aria-label={hint ? `第 ${i + 1} 个字母（提示：${hint}）` : '第 ' + (i + 1) + ' 个字母'}
            onChange={(e) => onSetCell(i, e.target.value)}
            onPaste={
              onPasteCells
                ? (e) => {
                    const text = e.clipboardData?.getData('text') || ''
                    const letters = text.replace(/[^a-zA-Z]/g, '')
                    if (letters.length > 1) {
                      e.preventDefault()
                      onPasteCells(i, letters)
                    }
                  }
                : undefined
            }
            onKeyDown={(e) => onKey(i, e)}
          />
        )
      })}
    </div>
  )
}
