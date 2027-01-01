'use client'

import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, animate, motion, useMotionValue, useMotionValueEvent, useReducedMotion, useTransform, type MotionValue } from 'motion/react'
import Hint from '@/components/hint'
import { STYLES, styleUrl, type Style } from '@/lib/styles'

const N = STYLES.length
const ANGLE = (21 * Math.PI) / 180
const PX_PER_CARD = 90
// distance from the top of the wheel, wrapped so cards leave one side and return on the other
const wrap = (d: number) => ((((d + N / 2) % N) + N) % N) - N / 2
const clamp = (v: number) => Math.min(Math.max(v, 0), 1)

const ART: Record<string, string> = {
  vhs: 'repeating-linear-gradient(0deg,#0002 0 1px,transparent 1px 4px),linear-gradient(135deg,#ff5f6d,#845ec2,#2c73d2)',
  'aspect-ratio-switch': 'linear-gradient(#000 22%,transparent 22% 78%,#000 78%),linear-gradient(120deg,#f6d365,#fda085)',
  fisheye: 'radial-gradient(circle,#fff 0 8%,#1A73F2 30%,#0b1f44 65%,#000)',
  kaleidoscope: 'repeating-conic-gradient(#ff7ac6 0 15deg,#7b61ff 15deg 30deg,#32d6c5 30deg 45deg)',
  'slit-scan': 'repeating-linear-gradient(90deg,#ff512f 0 7px,#dd2476 7px 11px,#1A73F2 11px 22px)',
  wigglegram: 'radial-gradient(circle at 38% 50%,#ff4d6dcc 0 22%,transparent 23%),radial-gradient(circle at 62% 50%,#00c2ffcc 0 22%,transparent 23%),linear-gradient(#fff4d6,#ffe0ec)',
  morphing: 'radial-gradient(circle at 30% 30%,#c6ffdd,transparent 55%),radial-gradient(circle at 70% 70%,#f7797d,transparent 60%),linear-gradient(#fbd786,#fbd786)',
  trip: 'repeating-radial-gradient(circle at 40% 60%,#7f00ff 0 8px,#e100ff 8px 16px,#ffb347 16px 24px)',
  void: 'radial-gradient(circle at 50% 70%,#111 0 7%,transparent 8%),linear-gradient(#fafafa,#d9dde5)',
}

type CardProps = { style: Style; i: number; turn: MotionValue<number>; radius: number; active: boolean; picked: boolean; onClick: () => void }

function Card({ style, i, turn, radius, active, picked, onClick }: CardProps) {
  const d = useTransform(turn, (t) => wrap(i - t))
  const x = useTransform(d, (v) => Math.sin(v * ANGLE) * radius)
  const y = useTransform(d, (v) => (1 - Math.cos(v * ANGLE)) * radius)
  const rotate = useTransform(d, (v) => v * 21)
  const scale = useTransform(d, (v) => 1.08 - Math.min(Math.abs(v), 3) * 0.09)
  const opacity = useTransform(d, (v) => clamp((2.9 - Math.abs(v)) / 1.7))
  const filter = useTransform(d, (v) => `blur(${Math.max(0, Math.abs(v) - 1) * 5}px)`)
  const zIndex = useTransform(d, (v) => 20 - Math.round(Math.abs(v) * 2))
  const visibility = useTransform(d, (v) => (Math.abs(v) < 2.9 ? 'visible' : 'hidden'))

  return (
    <motion.div style={{ x, y, rotate, scale, opacity, filter, zIndex, visibility }} className="absolute top-6 left-1/2 -ml-[60px]">
      <motion.button
        type="button"
        aria-pressed={active}
        aria-label={style.name}
        onClick={onClick}
        onPointerMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          e.currentTarget.style.setProperty('--mx', `${e.clientX - r.left}px`)
          e.currentTarget.style.setProperty('--my', `${e.clientY - r.top}px`)
        }}
        whileHover={{ y: -8 }}
        whileTap={{ scale: 0.95 }}
        className={`group relative flex h-40 w-[120px] cursor-pointer flex-col rounded-[20px] border bg-white p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-[#1A73F2] dark:bg-[#1C1C1C] ${active ? 'border-[var(--accent)] shadow-[0_16px_40px_-12px_var(--accent)]' : 'border-black/[0.08] shadow-[0_8px_24px_-12px_rgba(0,0,0,0.35)] dark:border-white/10'}`}
      >
        <span aria-hidden className="h-24 w-full overflow-hidden rounded-[14px]">
          <span className="block h-full w-full bg-cover transition-transform duration-700 ease-out group-hover:scale-150 group-hover:rotate-12" style={{ backgroundImage: ART[style.slug] }} />
        </span>
        <span className="mt-2 px-0.5 text-[12px] font-semibold leading-tight">{style.name}</span>
        {picked && <span aria-hidden className="absolute top-3.5 right-3.5 size-2.5 rounded-full border-2 border-white bg-[var(--accent)]" />}
        {/* holographic glare that follows the pointer */}
        <span aria-hidden className="pointer-events-none absolute inset-0 rounded-[20px] bg-[radial-gradient(90px_circle_at_var(--mx)_var(--my),rgba(255,255,255,0.75),rgba(120,220,255,0.25)_45%,transparent_70%)] opacity-0 mix-blend-overlay transition-opacity duration-300 group-hover:opacity-100" />
      </motion.button>
    </motion.div>
  )
}

type Props = { styles: Style[]; selected: Style | null; onSelect: (s: Style | null) => void }

export default function StyleDeck({ styles, selected, onSelect }: Props) {
  const reduced = useReducedMotion()
  const turn = useMotionValue(-N)
  const wheel = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; turn: number; moved: boolean } | null>(null)
  const dragged = useRef(false)
  const picks = useRef(styles)
  const [radius, setRadius] = useState(340)
  const [front, setFront] = useState(0)

  useMotionValueEvent(turn, 'change', (t) => setFront(((Math.round(t) % N) + N) % N))

  useEffect(() => {
    const el = wheel.current!
    const observer = new ResizeObserver(() => setRadius(Math.min(340, el.offsetWidth * 0.72)))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const spinTo = (index: number, extra = 0) =>
    animate(turn, turn.get() + wrap(index - turn.get()) + extra, reduced ? { duration: 0 } : { type: 'spring', duration: extra ? 1.8 : 0.7, bounce: 0.15 })

  // roll in on first load
  useEffect(() => {
    const roll = animate(turn, 0, reduced ? { duration: 0 } : { type: 'spring', duration: 2, bounce: 0.1 })
    return () => roll.stop()
  }, [turn, reduced])

  // turn to the chosen card; a fresh set of picks earns a full cartwheel
  const first = useRef(true)
  useEffect(() => {
    const fresh = picks.current !== styles
    picks.current = styles
    if (first.current) {
      first.current = false
      return
    }
    const target = selected ?? (fresh ? styles[0] : null)
    if (target) spinTo(STYLES.findIndex((s) => s.slug === target.slug), fresh ? N : 0)
  }, [styles, selected])

  const step = (by: number) => {
    const next = STYLES[(((front + by) % N) + N) % N]
    onSelect(next)
    spinTo(STYLES.indexOf(next))
  }

  const release = () => {
    if (drag.current?.moved) {
      const index = ((Math.round(turn.get()) % N) + N) % N
      onSelect(STYLES[index])
      spinTo(index)
    }
    drag.current = null
  }

  return (
    <section aria-label="Styles" className="text-center">
      <div
        ref={wheel}
        className="relative h-60 cursor-grab [mask-image:linear-gradient(to_right,transparent,#000_14%,#000_86%,transparent),linear-gradient(to_bottom,#000_75%,transparent)] [mask-composite:intersect] touch-pan-y overflow-hidden select-none active:cursor-grabbing"
        onPointerDown={(e) => {
          drag.current = { x: e.clientX, turn: turn.get(), moved: false }
          dragged.current = false
          turn.stop()
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) return
          const dx = e.clientX - d.x
          if (!d.moved && Math.abs(dx) > 6) {
            d.moved = dragged.current = true
            e.currentTarget.setPointerCapture(e.pointerId)
          }
          if (d.moved) turn.set(d.turn - dx / PX_PER_CARD)
        }}
        onPointerUp={release}
        onPointerCancel={release}
        onPointerLeave={release}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
          e.preventDefault()
          step(e.key === 'ArrowLeft' ? -1 : 1)
        }}
      >
        {STYLES.map((style, i) => (
          <Card
            key={style.slug}
            style={style}
            i={i}
            turn={turn}
            radius={radius}
            active={selected?.slug === style.slug}
            picked={styles.some((s) => s.slug === style.slug)}
            onClick={() => {
              if (dragged.current) return
              onSelect(selected?.slug === style.slug ? null : style)
              spinTo(i)
            }}
          />
        ))}
      </div>

      {/* name arrives one letter at a time */}
      <div className="flex h-8 justify-center">
        <AnimatePresence mode="wait">
          <motion.p key={selected?.slug ?? 'none'} aria-hidden className="text-2xl font-semibold whitespace-pre" exit={{ opacity: 0, filter: 'blur(10px)', transition: { duration: 0.2 } }}>
            {(selected?.name ?? 'Spin the wheel').split('').map((letter, i) => (
              <motion.span key={i} className="inline-block" initial={{ opacity: 0, y: 10, filter: 'blur(10px)' }} animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }} transition={{ delay: i * 0.025, duration: 0.35 }}>
                {letter}
              </motion.span>
            ))}
          </motion.p>
        </AnimatePresence>
      </div>
      <Hint text={selected ? `${selected.summary}. ${selected.edit}` : 'Drag the cards or pick one'} className="mx-auto mt-1 max-w-md" />
      <div className="h-6">
        {selected && (
          <motion.a key={selected.slug} initial={{ opacity: 0, filter: 'blur(8px)' }} animate={{ opacity: 1, filter: 'blur(0px)' }} href={styleUrl(selected)} target="_blank" rel="noreferrer" className="text-[13px] text-[var(--accent)] underline">
            See examples on Eyecandy
          </motion.a>
        )}
      </div>
    </section>
  )
}
