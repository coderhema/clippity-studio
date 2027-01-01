'use client'

import { useRef } from 'react'
import { motion, useReducedMotion } from 'motion/react'
import Hint from '@/components/hint'
import { STYLES, styleUrl, type Style } from '@/lib/styles'

// Thumbnails are short loops transcoded from Eyecandy's public demo GIFs and
// vendored under /styles so the deck stays fast and works offline.
const TAP = { type: 'spring', duration: 0.25, bounce: 0.3 } as const

function Tile({ style, active, picked, reduced, onSelect }: { style: Style; active: boolean; picked: boolean; reduced: boolean; onSelect: () => void }) {
  const video = useRef<HTMLVideoElement>(null)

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
  // keep the suggested looks first, then the rest of the catalogue
  const ordered = [...styles, ...STYLES.filter((s) => !styles.some((p) => p.slug === s.slug))]
  const picked = new Set(styles.map((s) => s.slug))

  return (
    <section aria-label="Styles" className="space-y-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {ordered.map((style, i) => (
          <motion.div
            key={style.slug}
            initial={reduced ? false : { opacity: 0, y: 14, scale: 0.96 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={{ delay: i * 0.035, type: 'spring', duration: 0.55, bounce: 0.2 }}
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
      <Hint text={selected ? `${selected.summary}. ${selected.edit}` : 'Tap a clip to pick its look'} className="mx-auto max-w-md" />
      <div className="flex h-6 justify-center">
        {selected && (
          <motion.a
            key={selected.slug}
            initial={{ opacity: 0, filter: 'blur(8px)' }}
            animate={{ opacity: 1, filter: 'blur(0px)' }}
            href={styleUrl(selected)}
            target="_blank"
            rel="noreferrer"
            className="text-[13px] text-[var(--accent)] underline"
          >
            See more {selected.name} on Eyecandy
          </motion.a>
        )}
      </div>
    </section>
  )
}
