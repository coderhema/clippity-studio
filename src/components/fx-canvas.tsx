'use client'

import { useEffect, useRef } from 'react'

// Live approximations of each style, drawn frame by frame. Drawing a cross-origin
// video to a canvas is allowed; we never read the pixels back.
const W = 640
const H = 360

function canvas(w = W, h = H) {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

type Draw = (ctx: CanvasRenderingContext2D, src: HTMLCanvasElement, t: number) => void

function makeEffect(slug: string | undefined): Draw {
  const history: HTMLCanvasElement[] = []
  let bars = 0

  const effects: Record<string, Draw> = {
    vhs: (ctx, src, t) => {
      ctx.filter = 'saturate(1.5) contrast(1.1) sepia(0.2)'
      ctx.drawImage(src, 0, 0)
      ctx.globalAlpha = 0.35
      ctx.globalCompositeOperation = 'screen'
      ctx.filter = 'hue-rotate(140deg)'
      ctx.drawImage(src, 7, 0)
      ctx.filter = 'none'
      ctx.globalCompositeOperation = 'source-over'
      ctx.globalAlpha = 1
      const band = (t * 70) % (H + 40) - 40
      ctx.drawImage(src, 0, Math.max(band, 0), W, 16, 12, Math.max(band, 0), W, 16)
      ctx.fillStyle = 'rgba(0,0,0,0.22)'
      for (let y = 0; y < H; y += 4) ctx.fillRect(0, y, W, 1.5)
      ctx.fillStyle = '#fff'
      ctx.font = '600 20px monospace'
      ctx.fillText('PLAY ▶', 24, 36)
    },
    'aspect-ratio-switch': (ctx, src) => {
      bars += (1 - bars) * 0.08
      const zoom = 1 + bars * 0.12
      ctx.drawImage(src, (W - W * zoom) / 2, (H - H * zoom) / 2, W * zoom, H * zoom)
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, W, 48 * bars)
      ctx.fillRect(0, H - 48 * bars, W, 48 * bars)
    },
    fisheye: (ctx, src) => {
      const R = Math.hypot(W, H) / 2
      for (let i = 32; i > 0; i--) {
        const r = (R * i) / 32
        const s = 0.95 + 0.75 * (1 - (r / R) ** 2)
        ctx.save()
        ctx.beginPath()
        ctx.arc(W / 2, H / 2, r, 0, Math.PI * 2)
        ctx.clip()
        ctx.drawImage(src, W / 2 - (W * s) / 2, H / 2 - (H * s) / 2, W * s, H * s)
        ctx.restore()
      }
    },
    kaleidoscope: (ctx, src, t) => {
      const n = 12
      const a = (Math.PI * 2) / n
      for (let i = 0; i < n; i++) {
        ctx.save()
        ctx.translate(W / 2, H / 2)
        ctx.rotate(i * a + t * 0.15)
        if (i % 2) ctx.scale(1, -1)
        ctx.beginPath()
        ctx.moveTo(0, 0)
        ctx.arc(0, 0, W, -a / 2 - 0.004, a / 2 + 0.004)
        ctx.clip()
        ctx.rotate(Math.sin(t * 0.4) * 0.5)
        ctx.drawImage(src, -W * 0.25, -H * 0.5)
        ctx.restore()
      }
    },
    'slit-scan': (ctx, src) => {
      const frame = history.length >= 36 ? history.shift()! : canvas()
      frame.getContext('2d')!.drawImage(src, 0, 0)
      history.push(frame)
      for (let y = 0; y < H; y += 6) {
        const back = Math.floor((y / H) * (history.length - 1))
        ctx.drawImage(history[history.length - 1 - back], 0, y, W, 6, 0, y, W, 6)
      }
    },
    wigglegram: (ctx, src, t) => {
      const step = [-1, 0, 1, 0][Math.floor(t * 9) % 4]
      ctx.translate(W / 2 + step * 9, H / 2)
      ctx.rotate(step * 0.012)
      ctx.drawImage(src, -W * 0.54, -H * 0.54, W * 1.08, H * 1.08)
    },
    morphing: (ctx, src, t) => {
      for (let y = 0; y < H; y += 4) {
        const shift = Math.sin(y * 0.025 + t * 2.2) * 22
        ctx.drawImage(src, 0, y, W, 4, shift - 24, y, W + 48, 4)
      }
    },
    trip: (ctx, src, t) => {
      // keeps the last output and zooms it, so trails stack up
      ctx.translate(W / 2, H / 2)
      ctx.rotate(0.006 * Math.sin(t))
      ctx.scale(1.025, 1.025)
      ctx.globalAlpha = 0.9
      ctx.filter = 'hue-rotate(6deg)'
      ctx.drawImage(ctx.canvas, -W / 2, -H / 2)
      ctx.setTransform(1, 0, 0, 1, 0, 0)
      ctx.filter = `hue-rotate(${(t * 40) % 360}deg) saturate(1.5)`
      ctx.globalAlpha = 0.22
      ctx.drawImage(src, 0, 0)
    },
    void: (ctx, src, t) => {
      const y = Math.sin(t) * 8
      ctx.drawImage(src, 0, y)
      ctx.globalCompositeOperation = 'destination-in'
      const hole = ctx.createRadialGradient(W / 2, H / 2 + y, 90, W / 2, H / 2 + y, 175)
      hole.addColorStop(0, '#000')
      hole.addColorStop(1, 'transparent')
      ctx.fillStyle = hole
      ctx.fillRect(0, 0, W, H)
      ctx.globalCompositeOperation = 'destination-over'
      ctx.fillStyle = '#eef0f4'
      ctx.fillRect(0, 0, W, H)
    },
  }
  return (slug && effects[slug]) || ((ctx, src) => ctx.drawImage(src, 0, 0))
}

type Props = { stage: React.RefObject<HTMLDivElement | null>; glow: React.RefObject<HTMLCanvasElement | null>; slug?: string }

export default function FxCanvas({ stage, glow, slug }: Props) {
  const ref = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const out = ref.current!.getContext('2d')!
    const src = canvas()
    const s = src.getContext('2d')!
    const draw = makeEffect(slug)
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    let raf = 0

    const loop = (now: number) => {
      raf = requestAnimationFrame(loop)
      const video = stage.current?.querySelector('video')
      if (!video || video.readyState < 2) return
      const k = Math.min(W / video.videoWidth, H / video.videoHeight)
      const w = video.videoWidth * k
      const h = video.videoHeight * k
      s.fillStyle = '#000'
      s.fillRect(0, 0, W, H)
      s.drawImage(video, (W - w) / 2, (H - h) / 2, w, h)
      out.save()
      draw(out, src, still ? 0 : now / 1000)
      out.restore()
      glow.current?.getContext('2d')?.drawImage(out.canvas, 0, 0, 32, 18)
    }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [slug, stage, glow])

  return <canvas ref={ref} width={W} height={H} aria-hidden className="pointer-events-none absolute inset-0 h-full w-full" />
}
