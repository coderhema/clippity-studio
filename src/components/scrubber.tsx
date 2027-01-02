'use client'

import React, { useState } from 'react'
import { AnimatePresence, motion, useMotionValue, useSpring, useTransform, type MotionValue } from 'motion/react'

const COUNT = 60
// decorative shape, not the clip's real audio
const HEIGHTS = Array.from({ length: COUNT }, (_, i) => 0.3 + 0.45 * Math.abs(Math.sin(i * 0.55) * Math.cos(i * 0.21 + 1)) + 0.1 * Math.abs(Math.sin(i * 2.3)))

function Bar({ i, pointer, on }: { i: number; pointer: MotionValue<number>; on: boolean }) {
  const swell = useTransform(pointer, (p) => (p < 0 ? 1 : 1 + 0.9 * Math.exp(-(((i + 0.5) / COUNT - p) ** 2) / 0.0018)))
  const scaleY = useSpring(swell, { stiffness: 420, damping: 26 })
  return (
    <motion.span
      aria-hidden
      className={`flex-1 rounded-full transition-colors duration-200 ${on ? 'bg-[var(--accent)]' : 'bg-black/[0.12] dark:bg-white/[0.16]'}`}
      style={{ height: `${HEIGHTS[i] * 55}%`, scaleY }}
    />
  )
}

type Props = {
  time: number
  duration: number
  disabled: boolean
  onSeek: (t: number) => void
  format: (t: number) => string
  /** Timestamps worth showing on the track, e.g. a time being typed in the prompt box. */
  markers?: { time: number; label: string }[]
}

export default function Scrubber({ time, duration, disabled, onSeek, format, markers }: Props) {
  const pointer = useMotionValue(-1)
  const [hover, setHover] = useState<number | null>(null)
  const ratio = duration > 0 ? Math.min(time / duration, 1) : 0

  const at = (e: React.PointerEvent) => {
    const r = e.currentTarget.getBoundingClientRect()
    return Math.min(Math.max((e.clientX - r.left) / r.width, 0), 1)
  }
  const leave = () => {
    pointer.set(-1)
    setHover(null)
  }

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label="Seek"
      aria-disabled={disabled}
      aria-valuemin={0}
      aria-valuemax={Math.round(duration)}
      aria-valuenow={Math.round(time)}
      aria-valuetext={`${format(time)} of ${format(duration)}`}
      onPointerDown={(e) => {
        if (disabled) return
        e.currentTarget.setPointerCapture(e.pointerId)
        onSeek(at(e) * duration)
      }}
      onPointerMove={(e) => {
        if (disabled) return
        const p = at(e)
        pointer.set(p)
        setHover(p)
        if (e.currentTarget.hasPointerCapture(e.pointerId)) onSeek(p * duration)
      }}
      onPointerUp={(e) => e.pointerType !== 'mouse' && leave()}
      onPointerCancel={leave}
      onPointerLeave={leave}
      onKeyDown={(e) => {
        const to = { ArrowLeft: time - 5, ArrowRight: time + 5, Home: 0, End: duration }[e.key]
        if (disabled || to === undefined) return
        e.preventDefault()
        onSeek(Math.min(Math.max(to, 0), duration))
      }}
      className={`relative flex h-14 min-w-0 flex-1 touch-none items-center gap-[2px] rounded-xl outline-none focus-visible:outline-2 focus-visible:outline-[#868593] sm:gap-[3px] ${disabled ? 'opacity-50' : 'cursor-pointer'}`}
    >
      {HEIGHTS.map((_, i) => (
        <Bar key={i} i={i} pointer={pointer} on={(i + 0.5) / COUNT <= ratio} />
      ))}
      {duration > 0 &&
        markers?.map((marker) => {
          const at = Math.min(Math.max(marker.time / duration, 0), 1)
          return (
            <motion.span
              key={`${marker.label}-${marker.time}`}
              aria-hidden
              initial={{ opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 4 }}
              transition={{ duration: 0.2 }}
              style={{ left: `${at * 100}%` }}
              className="pointer-events-none absolute top-1/2 -translate-x-1/2 -translate-y-1/2"
            >
              <span className="block h-9 w-[2px] rounded-full bg-[#FC087D] shadow-[0_0_10px_rgba(252,8,125,0.7)]" />
              <span className="absolute -top-4 left-1/2 -translate-x-1/2 rounded-full bg-[#FC087D] px-1.5 py-[1px] text-[10px] font-bold tabular-nums whitespace-nowrap text-white">
                {marker.label}
              </span>
            </motion.span>
          )
        })}
      <AnimatePresence>
        {hover !== null && (
          <motion.span
            initial={{ opacity: 0, y: 6, filter: 'blur(6px)' }}
            animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, y: 6, filter: 'blur(6px)' }}
            style={{ left: `${hover * 100}%` }}
            className="pointer-events-none absolute -top-5 -translate-x-1/2 rounded-full bg-black px-2 py-0.5 text-[11px] font-semibold tabular-nums text-white dark:bg-white dark:text-black"
          >
            {format(hover * duration)}
          </motion.span>
        )}
      </AnimatePresence>
    </div>
  )
}
