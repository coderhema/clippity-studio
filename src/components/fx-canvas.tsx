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
    glitch: (ctx, src, t) => {
      const jitter = Math.sin(t * 37) * 4 + (Math.floor(t * 9) % 3) * 2
      ctx.globalCompositeOperation = 'lighter'
      ctx.filter = 'none'
      ctx.drawImage(src, jitter + 6, 0)
      ctx.filter = 'saturate(1.4)'
      ctx.globalCompositeOperation = 'screen'
      ctx.drawImage(src, -jitter - 8, 2)
      ctx.globalCompositeOperation = 'source-over'
      ctx.filter = 'saturate(1.35) contrast(1.12)'
      ctx.globalAlpha = 0.45
      ctx.drawImage(src, 0, 0)
      ctx.globalAlpha = 1
      for (let k = 0; k < 5; k++) {
        const band = (Math.sin(t * 13 + k * 1.7) * 0.5 + 0.5) * (H - 24)
        const off = Math.sin(t * 53 + k * 2.1) * 26
        ctx.drawImage(src, 0, band, W, 12, off, band, W, 12)
      }
      ctx.filter = 'none'
      ctx.fillStyle = 'rgba(0, 229, 255, 0.06)'
      for (let y = 0; y < H; y += 4) ctx.fillRect(0, y, W, 1)
    },
    film: (ctx, src, t) => {
      ctx.filter = 'sepia(0.65) saturate(1.05) contrast(1.1) brightness(0.96)'
      ctx.drawImage(src, 0, 0)
      ctx.filter = 'none'
      for (let i = 0; i < 260; i++) {
        const a = Math.abs(Math.sin(i * 12.9898 + Math.floor(t * 24) * 78.233)) % 1
        const b = Math.abs(Math.sin(i * 39.3467 + Math.floor(t * 24) * 11.135)) % 1
        const c = Math.abs(Math.sin(i * 7.13 + Math.floor(t * 24) * 53.21)) % 1
        ctx.fillStyle = c > 0.5 ? `rgba(255,236,200,${0.05 + a * 0.12})` : `rgba(30,16,6,${0.05 + a * 0.12})`
        ctx.fillRect(a * W, b * H, 1 + c * 2, 1 + a * 2)
      }
      const v = ctx.createRadialGradient(W / 2, H / 2, H * 0.35, W / 2, H / 2, W * 0.7)
      v.addColorStop(0, 'transparent')
      v.addColorStop(1, 'rgba(20,10,0,0.55)')
      ctx.fillStyle = v
      ctx.fillRect(0, 0, W, H)
    },
    golden: (ctx, src) => {
      ctx.filter = 'saturate(1.18) contrast(1.08) brightness(1.04) sepia(0.28)'
      ctx.drawImage(src, 0, 0)
      ctx.filter = 'none'
      ctx.globalCompositeOperation = 'soft-light'
      const warm = ctx.createLinearGradient(0, 0, W, H)
      warm.addColorStop(0, 'rgba(255,181,46,0.55)')
      warm.addColorStop(0.6, 'rgba(255,120,40,0.35)')
      warm.addColorStop(1, 'rgba(255,210,120,0.5)')
      ctx.fillStyle = warm
      ctx.fillRect(0, 0, W, H)
      ctx.globalCompositeOperation = 'source-over'
      const v = ctx.createRadialGradient(W / 2, H / 2, H * 0.45, W / 2, H / 2, W * 0.72)
      v.addColorStop(0, 'transparent')
      v.addColorStop(1, 'rgba(90,40,0,0.35)')
      ctx.fillStyle = v
      ctx.fillRect(0, 0, W, H)
    },
    dream: (ctx, src) => {
      ctx.filter = 'blur(4px) brightness(1.08) saturate(1.25)'
      ctx.drawImage(src, 0, 0)
      ctx.filter = 'none'
      ctx.globalCompositeOperation = 'screen'
      const haze = ctx.createLinearGradient(0, 0, W, H)
      haze.addColorStop(0, 'rgba(255,158,194,0.28)')
      haze.addColorStop(1, 'rgba(140,180,255,0.24)')
      ctx.fillStyle = haze
      ctx.fillRect(0, 0, W, H)
      ctx.globalCompositeOperation = 'source-over'
      ctx.filter = 'blur(3px) brightness(1.05) saturate(1.2)'
      ctx.globalAlpha = 0.35
      ctx.drawImage(src, 0, 0)
      ctx.globalAlpha = 1
      ctx.filter = 'none'
    },
    'night-vision': (ctx, src, t) => {
      ctx.filter = 'grayscale(1) contrast(1.25) brightness(1.08)'
      ctx.drawImage(src, 0, 0)
      ctx.filter = 'none'
      ctx.globalCompositeOperation = 'multiply'
      ctx.fillStyle = '#39ff14'
      ctx.fillRect(0, 0, W, H)
      ctx.globalCompositeOperation = 'screen'
      ctx.fillStyle = 'rgba(10,80,20,0.35)'
      ctx.fillRect(0, 0, W, H)
      ctx.globalCompositeOperation = 'source-over'
      for (let y = 0; y < H; y += 3) {
        ctx.fillStyle = 'rgba(0,0,0,0.12)'
        ctx.fillRect(0, y, W, 1)
      }
      for (let i = 0; i < 90; i++) {
        const a = Math.abs(Math.sin(i * 12.9898 + Math.floor(t * 24) * 78.233)) % 1
        const b = Math.abs(Math.sin(i * 39.3467 + Math.floor(t * 24) * 11.135)) % 1
        ctx.fillStyle = `rgba(180,255,180,${0.08 + a * 0.16})`
        ctx.fillRect(a * W, b * H, 2, 2)
      }
      const v = ctx.createRadialGradient(W / 2, H / 2, H * 0.4, W / 2, H / 2, W * 0.7)
      v.addColorStop(0, 'transparent')
      v.addColorStop(1, 'rgba(0,20,0,0.65)')
      ctx.fillStyle = v
      ctx.fillRect(0, 0, W, H)
    },
    thermal: (ctx, src) => {
      ctx.filter = 'grayscale(1) contrast(1.5) brightness(1.02)'
      ctx.drawImage(src, 0, 0)
      ctx.filter = 'none'
      ctx.globalCompositeOperation = 'multiply'
      const heat = ctx.createLinearGradient(0, H, W, 0)
      heat.addColorStop(0, '#050016')
      heat.addColorStop(0.3, '#5a1070')
      heat.addColorStop(0.55, '#d13b2e')
      heat.addColorStop(0.8, '#ff9d2a')
      heat.addColorStop(1, '#fff3b0')
      ctx.fillStyle = heat
      ctx.fillRect(0, 0, W, H)
      ctx.globalCompositeOperation = 'screen'
      ctx.fillStyle = 'rgba(120,20,120,0.18)'
      ctx.fillRect(0, 0, W, H)
      ctx.globalCompositeOperation = 'source-over'
    },
    pixelate: (ctx, src) => {
      const bw = Math.max(8, Math.round(W / 22))
      const bh = Math.max(5, Math.round(H / 22))
      const small = canvas(bw, bh)
      const sc = small.getContext('2d')!
      sc.drawImage(src, 0, 0, bw, bh)
      ctx.imageSmoothingEnabled = false
      ctx.drawImage(small, 0, 0, bw, bh, 0, 0, W, H)
      ctx.imageSmoothingEnabled = true
    },
    sketch: (ctx, src) => {
      const grey = canvas()
      const g = grey.getContext('2d')!
      g.filter = 'grayscale(1) contrast(1.1)'
      g.drawImage(src, 0, 0)
      // pencil look: divide a white page by a blurred negative of the frame
      ctx.filter = 'grayscale(1) contrast(1.25) brightness(1.08)'
      ctx.drawImage(grey, 0, 0)
      ctx.filter = 'blur(6px) invert(1) grayscale(1)'
      ctx.globalCompositeOperation = 'color-dodge'
      ctx.drawImage(grey, 0, 0)
      ctx.filter = 'none'
      ctx.globalCompositeOperation = 'source-over'
    },
    neon: (ctx, src, t) => {
      const grey = canvas()
      const g = grey.getContext('2d')!
      g.filter = 'grayscale(1) contrast(1.2)'
      g.drawImage(src, 0, 0)
      ctx.filter = 'invert(1) grayscale(1) blur(2px)'
      ctx.drawImage(grey, 0, 0)
      ctx.globalCompositeOperation = 'color-dodge'
      ctx.filter = 'none'
      ctx.drawImage(grey, 0, 0)
      ctx.globalCompositeOperation = 'source-over'
      ctx.filter = `saturate(4) hue-rotate(${(t * 90) % 360}deg) contrast(1.3) blur(1px)`
      ctx.globalAlpha = 0.85
      ctx.drawImage(ctx.canvas, 0, 0)
      ctx.globalAlpha = 1
      ctx.filter = 'none'
    },
    spin: (ctx, src, t) => {
      ctx.fillStyle = '#000'
      ctx.fillRect(0, 0, W, H)
      ctx.translate(W / 2, H / 2)
      ctx.rotate(t * 1.4)
      ctx.drawImage(src, -W / 2, -H / 2)
    },
    zoom: (ctx, src, t) => {
      const cycle = (t % 8) / 8
      const s = 1 + cycle * 0.4
      const w = W * s
      const h = H * s
      ctx.drawImage(src, (W - w) / 2, (H - h) / 2, w, h)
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
