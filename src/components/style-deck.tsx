'use client'

import type React from 'react'
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import Hint from '@/components/hint'
import { ACCENTS, STYLES, hasEyecandy, styleUrl, type Style } from '@/lib/styles'

// Thumbnails are short loops transcoded from the public demo clip and vendored
// under /styles so the deck stays fast and works offline.
const TAP = { type: 'spring', duration: 0.25, bounce: 0.3 } as const
const DECK_KEY = 'clippity:deck-open'

function Tile({ style, active, picked, reduced, onSelect }: { style: Style; active: boolean; picked: boolean; reduced: boolean; onSelect: () => void }) {
  const video = useRef<HTMLVideoElement>(null)
  const accent = ACCENTS[style.slug] ?? '#FC087D'

  return (
    <motion.button
      type="button"
      aria-pressed={active}
      aria-label={`${style.name}: ${style.summary}`}
      onClick={onSelect}
      whileHover={reduced ? undefined : { y: -4 }}
      whileTap={{ scale: 0.96 }}
      transition={TAP}
      onMouseEnter={() => void video.current?.play().catch(() => {})}
      style={{ '--accent': accent } as React.CSSProperties}
      className="group block w-full cursor-pointer text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)] focus-visible:ring-offset-2 focus-visible:ring-offset-[#0a0a0a] rounded-[20px]"
    >
      <span
        className={`relative block overflow-hidden rounded-[18px] bg-black ring-1 transition-[box-shadow,ring-color] duration-300 ${
          active
            ? 'ring-2 ring-[var(--accent)] shadow-[0_14px_38px_-10px_var(--accent)]'
            : 'ring-black/[0.08] dark:ring-white/10 group-hover:ring-white/30'
        }`}
      >
        {reduced ? (
          <img src={`/styles/${style.slug}.jpg`} alt="" loading="lazy" className="aspect-[4/3] w-full object-cover" />
        ) : (
          <video
            ref={video}
            src={`/styles/${style.slug}.mp4`}
            poster={`/styles/${style.slug}.jpg`}
            autoPlay
            loop
            muted
            playsInline
            preload="metadata"
            aria-hidden
            className="aspect-[4/3] w-full object-cover transition-transform duration-700 ease-out group-hover:scale-[1.08]"
          />
        )}
        {picked && <span aria-hidden className="absolute top-2.5 right-2.5 size-2.5 rounded-full border-2 border-white bg-[var(--accent)] shadow" />}
        <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/70 to-transparent opacity-80 transition-opacity duration-300 group-hover:opacity-100" />
        <span className="pointer-events-none absolute bottom-2 left-2.5 right-2.5 flex items-center gap-1.5 text-[12px] font-semibold leading-tight text-white drop-shadow-[0_1px_6px_rgba(0,0,0,0.8)]">
          {style.name}
        </span>
      </span>
    </motion.button>
  )
}

type Props = { styles: Style[]; selected: Style | null; onSelect: (s: Style | null) => void }

export default function StyleDeck({ styles, selected, onSelect }: Props) {
  const reduced = useReducedMotion() ?? false
  const [open, setOpen] = useState(true)
  const [stored, setStored] = useState(false)

  // remember whether the deck was folded, without flashing it open on reload
  useEffect(() => {
    try {
      const saved = window.localStorage.getItem(DECK_KEY)
      if (saved !== null) setOpen(saved === '1')
    } catch {
      /* private mode: keep the default */
    }
    setStored(true)
  }, [])

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev
      try {
        window.localStorage.setItem(DECK_KEY, next ? '1' : '0')
      } catch {
        /* ignore */
      }
      return next
    })
  }

  // keep the suggested looks first, then the rest of the catalogue
  const ordered = [...styles, ...STYLES.filter((s) => !styles.some((p) => p.slug === s.slug))]
  const picked = new Set(styles.map((s) => s.slug))
  const suggestedNames = styles.slice(0, 3).map((s) => s.name).join(', ')

  return (
    <motion.section
      aria-label="Effects and transitions"
      layout={!reduced}
      transition={{ type: 'spring', duration: 0.5, bounce: 0.12 }}
      className="overflow-hidden rounded-[24px] border border-black/[0.07] bg-white/80 shadow-[0_1px_0_rgba(255,255,255,0.6)_inset,0_18px_40px_-32px_rgba(0,0,0,0.45)] backdrop-blur-xl dark:border-white/[0.08] dark:bg-[#141414]/85 dark:shadow-[0_18px_40px_-32px_rgba(0,0,0,0.9)]"
    >
      <button
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-controls="clippity-style-grid"
        className="group flex w-full cursor-pointer items-center gap-3 px-3.5 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#FC087D]"
      >
        <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-[#FC087D]/10 text-[#FC087D]">
          <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7z" />
            <path d="M18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z" />
          </svg>
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            <span className="text-[13px] font-semibold tracking-tight">Effects &amp; transitions</span>
            <span className="rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[10px] font-semibold tabular-nums text-[#868593] dark:bg-white/[0.08]">{STYLES.length} looks</span>
          </span>
          <span className="block truncate text-[11px] font-medium text-[#868593]">
            {open
              ? suggestedNames
                ? `Suggested: ${suggestedNames}`
                : 'Tap a look to preview it live, or ask the agent for cuts, wipes and grades'
              : selected
                ? `${selected.name} selected${styles.length > 1 ? ` · ${styles.length} suggested` : ''}`
                : 'Folded · tap to browse looks, wipes and grades'}
          </span>
        </span>
        <AnimatePresence initial={false}>
          {picked.size > 0 && !open && (
            <motion.span key="dots" initial={{ opacity: 0, x: 6 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 6 }} aria-hidden className="flex shrink-0 items-center -space-x-1">
              {[...picked].slice(0, 4).map((slug) => (
                <span key={slug} className="size-2.5 rounded-full border-2 border-white dark:border-[#141414]" style={{ backgroundColor: ACCENTS[slug] ?? '#FC087D' }} />
              ))}
            </motion.span>
          )}
        </AnimatePresence>
        <motion.span
          aria-hidden
          animate={{ rotate: open ? 180 : 0 }}
          transition={reduced ? { duration: 0 } : { type: 'spring', duration: 0.4, bounce: 0.2 }}
          className="grid size-7 shrink-0 place-items-center rounded-full bg-black/[0.05] text-[#868593] transition-colors group-hover:bg-black/[0.08] group-hover:text-black dark:bg-white/[0.07] dark:group-hover:bg-white/[0.12] dark:group-hover:text-white"
        >
          <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
            <path d="m6 9 6 6 6-6" />
          </svg>
        </motion.span>
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            key="deck"
            id="clippity-style-grid"
            initial={reduced || !stored ? false : { height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={reduced ? { opacity: 0 } : { height: 0, opacity: 0 }}
            transition={reduced ? { duration: 0 } : { height: { type: 'spring', duration: 0.5, bounce: 0.1 }, opacity: { duration: 0.25 } }}
            className="overflow-hidden"
          >
            <div className="clippity-scroll max-h-[340px] overflow-y-auto px-3 pt-1 pb-3 sm:max-h-[380px]">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {ordered.map((style, i) => (
                  <motion.div
                    key={style.slug}
                    initial={reduced ? false : { opacity: 0, y: 10, scale: 0.97 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    transition={{ delay: Math.min(i, 9) * 0.03, type: 'spring', duration: 0.5, bounce: 0.2 }}
                  >
                    <Tile
                      style={style}
                      active={selected?.slug === style.slug}
                      picked={picked.has(style.slug)}
                      reduced={reduced}
                      onSelect={() => onSelect(selected?.slug === style.slug ? null : style)}
                    />
                  </motion.div>
                ))}
              </div>
              <div className="mt-3 space-y-1.5">
                <Hint text={selected ? `${selected.summary}. ${selected.edit}` : 'Tap a look to preview it live — then Render this look for an MP4.'} className="mx-auto max-w-md" />
                <div className="flex h-5 justify-center">
                  {selected && hasEyecandy(selected) && (
                    <motion.a
                      key={selected.slug}
                      initial={{ opacity: 0, filter: 'blur(8px)' }}
                      animate={{ opacity: 1, filter: 'blur(0px)' }}
                      href={styleUrl(selected)}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[12px] font-semibold text-[var(--accent)] underline decoration-dotted underline-offset-2"
                    >
                      See more {selected.name} on Eyecandy
                    </motion.a>
                  )}
                </div>
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.section>
  )
}
