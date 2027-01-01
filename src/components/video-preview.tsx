'use client'

// Orb and design language from Rare UI: https://rareui.com
import React, { useEffect, useRef, useState } from 'react'
import { AnimatePresence, MotionConfig, motion, type Transition } from 'motion/react'
import FluidOrb from '@/components/ui/fluid-orb'
import Hint from '@/components/hint'
import PromptBox, { type PromptEffort } from '@/components/ui/prompt-box'
import AiStatus from '@/components/ui/ai-status'
import Scrubber from '@/components/scrubber'
import StyleDeck from '@/components/style-deck'
import FxCanvas from '@/components/fx-canvas'
import { ACCENTS, STYLES, type Style } from '@/lib/styles'
import { rememberPick, suggestAgent } from '@/lib/agent'

const BLUE = '#1A73F2'
const TAP: Transition = { type: 'spring', duration: 0.25, bounce: 0.3 }
const SWAP: Transition = { type: 'spring', duration: 0.45, bounce: 0.15 }

type Source = { kind: 'file' | 'youtube'; value: string; key: number }
type Controls = { play(): void; pause(): void; seek(t: number): void; mute(m: boolean): void }
type PlayerState = { time: number; duration: number; playing: boolean; ready: boolean; error: string }

const EMPTY: PlayerState = { time: 0, duration: 0, playing: false, ready: false, error: '' }

function parseLink(raw: string): Omit<Source, 'key'> | null {
  const text = raw.trim()
  if (!text) return null
  let url: URL
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    return null
  }
  const host = url.hostname.replace(/^(www|m)\./, '')
  if (host === 'youtu.be' || host === 'youtube.com') {
    const id =
      host === 'youtu.be'
        ? url.pathname.slice(1).split('/')[0]
        : url.searchParams.get('v') ?? url.pathname.match(/^\/(?:shorts|embed|live)\/([^/]+)/)?.[1]
    return id && /^[\w-]{11}$/.test(id) ? { kind: 'youtube', value: id } : null
  }
  return url.hostname.includes('.') || url.hostname === 'localhost' ? { kind: 'file', value: url.href } : null
}

function formatTime(s: number) {
  if (!Number.isFinite(s) || s < 0) s = 0
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(Math.floor(s % 60)).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function Icon({ name, d }: { name: string; d: string }) {
  return (
    <span className="grid size-[18px] place-items-center">
      <AnimatePresence initial={false}>
        <motion.svg
          key={name}
          viewBox="0 0 24 24"
          className="col-start-1 row-start-1 size-[18px]"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
          initial={{ scale: 0.4, opacity: 0, filter: 'blur(4px)' }}
          animate={{ scale: 1, opacity: 1, filter: 'blur(0px)' }}
          exit={{ scale: 0.4, opacity: 0, filter: 'blur(4px)' }}
          transition={SWAP}
        >
          <path d={d} fill={name === 'play' || name === 'pause' ? 'currentColor' : 'none'} />
        </motion.svg>
      </AnimatePresence>
    </span>
  )
}

type PlayerProps = {
  id: string
  muted: boolean
  controls: React.RefObject<Controls | null>
  update: (patch: Partial<PlayerState>) => void
}

function FilePlayer({ id: src, muted, controls, update }: PlayerProps) {
  const ref = useRef<HTMLVideoElement>(null)

  useEffect(() => {
    const v = ref.current!
    controls.current = {
      play: () => void v.play().catch(() => {}),
      pause: () => v.pause(),
      seek: (t) => (v.currentTime = t),
      mute: (m) => (v.muted = m),
    }
    return () => {
      controls.current = null
    }
  }, [controls])

  const sync = () => {
    const v = ref.current!
    update({ time: v.currentTime, duration: Number.isFinite(v.duration) ? v.duration : 0 })
  }

  return (
    <video
      ref={ref}
      src={src}
      muted={muted}
      playsInline
      preload="auto"
      className="h-full w-full cursor-pointer object-contain"
      onClick={() => (ref.current!.paused ? controls.current?.play() : controls.current?.pause())}
      onLoadedMetadata={() => {
        sync()
        update({ ready: true }) // iOS may not fire loadeddata until play
      }}
      onDurationChange={sync}
      onTimeUpdate={sync}
      onPlay={() => update({ playing: true })}
      onPause={() => update({ playing: false })}
      onError={() => update({ error: "Couldn't play that video. Try an .mp4 or .webm file, or a YouTube link." })}
    />
  )
}

let youtubeApi: Promise<any> | null = null

function loadYouTube() {
  youtubeApi ??= new Promise((resolve, reject) => {
    const w = window as any
    if (w.YT?.Player) return resolve(w.YT)
    w.onYouTubeIframeAPIReady = () => resolve(w.YT)
    const script = document.createElement('script')
    script.src = 'https://www.youtube.com/iframe_api'
    script.onerror = () => {
      youtubeApi = null
      script.remove()
      reject()
    }
    document.head.appendChild(script)
  })
  return youtubeApi
}

function YouTubePlayer({ id, muted, controls, update }: PlayerProps) {
  const host = useRef<HTMLDivElement>(null)
  const mutedRef = useRef(muted)
  mutedRef.current = muted

  useEffect(() => {
    let player: any
    let timer: number | undefined
    let dead = false
    const mount = document.createElement('div')
    host.current!.appendChild(mount)

    loadYouTube()
      .then((YT) => {
        if (dead) return
        player = new YT.Player(mount, {
          videoId: id,
          width: '100%',
          height: '100%',
          playerVars: { controls: 0, rel: 0, playsinline: 1 },
          events: {
            onReady: () => {
              controls.current = {
                play: () => player.playVideo(),
                pause: () => player.pauseVideo(),
                seek: (t) => player.seekTo(t, true),
                mute: (m) => (m ? player.mute() : player.unMute()),
              }
              controls.current.mute(mutedRef.current)
              update({ ready: true, duration: player.getDuration() })
              timer = window.setInterval(
                () => update({ time: player.getCurrentTime(), duration: player.getDuration() }),
                250,
              )
            },
            onStateChange: (e: any) => update({ playing: e.data === YT.PlayerState.PLAYING }),
            onError: () => update({ error: "YouTube won't let this video play here. Try another one." }),
          },
        })
      })
      .catch(() => !dead && update({ error: "Couldn't reach YouTube. Check your connection." }))

    return () => {
      dead = true
      window.clearInterval(timer)
      controls.current = null
      player?.destroy()
      host.current?.replaceChildren()
    }
  }, [id, controls, update])

  return <div ref={host} className="h-full w-full" />
}

const EFFORTS: PromptEffort[] = [
  { id: '3', label: '3 styles' },
  { id: '4', label: 'Remix', color: '#1A73F2' },
  { id: '5', label: 'Go wild', color: '#FC4C01' },
]

type Props = { suggest?: (prompt: string) => Promise<Style[]>; demo?: string }

export default function VideoPreview({ suggest = suggestAgent, demo }: Props) {
  const [text, setText] = useState('')
  const [source, setSource] = useState<Source | null>(null)
  const [state, setState] = useState<PlayerState>(EMPTY)
  const [muted, setMuted] = useState(false)
  const [styles, setStyles] = useState<Style[]>(STYLES.slice(0, 3))
  const [style, setStyle] = useState<Style | null>(null)
  const lastPrompt = useRef('')
  const [agent, setAgent] = useState<{ state: 'thinking' | 'done' | 'error'; label: string } | null>(null)
  const [note, setNote] = useState('')
  const controls = useRef<Controls | null>(null)
  const stage = useRef<HTMLDivElement>(null)
  const glow = useRef<HTMLCanvasElement>(null)
  const accent = style ? ACCENTS[style.slug] : BLUE
  const update = React.useCallback((patch: Partial<PlayerState>) => setState((s) => ({ ...s, ...patch })), [])

  const picker = useRef<HTMLInputElement>(null)
  const localUrl = useRef('')

  // a clip from this device never leaves the browser
  const openFile = (file?: File) => {
    if (!file) return
    if (!file.type.startsWith('video/')) return setNote("That file isn't a video.")
    URL.revokeObjectURL(localUrl.current)
    localUrl.current = URL.createObjectURL(file)
    setNote('')
    setState(EMPTY)
    setSource({ kind: 'file', value: localUrl.current, key: Date.now() })
  }

  // one box for everything: a link loads a clip, anything else asks for styles
  const send = async (prompt: string, effort: PromptEffort) => {
    const words = prompt.trim().split(/\s+/)
    const link = words.length === 1 ? parseLink(words[0]) : null
    setNote('')
    if (link) {
      setAgent(null)
      setState(EMPTY)
      setSource({ ...link, key: Date.now() })
      return
    }
    lastPrompt.current = prompt
    setAgent({ state: 'thinking', label: 'Finding styles' })
    try {
      const found = await suggest(prompt)
      const count = Number(effort.id)
      const extras = STYLES.filter((s) => !found.some((f) => f.slug === s.slug)).sort(() => Math.random() - 0.5)
      const next = [...found, ...extras].slice(0, count)
      setStyles(next)
      setStyle(found[0] ?? null)
      setAgent({ state: 'done', label: found.length ? 'Here are your styles' : 'No close match, try these' })
    } catch {
      setAgent({ state: 'error', label: "Couldn't get styles. Try again." })
    }
  }

  const ready = state.ready && !state.error
  const seekable = ready && state.duration > 0
  // live looks only on direct files, so nothing is drawn over YouTube's player
  const live = ready && source?.kind === 'file'
  const Player = source?.kind === 'youtube' ? YouTubePlayer : FilePlayer
  const hint = state.error || note || (style && source?.kind === 'youtube' ? 'Live looks work on direct video files only.' : '')

  return (
    <MotionConfig reducedMotion="user">
      <div style={{ '--accent': accent } as React.CSSProperties} className="w-full max-w-[640px] space-y-4 font-[family-name:var(--font-open-runde,ui-rounded),ui-rounded,system-ui,sans-serif] font-medium text-black dark:text-white">
        <header className="flex items-center justify-center gap-2">
          <FluidOrb size={28} color={accent} />
          <motion.h1
            className="bg-[linear-gradient(90deg,currentColor_35%,var(--accent)_50%,currentColor_65%)] bg-[length:250%_100%] bg-clip-text text-xl font-semibold"
            style={{ WebkitTextFillColor: 'transparent' }}
            animate={{ backgroundPositionX: ['100%', '0%'] }}
            transition={{ duration: 3.5, repeat: Infinity, ease: 'linear', repeatDelay: 1.5 }}
          >
            Clippity
          </motion.h1>
        </header>

        <div className="relative isolate">
          {/* ambient light: the clip's own colours spill into the page */}
          <motion.div
            aria-hidden
            className="pointer-events-none absolute inset-2 -z-10 rounded-full blur-[48px] transition-colors duration-700"
            style={{ backgroundColor: live ? 'transparent' : accent }}
            animate={{ opacity: live ? 0.75 : 0.16, scale: live ? 1.08 : 1 }}
            transition={{ duration: 1.2 }}
          >
            <canvas ref={glow} width={32} height={18} className="h-full w-full" />
          </motion.div>
          <motion.div
            ref={stage}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault()
              openFile(e.dataTransfer.files[0])
            }}
            className="relative aspect-video overflow-hidden rounded-[32px] border border-black/[0.08] bg-[#F4F4F9] dark:border-white/10 dark:bg-[#0f0f0f]"
          >
            {source && !state.error && (
              <div className={`h-full w-full bg-black transition-opacity duration-500 ${state.ready ? 'opacity-100' : 'opacity-0'}`}>
                <Player key={source.key} id={source.value} muted={muted} controls={controls} update={update} />
              </div>
            )}
            {live && <FxCanvas stage={stage} glow={glow} slug={style?.slug} />}
            {/* a burst of the style's colour each time you switch */}
            {style && (
              <motion.div
                key={style.slug}
                aria-hidden
                className="pointer-events-none absolute inset-0 bg-[radial-gradient(circle_at_50%_100%,var(--accent),transparent_70%)]"
                initial={{ opacity: 0.9, scale: 0.2 }}
                animate={{ opacity: 0, scale: 2 }}
                transition={{ duration: 0.8, ease: 'easeOut' }}
              />
            )}
            <AnimatePresence>
              {!ready && (
                <motion.div
                  key="empty"
                  className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 sm:gap-4"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0, scale: 1.15, filter: 'blur(16px)' }}
                  transition={{ duration: 0.5 }}
                >
                  <motion.div animate={{ y: [0, -8, 0] }} transition={{ duration: 4, repeat: Infinity, ease: 'easeInOut' }} className="relative size-16 sm:size-32">
                    <div className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 scale-50 sm:scale-100">
                      <FluidOrb size={128} color={accent} className="shadow-[0_24px_60px_-12px_var(--accent)]" />
                    </div>
                  </motion.div>
                  <Hint text={state.error ? 'Nothing to preview' : source ? 'Loading your clip' : 'Drop a clip here or paste a link'} className="text-sm" />
                  {!source && (
                    <div className="pointer-events-auto flex gap-2">
                      <motion.button type="button" whileHover={{ scale: 1.05 }} whileTap={{ scale: 0.92 }} transition={TAP} onClick={() => picker.current?.click()} className="cursor-pointer rounded-full bg-black px-4 py-1.5 text-[13px] font-semibold text-white dark:bg-white dark:text-black">
                        Upload a clip
                      </motion.button>
                      {demo && (
                        <motion.button type="button" whileHover={{ scale: 1.05 }} whileTap={{ scale: 0.92 }} transition={TAP} onClick={() => setSource({ kind: 'file', value: demo, key: Date.now() })} className="cursor-pointer rounded-full bg-white px-4 py-1.5 text-[13px] font-semibold text-black shadow-sm dark:bg-[#262626] dark:text-white">
                          Try the demo
                        </motion.button>
                      )}
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        </div>

        <div className="flex items-center gap-3 rounded-[28px] bg-[#F4F4F9] py-1 pr-2 pl-2 dark:bg-[#1C1C1C]">
          <motion.button
            type="button"
            disabled={!ready}
            onClick={() => (state.playing ? controls.current?.pause() : controls.current?.play())}
            aria-label={state.playing ? 'Pause' : 'Play'}
            whileTap={{ scale: 0.88 }}
            transition={TAP}
            className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-full bg-white disabled:cursor-default disabled:text-[#868593]/50 dark:bg-[#0E0E0E]"
          >
            <Icon name={state.playing ? 'pause' : 'play'} d={state.playing ? 'M7.5 6h2v12h-2zM14.5 6h2v12h-2z' : 'M9 6.5 18 12l-9 5.5z'} />
          </motion.button>
          <Scrubber
            time={state.time}
            duration={state.duration}
            disabled={!seekable}
            format={formatTime}
            onSeek={(time) => {
              controls.current?.seek(time)
              update({ time })
            }}
          />
          <span className="shrink-0 text-xs font-semibold tabular-nums text-[#868593]">{formatTime(state.time)}</span>
          <motion.button
            type="button"
            onClick={() => {
              controls.current?.mute(!muted)
              setMuted(!muted)
            }}
            aria-label="Mute"
            aria-pressed={muted}
            whileTap={{ scale: 0.88 }}
            transition={TAP}
            className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-full text-[#868593] hover:text-black dark:hover:text-white"
          >
            <Icon name={muted ? 'muted' : 'sound'} d={muted ? 'M4 9h4l5-4v14l-5-4H4zM17 9.5l5 5M22 9.5l-5 5' : 'M4 9h4l5-4v14l-5-4H4zM17 9a4.5 4.5 0 0 1 0 6M19.5 6.5a8 8 0 0 1 0 11'} />
          </motion.button>
        </div>

        <Hint text={hint} role={state.error ? 'alert' : 'status'} className="text-center text-[#F2552C]" />

        <StyleDeck
          styles={styles}
          selected={style}
          onSelect={(next) => {
            setStyle(next)
            if (next && lastPrompt.current) rememberPick(lastPrompt.current, next.slug)
          }}
        />

        <div className="flex h-6 justify-center">
          <AnimatePresence>
            {agent && (
              <motion.div key="agent" initial={{ opacity: 0, filter: 'blur(8px)' }} animate={{ opacity: 1, filter: 'blur(0px)' }} exit={{ opacity: 0, filter: 'blur(8px)' }}>
                <AiStatus state={agent.state} label={agent.label} />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        <PromptBox
          className="w-full"
          value={text}
          onValueChange={setText}
          onSubmit={send}
          efforts={EFFORTS}
          hint="Hold for more styles"
          placeholder={['Paste a video or YouTube link', 'Make it feel retro', 'Something cinematic', 'Dreamy and minimal']}
          inputProps={{ 'aria-label': 'Link or style' }}
          actions={
            <motion.button type="button" aria-label="Upload a clip" whileTap={{ scale: 0.88 }} transition={TAP} onClick={() => picker.current?.click()} className="grid size-9 cursor-pointer place-items-center rounded-full bg-black/[0.06] text-xl text-[#868593] hover:text-black dark:bg-white/[0.08] dark:hover:text-white">
              +
            </motion.button>
          }
        />

        <input
          ref={picker}
          type="file"
          accept="video/*"
          hidden
          onChange={(e) => {
            openFile(e.target.files?.[0])
            e.target.value = ''
          }}
        />

        <p className="text-center text-xs text-[#868593]">
          Design and components from <a href="https://rareui.com" target="_blank" rel="noreferrer" className="underline">Rare UI</a>
        </p>
      </div>
    </MotionConfig>
  )
}
