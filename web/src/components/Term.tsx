import { useEffect, useId, useRef, useState, type ReactNode } from 'react'

/// The words the site uses in a sense of its own, each in one sentence.
export const WORDS = {
  round: 'a pool that makes one buy for everyone in it',
  ticket: 'an equal share of the round',
  opener: 'the wallet that opened the round and set its terms',
  roster: 'a public list of members kept by one address',
  keeper: 'the address that adds members to a roster',
  sealed: 'nobody can buy the token until the opening round has bought',
  parts: 'a share is paid out in several parts over time',
  gift: 'a little coin for fees that the relayer adds to a claim',
  relayer: 'a service that sends your claim so your own wallet does not appear',
} as const
export type Word = keyof typeof WORDS

/// A word with a dotted underline; what it means is shown on hover, on focus and on a tap. Used once per word on a page.
export function Term({ word, children }: { word: Word; children?: ReactNode }) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [shift, setShift] = useState(0)
  const tip = useRef<HTMLSpanElement>(null)
  // The explanation opens under the word; near an edge of the screen it is moved back inside.
  useEffect(() => {
    if (!open || !tip.current) return
    const box = tip.current.getBoundingClientRect()
    const left = box.left - shift
    const over = left + box.width - (document.documentElement.clientWidth - 8)
    setShift(left < 8 ? 8 - left : over > 0 ? -Math.min(over, left - 8) : 0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])
  return (
    <button
      type="button"
      className="term"
      aria-describedby={id}
      aria-expanded={open}
      data-term={word}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)}
      onBlur={() => setOpen(false)}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        // A tap does not focus a button everywhere; with the focus here, a tap elsewhere closes the explanation.
        e.currentTarget.focus()
        setOpen(true)
      }}
      onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
    >
      {children ?? word}
      <span role="tooltip" id={id} ref={tip} className="term-tip" hidden={!open} style={{ transform: `translateX(${shift}px)` }}>
        <b>{word}</b>: {WORDS[word]}.
      </span>
    </button>
  )
}
