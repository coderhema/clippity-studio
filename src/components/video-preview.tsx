'use client'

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
import { AgentError, boxPlayUrl, cutVideo, rememberPick, renderVideo, suggestAgent, transferVideo, type CutClip, type CutSegment, type CutStep } from '@/lib/agent'
import { cn } from '@/lib/utils'

const BLUE = '#1A73F2'
const TAP: Transition = { type: 'spring', duration: 0.25, bounce: 0.3 }
const SWAP: Transition = { type: 'spring', duration: 0.45, bounce: 0.15 }

type JobStatus = 'rendering' | 'rendered' | 'transferring' | 'transferred' | 'cutting' | 'cut' | 'error'
type Job = {
  kind: 'render' | 'transfer' | 'cut'
  status: JobStatus
  detail?: string
  error?: string
  setupUrl?: string
  url?: string
  download?: string
  /** One line per rendered scene, e.g. "Clip 2 · 0:02–0:05 · VHS · 0.5× speed". */
  segments?: string[]
  recipes?: string[]
  shareUrl?: string
  /** Id of the stored edit in Box, played back through the agent's /box route. */
  boxFileId?: string
  boxError?: string
  boxSetupUrl?: string
}

const JOB_STATES: Record<string, { label?: string; active?: boolean }> = {
  rendering: { label: 'Rendering clip', active: true },
  rendered: { label: 'Clip rendered', active: false },
  transferring: { label: 'Restyling with AI', active: true },
  transferred: { label: 'Restyled with AI', active: false },
  cutting: { label: 'Editing with the agent', active: true },
  cut: { label: 'Edit ready', active: false },
}

function readAsDataUri(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const raw = String(reader.result ?? '')
      const comma = raw.indexOf(',')
      resolve(comma > 0 ? `data:video/mp4;base64,${raw.slice(comma + 1)}` : raw)
    }
    reader.onerror = () => reject(new Error("Couldn't read that clip."))
    reader.readAsDataURL(file)
  })
}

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

// --- the edit room: several clips, @mentions, and the agent's live trail -----

const MAX_CLIPS = 8
const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|ogv|3gp)$/i
const isVideoFile = (file: File) => file.type.startsWith('video/') || VIDEO_EXT.test(file.name)

/** A clip in the edit, in the order the agent receives it. */
type Clip = { id: number; kind: 'file' | 'youtube'; value: string; name: string; file?: File }

type MentionOption = { key: string; group: 'Clips' | 'Effects'; insert: string; label: string; detail: string }

const EFFECT_OPTIONS: { slug: string; name: string }[] = [
  ...STYLES.map((s) => ({ slug: s.slug, name: s.name })),
  { slug: 'punch-in', name: 'Punch in' },
  { slug: 'shake', name: 'Shake' },
]

function buildMentionOptions(clips: Clip[], rawQuery: string): MentionOption[] {
  const query = rawQuery.toLowerCase()
  const clipOptions: MentionOption[] = clips.map((clip, i) => ({
    key: `clip-${clip.id}`,
    group: 'Clips',
    insert: `clip${i + 1}`,
    label: `Clip ${i + 1}`,
    detail: clip.name,
  }))
  const effectOptions: MentionOption[] = EFFECT_OPTIONS.map((effect) => ({
    key: `fx-${effect.slug}`,
    group: 'Effects',
    insert: effect.slug,
    label: effect.name,
    detail: 'effect',
  }))
  const all = [...clipOptions, ...effectOptions]
  if (!query) return all.slice(0, 8)
  return all
    .filter(
      (option) =>
        option.insert.toLowerCase().includes(query) ||
        option.label.toLowerCase().includes(query) ||
        (option.group === 'Clips' && option.detail.toLowerCase().includes(query)),
    )
    .slice(0, 10)
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/i

/** Pull the first link out of a sentence: the words are the instruction, the link is the reference to match. */
function splitReference(prompt: string): { instruction: string; reference?: string } {
  const match = prompt.match(URL_IN_TEXT)
  if (!match) return { instruction: prompt.trim() }
  const reference = match[0].replace(/[)\].,;:!?]+$/g, '')
  const instruction = prompt.replace(match[0], ' ').replace(/\s+/g, ' ').trim()
  return { instruction: instruction || 'Match the cuts and pacing', reference }
}

const CUT_INTENT =
  /\b(cut|cuts|cutting|trim|trims|trimming|clip|clips|clipping|keep|keeps|remove|removes|drop|skip|take|only|last|first|montage|supercut|highlight|highlights|reel|trailer|edit|edits|editing|b-?roll|jump[- ]?cuts?|slow[- ]?mo|slow[- ]?motion|speed|speeds|faster|reverse|rewind|loop|transition|transitions|dissolve|whip|flash|fade|shake|shaky|jitter|handheld|punch[- ]?in|zoom|snap zoom|vhs|fisheye|kaleido\w*|glitch|slit[- ]?scan|wiggle\w*|morph\w*|trippy|trip|void|monochrome|black and white|grayscale|grey?s?cale|noir|aspect[- ]?ratio|letterbox|combine|join|together|merge|both|all clips|use all|match the (cuts|edit|pacing|rhythm)|same (cuts|edit|pacing|rhythm)|b-rolls|re-?order|reorder|punched? in)\b/i

const CLOCK = /\b\d{1,2}:\d{2}\b/

function wantsCut(prompt: string): boolean {
  return CLOCK.test(prompt) || CUT_INTENT.test(prompt)
}

function effectLabel(slug?: string): string | null {
  if (!slug) return null
  const known = STYLES.find((s) => s.slug === slug)
  if (known) return known.name
  if (slug === 'punch-in') return 'Punch in'
  if (slug === 'shake') return 'Shake'
  return slug
}

function describeSegment(segment: CutSegment): string {
  const parts = [`Clip ${segment.source + 1}`, `${formatTime(segment.start)}–${formatTime(segment.end)}`]
  const effect = effectLabel(segment.effect)
  if (effect) parts.push(effect)
  if (segment.speed != null && segment.speed !== 1) parts.push(`${segment.speed}× speed`)
  if (segment.reverse) parts.push('reversed')
  if (segment.transition && segment.transition !== 'cut') parts.push(`${segment.transition} transition`)
  return parts.join(' · ')
}

type Props = { suggest?: (prompt: string) => Promise<Style[]>; demo?: string }

export default function VideoPreview({ suggest = suggestAgent, demo }: Props) {
  const [text, setText] = useState('')
  const [clips, setClips] = useState<Clip[]>([])
  const [activeId, setActiveId] = useState<number | null>(null)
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
  const update = React.useCallback((patch: Partial<PlayerState>) => setState((s) => ({ ...s, ...patch })), [])

  const picker = useRef<HTMLInputElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const resultUrl = useRef('')
  const runRef = useRef(0)
  const clipSeq = useRef(0)
  const clipsRef = useRef<Clip[]>([])
  clipsRef.current = clips
  const [job, setJob] = useState<Job | null>(null)
  const [cuttingNow, setCuttingNow] = useState(false)
  const [steps, setSteps] = useState<CutStep[]>([])
  const stepsList = useRef<HTMLOListElement>(null)
  // the "@..." the caret currently sits in, if any
  const [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null)

  const accent = style ? ACCENTS[style.slug] : BLUE
  const active = clips.find((clip) => clip.id === activeId) ?? null
  const source: Source | null = active ? { kind: active.kind, value: active.value, key: active.id } : null
  // the File behind the active preview, so it can be uploaded for rendering/restyling
  const localFile = active?.file ?? null
  // a pasted direct link that isn't uploaded and isn't YouTube
  const directUrl = active && active.kind === 'file' && !active.file && /^https?:\/\//i.test(active.value) ? active.value : ''
  const busy = job?.status === 'rendering' || job?.status === 'transferring' || cuttingNow
  const options = buildMentionOptions(clips, mention?.query ?? '')
  const cutFailed = !cuttingNow && job?.kind === 'cut' && job.status === 'error'

  // previews stay in the browser until you render or restyle the clip
  const clearResult = () => {
    runRef.current += 1
    if (resultUrl.current) {
      URL.revokeObjectURL(resultUrl.current)
      resultUrl.current = ''
    }
    setJob(null)
    setCuttingNow(false)
    setSteps([])
  }

  const selectClip = (id: number) => {
    if (id === activeId) return
    if (!clips.some((clip) => clip.id === id)) return
    clearResult()
    setNote('')
    setState(EMPTY)
    setActiveId(id)
  }

  const addFiles = (files: File[]) => {
    const videos = files.filter(isVideoFile)
    if (videos.length === 0) {
      if (files.length) setNote("That file isn't a video.")
      return
    }
    const room = MAX_CLIPS - clips.length
    if (room <= 0) return setNote(`Up to ${MAX_CLIPS} clips can be edited at once.`)
    const take = videos.slice(0, room)
    const added: Clip[] = take.map((file) => ({
      id: ++clipSeq.current,
      kind: 'file',
      value: URL.createObjectURL(file),
      name: file.name,
      file,
    }))
    clearResult()
    setNote(videos.length > room ? `Up to ${MAX_CLIPS} clips can be edited at once.` : '')
    setState(EMPTY)
    setClips((prev) => [...prev, ...added])
    setActiveId(added[added.length - 1].id)
  }

  const addLink = (link: Omit<Source, 'key'>) => {
    const existing = clips.find((clip) => clip.kind === link.kind && clip.value === link.value)
    if (existing) return selectClip(existing.id)
    if (clips.length >= MAX_CLIPS) return setNote(`Up to ${MAX_CLIPS} clips can be edited at once.`)
    let name = link.value
    if (link.kind === 'youtube') {
      name = `YouTube ${link.value}`
    } else {
      try {
        const url = new URL(link.value)
        const last = url.pathname.split('/').filter(Boolean).pop()
        name = last ? decodeURIComponent(last) : url.hostname.replace(/^www\./, '')
      } catch {
        name = link.value
      }
    }
    const clip: Clip = { id: ++clipSeq.current, kind: link.kind, value: link.value, name }
    clearResult()
    setNote('')
    setState(EMPTY)
    setClips((prev) => [...prev, clip])
    setActiveId(clip.id)
  }

  const removeClip = (id: number) => {
    const index = clips.findIndex((clip) => clip.id === id)
    if (index < 0) return
    const target = clips[index]
    if (target.kind === 'file' && target.value.startsWith('blob:')) URL.revokeObjectURL(target.value)
    const next = clips.filter((clip) => clip.id !== id)
    setClips(next)
    if (activeId === id) {
      const neighbour = next[index] ?? next[index - 1] ?? null
      clearResult()
      setNote('')
      setState(EMPTY)
      setActiveId(neighbour ? neighbour.id : null)
    }
  }

  // the bundled demo is served as a file too, so it can be rendered and restyled
  const openDemo = async () => {
    if (!demo) return
    try {
      const res = await fetch(demo)
      if (!res.ok) throw new Error()
      const blob = await res.blob()
      addFiles([new File([blob], demo.split('/').pop() || 'demo.webm', { type: blob.type || 'video/webm' })])
    } catch {
      setNote("Couldn't load the demo clip.")
    }
  }

  useEffect(() => {
    return () => {
      for (const clip of clipsRef.current) {
        if (clip.kind === 'file' && clip.value.startsWith('blob:')) URL.revokeObjectURL(clip.value)
      }
      URL.revokeObjectURL(resultUrl.current)
    }
  }, [])

  useEffect(() => {
    const el = stepsList.current
    if (el) el.scrollTop = el.scrollHeight
  }, [steps])

  // --- @mentions ------------------------------------------------------------

  const detectMention = (el: HTMLTextAreaElement) => {
    const caret = el.selectionStart ?? el.value.length
    const before = el.value.slice(0, caret)
    const match = /(^|\s)@([\w-]*)$/.exec(before)
    if (!match) {
      setMention(null)
      return
    }
    const query = match[2]
    const start = caret - query.length - 1
    setMention((current) => (current && current.start === start && current.query === query ? current : { start, query, index: 0 }))
  }

  const pickMention = (option: MentionOption) => {
    if (!mention) return
    const el = inputRef.current
    const end = el?.selectionStart ?? text.length
    const next = `${text.slice(0, mention.start)}@${option.insert} ${text.slice(end)}`
    const pos = mention.start + 1 + option.insert.length + 1
    setText(next)
    setMention(null)
    requestAnimationFrame(() => {
      const field = inputRef.current
      if (!field) return
      field.focus()
      field.setSelectionRange(pos, pos)
    })
  }

  const onInputChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    setText(event.target.value)
    detectMention(event.target)
  }

  const onInputClick = (event: React.MouseEvent<HTMLTextAreaElement>) => detectMention(event.currentTarget)

  const onInputKeyUp = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) detectMention(event.currentTarget)
  }

  const onInputKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (!mention || options.length === 0) return
    const total = options.length
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const delta = event.key === 'ArrowDown' ? 1 : -1
      setMention((m) => (m ? { ...m, index: (Math.min(m.index, total - 1) + delta + total) % total } : m))
    } else if (event.key === 'Enter' || event.key === 'Tab') {
      event.preventDefault()
      pickMention(options[Math.min(mention.index, total - 1)])
    } else if (event.key === 'Escape') {
      event.preventDefault()
      setMention(null)
    }
  }

  const onInputBlur = () => setMention(null)

  // --- render / restyle ------------------------------------------------------

  const runRender = async () => {
    if (!localFile || !style || busy) return
    const run = ++runRef.current
    if (resultUrl.current) {
      URL.revokeObjectURL(resultUrl.current)
      resultUrl.current = ''
    }
    setSteps([])
    const slug = style.slug
    const name = style.name
    setJob({ kind: 'render', status: 'rendering' })
    try {
      const blob = await renderVideo(localFile, slug)
      if (run !== runRef.current) return
      const url = URL.createObjectURL(blob)
      resultUrl.current = url
      setJob({ kind: 'render', status: 'rendered', detail: name, url, download: `clippity-${slug}.mp4` })
    } catch (err) {
      if (run !== runRef.current) return
      setJob({ kind: 'render', status: 'error', error: err instanceof Error ? err.message : 'The render failed.' })
    }
  }

  const runTransfer = async () => {
    if (busy) return
    const typed = text.trim()
    if (!localFile && !directUrl) return
    if (!style && !typed) return setNote('Pick a style or type what to change first.')
    const run = ++runRef.current
    if (resultUrl.current) {
      URL.revokeObjectURL(resultUrl.current)
      resultUrl.current = ''
    }
    setSteps([])
    setNote('')
    setJob({ kind: 'transfer', status: 'transferring' })
    try {
      const video = localFile ? await readAsDataUri(localFile) : directUrl
      if (run !== runRef.current) return
      const result = await transferVideo({ video, style: style?.slug, prompt: typed || undefined })
      if (run !== runRef.current) return
      setJob({ kind: 'transfer', status: 'transferred', detail: result.model, url: result.video, download: 'clippity-ai.mp4' })
    } catch (err) {
      if (run !== runRef.current) return
      const setupUrl = err instanceof AgentError ? err.setupUrl : undefined
      setJob({ kind: 'transfer', status: 'error', error: err instanceof Error ? err.message : 'The restyle failed.', setupUrl })
    }
  }

  // --- the agent: cut, join and effect every clip you've added --------------

  const runCut = async (instruction: string, reference?: string) => {
    const words = instruction.trim()
    if (busy) return
    if (clips.length === 0) return setNote('Upload a clip or paste a video link first.')
    if (!words) return setNote('Say what to cut or edit, for example "0:05 to 0:12".')
    const run = ++runRef.current
    if (resultUrl.current) {
      URL.revokeObjectURL(resultUrl.current)
      resultUrl.current = ''
    }
    setNote('')
    setSteps([])
    setCuttingNow(true)
    setJob({ kind: 'cut', status: 'cutting' })
    const payload: CutClip[] = clips.map((clip) => {
      if (clip.file) return { file: clip.file, name: clip.name }
      const url = clip.kind === 'youtube' ? `https://www.youtube.com/watch?v=${clip.value}` : clip.value
      return { url, name: clip.name }
    })
    try {
      const result = await cutVideo({
        clips: payload,
        instruction: words,
        reference,
        onProgress: (step) => {
          if (run !== runRef.current) return
          setSteps((prev) => {
            const next = [...prev]
            const lastIndex = next.length - 1
            // keep one live "Rendering scene i of N" line instead of a new one per scene
            if (step.scene != null && lastIndex >= 0 && next[lastIndex].scene != null) next[lastIndex] = step
            else next.push(step)
            return next.slice(-40)
          })
        },
      })
      if (run !== runRef.current) return
      const url = URL.createObjectURL(result.blob)
      resultUrl.current = url
      const sceneCount = result.segments.length
      const seconds = Math.round(result.output ?? result.duration)
      const parts = [`${sceneCount} scene${sceneCount === 1 ? '' : 's'}`]
      if (result.cuts?.length) parts.push(`matched ${result.cuts.length} cuts in the reference`)
      else if (result.source === 'reference') parts.push('matched the reference rhythm')
      parts.push(`${seconds}s`)
      setJob({
        kind: 'cut',
        status: 'cut',
        detail: parts.join(' · '),
        url,
        download: 'clippity-cut.mp4',
        segments: result.segments.map(describeSegment),
        recipes: result.recipes?.slice(0, 4).map((recipe) => recipe.name),
        shareUrl: result.shareUrl ?? result.boxUrl,
        boxFileId: result.boxFileId,
        boxError: result.boxError,
        boxSetupUrl: result.boxSetupUrl,
      })
    } catch (err) {
      if (run !== runRef.current) return
      setJob({ kind: 'cut', status: 'error', error: err instanceof Error ? err.message : 'The cut failed.' })
    } finally {
      if (run === runRef.current) setCuttingNow(false)
    }
  }

  const cancelCut = () => {
    runRef.current += 1
    setCuttingNow(false)
    setJob((current) => (current?.kind === 'cut' && current.status === 'cutting' ? null : current))
    setSteps([])
  }

  // the Clip button always asks the agent to edit, whatever is in the box
  const handleClip = () => {
    const trimmed = text.trim()
    setMention(null)
    setAgent(null)
    if (!trimmed) {
      if (clips.length === 0) setNote('Upload a clip or paste a video link first.')
      else setNote('Tell the agent what to cut or edit, for example "0:05 to 0:12", or type @ to mention a clip or effect.')
      inputRef.current?.focus()
      return
    }
    const words = trimmed.split(/\s+/)
    const link = words.length === 1 ? parseLink(words[0]) : null
    if (link) {
      setText('')
      addLink(link)
      return
    }
    const { instruction, reference } = splitReference(trimmed)
    setText('')
    void runCut(instruction, reference)
  }

  // one box for everything: a link adds a clip, an edit request goes to the agent, anything else asks for styles
  const send = async (prompt: string, effort: PromptEffort) => {
    const trimmed = prompt.trim()
    const words = trimmed.split(/\s+/)
    const link = words.length === 1 ? parseLink(words[0]) : null
    setNote('')
    setMention(null)
    if (link) {
      setAgent(null)
      addLink(link)
      return
    }
    if (clips.length > 0) {
      const { instruction, reference } = splitReference(trimmed)
      const combining = clips.length > 1 && /\b(clips|videos|combine|join|together|merge|both|all)\b/i.test(instruction)
      if (reference || wantsCut(instruction) || combining) {
        setAgent(null)
        void runCut(instruction, reference)
        return
      }
    }
    setSteps([])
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
  // the finished edit plays in the stage in place of the source clip
  const shown = job?.url && (job.status === 'rendered' || job.status === 'transferred' || job.status === 'cut') ? job.url : ''
  const live = ready && active?.kind === 'file' && !shown
  const Player = active?.kind === 'youtube' ? YouTubePlayer : FilePlayer
  const hint = state.error || note || (style && active?.kind === 'youtube' ? 'Live looks work on direct video files only.' : '')
  const canTransfer = Boolean(localFile) || Boolean(directUrl)
  const canRender = Boolean(localFile && style) && !busy
  const canRestyle = canTransfer && Boolean(style || text.trim()) && !busy

  const mentionRows: React.ReactNode[] = []
  let mentionGroup = ''
  options.forEach((option, i) => {
    if (option.group !== mentionGroup) {
      mentionGroup = option.group
      mentionRows.push(
        <li key={`group-${mentionGroup}`} role="presentation" className="px-3 pt-2 pb-1 text-[11px] font-semibold tracking-wide text-[#868593] uppercase">
          {mentionGroup}
        </li>,
      )
    }
    const on = i === Math.min(mention?.index ?? 0, options.length - 1)
    mentionRows.push(
      <li key={option.key} role="presentation">
        <button
          type="button"
          role="option"
          aria-selected={on}
          tabIndex={-1}
          onMouseDown={(event) => {
            event.preventDefault()
            pickMention(option)
          }}
          onMouseEnter={() => setMention((m) => (m ? { ...m, index: i } : m))}
          className={cn(
            'flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-[13px] font-semibold',
            on ? 'bg-black text-white dark:bg-white dark:text-black' : 'text-black dark:text-white',
          )}
        >
          <span className="shrink-0">{option.label}</span>
          <span className="truncate text-[11px] font-medium opacity-60">{option.detail}</span>
        </button>
      </li>,
    )
  })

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
              addFiles(Array.from(e.dataTransfer.files))
            }}
            className="relative aspect-video overflow-hidden rounded-[32px] border border-black/[0.08] bg-[#F4F4F9] dark:border-white/10 dark:bg-[#0f0f0f]"
          >
            {shown ? (
              <motion.div key="result" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.35 }} className="h-full w-full bg-black">
                <video key={shown} src={shown} controls playsInline className="h-full w-full object-contain" />
              </motion.div>
            ) : (
              <>
                {source && !state.error && (
                  <div className={`h-full w-full bg-black transition-opacity duration-500 ${state.ready ? 'opacity-100' : 'opacity-0'}`}>
                    <Player key={source.key} id={source.value} muted={muted} controls={controls} update={update} />
                  </div>
                )}
              </>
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
              {!ready && !shown && (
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
                  <Hint text={state.error ? 'Nothing to preview' : active ? 'Loading your clip' : 'Drop clips here or paste a link'} className="text-sm" />
                  {!active && (
                    <div className="pointer-events-auto flex gap-2">
                      <motion.button type="button" whileHover={{ scale: 1.05 }} whileTap={{ scale: 0.92 }} transition={TAP} onClick={() => picker.current?.click()} className="cursor-pointer rounded-full bg-black px-4 py-1.5 text-[13px] font-semibold text-white dark:bg-white dark:text-black">
                        Upload a clip
                      </motion.button>
                      {demo && (
                        <motion.button type="button" whileHover={{ scale: 1.05 }} whileTap={{ scale: 0.92 }} transition={TAP} onClick={() => void openDemo()} className="cursor-pointer rounded-full bg-white px-4 py-1.5 text-[13px] font-semibold text-black shadow-sm dark:bg-[#262626] dark:text-white">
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

        {/* the clips in this edit, in the order the agent receives them */}
        {clips.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-1.5" role="group" aria-label="Clips in this edit">
            {clips.map((clip, i) => {
              const on = clip.id === activeId
              return (
                <div
                  key={clip.id}
                  className={cn(
                    'flex max-w-full items-center rounded-full text-xs font-semibold transition-colors',
                    on ? 'bg-black text-white dark:bg-white dark:text-black' : 'bg-[#F4F4F9] text-black/70 hover:text-black dark:bg-[#1C1C1C] dark:text-white/70 dark:hover:text-white',
                  )}
                >
                  <button type="button" onClick={() => selectClip(clip.id)} aria-pressed={on} title={`Preview ${clip.name}`} className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full py-1.5 pr-1 pl-3">
                    <span className={cn('grid size-4 shrink-0 place-items-center rounded-full text-[10px] font-bold', on ? 'bg-white/20 dark:bg-black/10' : 'bg-black/[0.06] dark:bg-white/10')}>{i + 1}</span>
                    <span className="max-w-[130px] truncate">{clip.name}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => removeClip(clip.id)}
                    aria-label={`Remove clip ${i + 1}`}
                    title={`Remove clip ${i + 1}`}
                    className={cn(
                      'mr-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-full transition-colors',
                      on ? 'hover:bg-white/20 dark:hover:bg-black/10' : 'hover:bg-black/[0.08] dark:hover:bg-white/10',
                    )}
                  >
                    <svg viewBox="0 0 24 24" className="size-3" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
                      <path d="M6 6l12 12M18 6 6 18" />
                    </svg>
                  </button>
                </div>
              )
            })}
          </div>
        )}

        {!shown && (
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
        )}

        <Hint text={hint} role={state.error ? 'alert' : 'status'} className="text-center text-[#F2552C]" />

        <StyleDeck
          styles={styles}
          selected={style}
          onSelect={(next) => {
            setStyle(next)
            if (next && lastPrompt.current) rememberPick(lastPrompt.current, next.slug)
          }}
        />

        {/* real output: render the selected look with ffmpeg, or restyle with AI */}
        <div className="flex flex-wrap items-center justify-center gap-2">
          <motion.button
            type="button"
            disabled={!canRender}
            onClick={() => void runRender()}
            whileHover={canRender ? { scale: 1.04 } : undefined}
            whileTap={canRender ? { scale: 0.94 } : undefined}
            transition={TAP}
            title={!localFile ? 'Upload a clip to render it' : !style ? 'Pick a style to render' : `Render ${style.name} to an MP4`}
            className="cursor-pointer rounded-full bg-black px-4 py-2 text-[13px] font-semibold text-white disabled:cursor-default disabled:opacity-35 dark:bg-white dark:text-black"
          >
            {job?.status === 'rendering' ? 'Rendering…' : 'Render this look'}
          </motion.button>
          <motion.button
            type="button"
            disabled={!canRestyle}
            onClick={() => void runTransfer()}
            whileHover={canRestyle ? { scale: 1.04 } : undefined}
            whileTap={canRestyle ? { scale: 0.94 } : undefined}
            transition={TAP}
            title={!canTransfer ? 'Upload a clip first' : 'Restyle the clip with AI (Hugging Face image-to-video)'}
            className="cursor-pointer rounded-full bg-white px-4 py-2 text-[13px] font-semibold text-black shadow-sm ring-1 ring-black/[0.06] disabled:cursor-default disabled:opacity-35 dark:bg-[#262626] dark:text-white dark:ring-white/10"
          >
            {job?.status === 'transferring' ? 'Restyling…' : 'Restyle with AI'}
          </motion.button>
        </div>

        <div className="flex min-h-6 flex-col items-center gap-1">
          <AnimatePresence initial={false}>
            {job && (
              <motion.div key="job" initial={{ opacity: 0, filter: 'blur(8px)' }} animate={{ opacity: 1, filter: 'blur(0px)' }} exit={{ opacity: 0, filter: 'blur(8px)' }} className="flex flex-col items-center gap-1">
                <AiStatus state={job.status} states={JOB_STATES} detail={job.detail} />
                {job.error && (
                  <p role="alert" className="max-w-[560px] text-center text-xs leading-relaxed text-[#F2552C]">
                    {job.error}
                    {job.setupUrl && (
                      <>
                        {' '}
                        <a href={job.setupUrl} target="_blank" rel="noreferrer" className="font-semibold underline">
                          Connect Hugging Face
                        </a>
                      </>
                    )}
                  </p>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* the finished edit is shown above, in the stage, so the room doesn't stretch */}
        {job?.url && (job.status === 'rendered' || job.status === 'transferred' || job.status === 'cut') && (
          <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={SWAP} className="space-y-2">
            {job.kind === 'cut' && job.segments && job.segments.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex flex-wrap justify-center gap-1.5">
                  {job.segments.map((line, i) => (
                    <span key={`${i}-${line}`} className="rounded-full bg-[#F4F4F9] px-2.5 py-1 text-[11px] font-semibold text-black/70 dark:bg-[#1C1C1C] dark:text-white/70">
                      {line}
                    </span>
                  ))}
                </div>
                {job.recipes && job.recipes.length > 0 && (
                  <p className="text-center text-[11px] leading-relaxed text-[#868593]">Style library: {job.recipes.join(', ')}</p>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <a
                href={job.kind === 'cut' && job.boxFileId ? boxPlayUrl(job.boxFileId, Boolean(job.download)) : job.url}
                download={job.download}
                target={job.download ? undefined : '_blank'}
                rel={job.download ? undefined : 'noreferrer'}
                className="rounded-full bg-black px-4 py-1.5 text-[13px] font-semibold text-white dark:bg-white dark:text-black"
              >
                {job.download ? 'Download MP4' : 'Open MP4'}
              </a>
              {job.kind === 'cut' && job.shareUrl && (
                <a href={job.shareUrl} target="_blank" rel="noreferrer" className="rounded-full bg-[#1A73F2] px-4 py-1.5 text-[13px] font-semibold text-white">
                  Open in Box
                </a>
              )}
              {job.kind === 'cut' && job.boxFileId && (
                <span className="rounded-full bg-[#1A73F2]/10 px-3 py-1 text-[11px] font-semibold text-[#1A73F2]">Saved to Box</span>
              )}
            </div>
            {job.kind === 'cut' && !job.shareUrl && (job.boxSetupUrl || job.boxError) && (
              <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-center text-[11px] leading-relaxed text-[#868593]">
                {job.boxSetupUrl && (
                  <a href={job.boxSetupUrl} target="_blank" rel="noreferrer" className="font-semibold underline decoration-dotted underline-offset-2 hover:text-black dark:hover:text-white">
                    Connect Box for share links
                  </a>
                )}
                {job.boxError && <span>{job.boxSetupUrl ? `· ${job.boxError}` : `Box: ${job.boxError}`}</span>}
              </p>
            )}
          </motion.div>
        )}

        <div className="flex h-6 justify-center">
          <AnimatePresence>
            {agent && (
              <motion.div key="agent" initial={{ opacity: 0, filter: 'blur(8px)' }} animate={{ opacity: 1, filter: 'blur(0px)' }} exit={{ opacity: 0, filter: 'blur(8px)' }}>
                <AiStatus state={agent.state} label={agent.label} />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* what the agent is doing, line by line, with a cursor on the live step */}
        {steps.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            transition={SWAP}
            className="rounded-[20px] border border-black/[0.08] bg-white/80 p-3 dark:border-white/10 dark:bg-[#141414]"
          >
            <div className="mb-2 flex items-center justify-between gap-2 px-1">
              <span className="flex items-center gap-2 text-[11px] font-semibold tracking-wide text-[#868593] uppercase">
                <motion.span
                  aria-hidden
                  className={cn('size-1.5 rounded-full', cuttingNow ? 'bg-[#FC087D]' : cutFailed ? 'bg-[#F2552C]' : 'bg-emerald-500')}
                  animate={cuttingNow ? { opacity: [1, 0.25, 1] } : { opacity: 1 }}
                  transition={cuttingNow ? { duration: 1, repeat: Infinity, ease: 'easeInOut' } : undefined}
                />
                {cuttingNow ? 'Agent at work' : cutFailed ? 'Agent stopped' : 'Agent finished'}
              </span>
              {cuttingNow && <span className="text-[11px] font-medium text-[#868593]">Press stop to cancel</span>}
            </div>
            <ol ref={stepsList} aria-live="polite" aria-label="Agent steps" className="max-h-48 space-y-1.5 overflow-y-auto px-1">
              {steps.map((step, i) => {
                const live = cuttingNow && i === steps.length - 1
                const dead = cutFailed && i === steps.length - 1
                return (
                  <motion.li
                    key={`${i}-${step.label}`}
                    initial={{ opacity: 0, y: 4 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={TAP}
                    className={cn(
                      'flex items-start gap-2 text-[12px] leading-snug',
                      live ? 'font-semibold text-black dark:text-white' : dead ? 'font-medium text-[#F2552C]' : 'text-[#868593]',
                    )}
                  >
                    <span className="mt-[1px] grid size-4 shrink-0 place-items-center" aria-hidden>
                      {live ? (
                        <motion.svg
                          viewBox="0 0 24 24"
                          className="size-4 text-[#FC087D] drop-shadow-[0_2px_6px_rgba(252,8,125,0.45)]"
                          fill="currentColor"
                          animate={{ x: [0, 2, 0], y: [0, -2, 0] }}
                          transition={{ duration: 0.9, repeat: Infinity, ease: 'easeInOut' }}
                        >
                          <path d="M5 3.5 19 11l-6.2 1.6L10.6 19z" />
                        </motion.svg>
                      ) : dead ? (
                        <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round">
                          <path d="M6 6l12 12M18 6 6 18" />
                        </svg>
                      ) : (
                        <motion.svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" initial={{ scale: 0.4, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}>
                          <path d="m5 12.5 4.2 4.2L19 7" />
                        </motion.svg>
                      )}
                    </span>
                    <span className="min-w-0 flex-1 break-words">
                      {step.label}
                      {live && (
                        <span className="ml-1.5 inline-flex items-center gap-[3px] align-middle" aria-hidden>
                          {[0, 1, 2].map((dot) => (
                            <motion.span
                              key={dot}
                              className="size-1 rounded-full bg-current"
                              animate={{ opacity: [0.2, 1, 0.2] }}
                              transition={{ duration: 0.9, repeat: Infinity, delay: dot * 0.15 }}
                            />
                          ))}
                        </span>
                      )}
                    </span>
                  </motion.li>
                )
              })}
            </ol>
          </motion.div>
        )}

        <PromptBox
          className="w-full"
          value={text}
          onValueChange={setText}
          onSubmit={send}
          status={cuttingNow ? 'streaming' : 'idle'}
          onStop={cancelCut}
          efforts={EFFORTS}
          hint="Hold for more styles"
          placeholder={['Paste a video link', 'Cut from 0:05 to 0:12', 'Make a montage with @clip1 and @clip2', 'Make @clip1 look like this https://…', 'Make it feel retro']}
          inputRef={inputRef}
          inputProps={{
            'aria-label': 'Link, edit or style',
            'aria-expanded': Boolean(mention && options.length > 0),
            'aria-controls': 'clippity-mentions',
            onChange: onInputChange,
            onClick: onInputClick,
            onKeyDown: onInputKeyDown,
            onKeyUp: onInputKeyUp,
            onBlur: onInputBlur,
          }}
          actions={
            <>
              <motion.button
                type="button"
                aria-label="Clip with the agent"
                title="Clip & edit with the agent"
                whileTap={{ scale: 0.92 }}
                transition={TAP}
                onClick={handleClip}
                disabled={cuttingNow}
                className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-[#FC087D] px-3 text-[13px] font-semibold text-white shadow-[0_6px_18px_-8px_#FC087D] disabled:cursor-default disabled:opacity-35"
              >
                <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="6" cy="6" r="3" />
                  <circle cx="6" cy="18" r="3" />
                  <path d="M20 4 8.12 15.88M14.47 14.48 20 20M8.12 8.12 12 12" />
                </svg>
                {cuttingNow ? 'Clipping…' : 'Clip'}
              </motion.button>
              <motion.button
                type="button"
                aria-label="Add a clip"
                title="Add another clip"
                whileTap={{ scale: 0.88 }}
                transition={TAP}
                onClick={() => picker.current?.click()}
                className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-full bg-black/[0.06] text-xl leading-none text-[#868593] hover:text-black dark:bg-white/[0.08] dark:hover:text-white"
              >
                +
              </motion.button>
              <AnimatePresence>
                {mention && options.length > 0 && (
                  <motion.ul
                    id="clippity-mentions"
                    role="listbox"
                    aria-label="Mention a clip or effect"
                    initial={{ opacity: 0, y: 6, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 4, scale: 0.98 }}
                    transition={TAP}
                    className="absolute bottom-full left-2 z-30 mb-2 max-h-60 w-72 max-w-[calc(100%-1rem)] overflow-y-auto rounded-2xl border border-black/[0.08] bg-white p-1 shadow-[0_18px_50px_-12px_rgba(0,0,0,0.35)] dark:border-white/10 dark:bg-[#1c1c1c]"
                  >
                    {mentionRows}
                  </motion.ul>
                )}
              </AnimatePresence>
            </>
          }
        />

        <input
          ref={picker}
          type="file"
          accept="video/*"
          multiple
          hidden
          onChange={(e) => {
            addFiles(Array.from(e.target.files ?? []))
            e.target.value = ''
          }}
        />
      </div>
    </MotionConfig>
  )
}
