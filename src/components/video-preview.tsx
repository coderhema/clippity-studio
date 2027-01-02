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
import { ACCENTS, MOTION_EFFECTS, STYLES, type Style } from '@/lib/styles'
import { AgentError, boxPlayUrl, cutVideo, rememberPick, renderVideo, suggestAgent, transferVideo, type CutClip, type CutSegment, type CutStep } from '@/lib/agent'
import { loadRoom, markSynced, requestDurableStorage, saveClips, saveResultBlob, saveRoom, type StoredClip, type StoredRoom } from '@/lib/persist'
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
  /** Remote result URL (AI restyle) — replayed directly after a reload. */
  remoteUrl?: string
  download?: string
  /** One line per rendered scene, e.g. "Clip 2 · 0:02–0:05 · VHS · 0.5× speed". */
  segments?: string[]
  recipes?: string[]
  /** Giphy GIFs / stickers the agent placed on the edit. */
  picks?: { term: string; id: string; title: string; kind: 'gif' | 'sticker' }[]
  /** Overlay phrases the agent asked for but could not find. */
  missingGifs?: string[]
  shareUrl?: string
  /** The clips changed after this edit was made, so it no longer reflects the room. */
  stale?: boolean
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
type Clip = { id: number; kind: 'file' | 'youtube' | 'link'; value: string; name: string; file?: File; duration?: number }

const clipSignature = (clip: Clip): string =>
  clip.kind === 'file' && clip.file ? `file:${clip.name}:${clip.file.size}:${clip.duration ?? ''}` : `${clip.kind}:${clip.value}`

/** A timestamp suggestion shown while the caret sits on something like "0:52". */
type TimeOption = { key: string; label: string; detail: string; insert: string; from: number; to: number; tone?: 'pick' | 'muted' }

/** Where the caret is in the text box, plus which clip the preview is on. */
type Caret = { text: string; start: number; end: number; duration: number; minutes: number; hasClip: boolean }

/** The timestamp being typed right under the caret, if any. */
function detectClock(caret: Caret): { from: number; to: number; token: string } | null {
  const before = caret.text.slice(0, caret.start)
  let m = /(^|[^\w:])(\d{1,2}:\d{2}(?::\d{2})?)$/.exec(before)
  if (m) return { from: caret.start - m[2].length, to: caret.start, token: m[2] }
  // still typing the seconds: "0:", "0:5", "1:0"
  m = /(^|[^\w:])(\d{1,2}:)$/.exec(before)
  if (m) return { from: caret.start - m[2].length, to: caret.start, token: m[2] }
  m = /(^|[^\w:])(\d{1,2}:\d)$/.exec(before)
  if (m) return { from: caret.start - m[2].length, to: caret.start, token: m[2] }
  // a bare minute typed in the box, as long as the sentence already says what to do with it
  m = /(^|\s)(\d{1,2})$/.exec(before)
  if (m && /\b(from|at|to|until|through|between|cut|trim|keep|start|starts|starting|after|before|out|drop|remove)\b/i.test(before)) {
    return { from: caret.start - m[2].length, to: caret.start, token: m[2] }
  }
  return null
}

function clockSeconds(token: string): number | null {
  const parts = token.split(':')
  if (parts.some((p) => p === '')) return null
  let total = 0
  for (const part of parts) total = total * 60 + Number(part)
  return Number.isFinite(total) ? total : null
}

function clockLabel(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const m = Math.floor(s / 60)
  return `${m}:${String(s % 60).padStart(2, '0')}`
}

/** Sensible cuts around what was typed, from the length of the clip being previewed. */
function buildTimeOptions(caret: Caret, token: string): TimeOption[] {
  const from = caret.start - token.length
  const to = caret.start
  const typed = clockSeconds(token)
  const complete = token.split(':').length === 2 && token.split(':')[1].length === 2
  if (typed === null) {
    // "0:" or "0:5" — offer to finish the stamp
    const list: TimeOption[] = []
    const minute = Number(token.split(':')[0]) || 0
    for (const sec of [0, 5, 10, 12, 15, 20, 30, 40, 45, 50, 52]) {
      if (token.endsWith(':') ? sec > 0 : true) {
        const t = minute * 60 + sec
        list.push({ key: `fill-${t}`, label: `${minute}:${String(sec).padStart(2, '0')}`, detail: sec === 0 ? 'start of the minute' : 'complete the stamp', insert: `${minute}:${String(sec).padStart(2, '0')}`, from, to })
      }
    }
    if (token.endsWith(':') && caret.duration > 0) {
      const t = minute * 60
      list.unshift({ key: 'span', label: `${minute}:00 → ${clockLabel(Math.min(t + 5, caret.duration))}`, detail: '5s from here', insert: `${minute}:00 to ${clockLabel(Math.min(t + 5, caret.duration))}`, from, to })
    }
    return list.slice(0, 7)
  }
  const t = typed
  const out: TimeOption[] = []
  const at = (ins: string, label: string, detail: string) => out.push({ key: `ins-${out.length}`, label, detail, insert: ins, from, to })
  if (complete) {
    at(token, token, 'use this time', )
  } else {
    at(clockLabel(t), clockLabel(t), 'use this time')
  }
  const dur = caret.duration
  if (dur > 0) {
    const clamped = Math.max(0, Math.min(t, dur - 1))
    at(`${clockLabel(clamped)} to ${clockLabel(Math.min(clamped + 5, dur))}`, `${clockLabel(clamped)} → ${clockLabel(Math.min(clamped + 5, dur))}`, 'cut 5s')
    at(`${clockLabel(clamped)} to ${clockLabel(Math.min(clamped + 10, dur))}`, `${clockLabel(clamped)} → ${clockLabel(Math.min(clamped + 10, dur))}`, 'cut 10s')
    at(`${clockLabel(clamped)} to ${clockLabel(Math.min(clamped + 3, dur))}`, `${clockLabel(clamped)} → ${clockLabel(Math.min(clamped + 3, dur))}`, 'quick 3s cut')
    const end = Math.min(Math.max(10, clamped + 8), Math.max(dur, clamped + 8))
    at(`${clockLabel(clamped)} to ${clockLabel(end)}`, `${clockLabel(clamped)} → ${clockLabel(end)}`, 'cut 8s')
  }
  if (t > 4) {
    if (dur > 0 && t >= dur) {
      // beyond the clip: be honest rather than clip to nothing
      out.unshift({ key: 'past', label: `${clockLabel(t)} is past the end`, detail: `clip is ${clockLabel(dur)} long`, insert: clockLabel(Math.max(0, dur - 3)), from, to, tone: 'muted' })
    } else {
      at(`${clockLabel(t)} to ${clockLabel(dur > 0 ? dur : t + 8)}`, `${clockLabel(t)} → end`, dur > 0 ? 'cut to the end' : 'cut 8s to the end')
    }
  }
  return out.slice(0, 8)
}

type MentionOption = { key: string; group: 'Clips' | 'Effects'; insert: string; label: string; detail: string }

const TRANSITION_OPTIONS: [string, string][] = [
  ['dissolve', 'Dissolve'],
  ['whip', 'Whip pan'],
  ['flash', 'Flash'],
  ['fade', 'Fade'],
  ['slideleft', 'Slide left'],
  ['slideright', 'Slide right'],
  ['slideup', 'Slide up'],
  ['slidedown', 'Slide down'],
  ['smoothleft', 'Glide left'],
  ['smoothright', 'Glide right'],
  ['circleopen', 'Circle open'],
  ['circleclose', 'Circle close'],
  ['radial', 'Radial'],
  ['pixelize', 'Pixelize'],
  ['zoomin', 'Zoom in'],
  ['hblur', 'Motion blur'],
  ['squeezeh', 'Squeeze horizontal'],
  ['squeezev', 'Squeeze vertical'],
  ['diagtl', 'Diagonal wipe'],
  ['hlwind', 'Window blinds'],
  ['coverleft', 'Cover left'],
  ['revealright', 'Reveal right'],
  ['wipeleft', 'Wipe left'],
  ['wiperight', 'Wipe right'],
  ['wipeup', 'Wipe up'],
  ['wipedown', 'Wipe down'],
  ['fadeblack', 'Fade to black'],
  ['fadewhite', 'Fade to white'],
  ['circlecrop', 'Circle crop'],
  ['rectcrop', 'Rectangle crop'],
  ['distance', 'Distance'],
  ['fadegrays', 'Fade to grey'],
  ['fadefast', 'Quick fade'],
  ['fadeslow', 'Slow fade'],
  ['smoothup', 'Glide up'],
  ['smoothdown', 'Glide down'],
  ['vertopen', 'Vertical open'],
  ['vertclose', 'Vertical close'],
  ['horzopen', 'Horizontal open'],
  ['horzclose', 'Horizontal close'],
  ['diagtr', 'Diagonal top right'],
  ['diagbl', 'Diagonal bottom left'],
  ['diagbr', 'Diagonal bottom right'],
  ['hlslice', 'Slice left'],
  ['hrslice', 'Slice right'],
  ['vuslice', 'Slice up'],
  ['vdslice', 'Slice down'],
  ['wipetl', 'Wipe top-left'],
  ['wipetr', 'Wipe top-right'],
  ['wipebl', 'Wipe bottom-left'],
  ['wipebr', 'Wipe bottom-right'],
  ['hrwind', 'Blinds right'],
  ['vuwind', 'Blinds up'],
  ['vdwind', 'Blinds down'],
  ['coverright', 'Cover right'],
  ['coverup', 'Cover up'],
  ['coverdown', 'Cover down'],
  ['revealleft', 'Reveal left'],
  ['revealup', 'Reveal up'],
  ['revealdown', 'Reveal down'],
]

const TRANSITION_NAMES = new Map(TRANSITION_OPTIONS)

const EFFECT_OPTIONS: { slug: string; name: string; kind: 'effect' | 'transition' }[] = [
  ...STYLES.map((s) => ({ slug: s.slug, name: s.name, kind: 'effect' as const })),
  ...MOTION_EFFECTS.map((m) => ({ slug: m.slug, name: m.name, kind: 'effect' as const })),
  ...TRANSITION_OPTIONS.map(([slug, name]) => ({ slug, name: `${name} transition`, kind: 'transition' as const })),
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
    detail: effect.kind === 'transition' ? 'transition' : 'effect',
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
  /\b(cut|cuts|cutting|trim|trims|trimming|clip|clips|clipping|keep|keeps|remove|removes|drop|skip|take|only|last|first|montage|supercut|highlight|highlights|reel|trailer|edit|edits|editing|b-?roll|b-rolls|jump[- ]?cuts?|match[- ]?cut|smash[- ]?cut|cutaway|cross[- ]?cut\w*|cut on (the )?action|speed[- ]?ramp\w*|beat[- ]?(?:sync\w*|match\w*)|slow[- ]?mo|slow[- ]?motion|speed|speeds|faster|reverse|reversed|rewind|loop|transition|transitions|dissolve|crossfade|whip|wipe|wipes|flash|fade|fades|iris|radial|circle ?open|circle ?close|circle ?crop|rect(?:angle)? ?crop|distance|slide|slides|squeeze|blinds|diagonal|cover\w*|reveal\w*|smooth ?(?:left|right|up|down)|(?:horz|vert)+(?:open|close)|slice|glide|snap fade|quick fade|slow fade|fade to gr[ae]y|freeze[- ]?frame|flicker\w*|zoom[- ]?pulse|breathing zoom|shake|shaky|jitter|handheld|punch[- ]?in|zoom|snap zoom|ken burns|slow zoom|push[- ]?in|dolly|spin|spinning|rotate|rotation|swirl|vhs|fisheye|kaleido\w*|glitch\w*|slit[- ]?scan|wiggle\w*|morph\w*|trippy|trip|void|monochrome|black and white|grayscale|grey?s?cale|noir|sepia|vintage|film grain|film look|super ?8|8 ?mm|golden hour|warm|sunset|dream\w*|glow|hazy|night[- ]?vision|thermal|infrared|heat|pixel\w*|8[- ]?bit|mosaic|sketch|pencil|comic|cartoon|line ?art|drawing|neon|cyberpunk|bloom|vivid|teal|duotone|two[- ]tone|posteriz\w*|banding|emboss\w*|relief|chroma\w*|fring\w*|arctic|icy|winter|matte|faded|pastel|negative|inverted|x-?ray|vignette|dark (?:edges|corners)|gif|gifs|giphy|sticker|stickers|meme|emoji|overlay|aspect[- ]?ratio|letterbox|combine|join|together|merge|both|all clips|use all|match the (cuts|edit|pacing|rhythm)|same (cuts|edit|pacing|rhythm)|re-?order|reorder|punched? in)\b/i

const CLOCK = /\b\d{1,2}:\d{2}\b/

function wantsCut(prompt: string): boolean {
  return CLOCK.test(prompt) || CUT_INTENT.test(prompt)
}

function effectLabel(slug?: string): string | null {
  if (!slug) return null
  const known = STYLES.find((s) => s.slug === slug)
  if (known) return known.name
  const motion = MOTION_EFFECTS.find((m) => m.slug === slug)
  if (motion) return motion.name
  return slug
}

function transitionLabel(kind?: string): string | null {
  if (!kind || kind === 'cut') return null
  return TRANSITION_NAMES.get(kind) ?? kind
}


function describeSegment(segment: CutSegment): string {
  const parts = [`Clip ${segment.source + 1}`, `${formatTime(segment.start)}–${formatTime(segment.end)}`]
  const effect = effectLabel(segment.effect)
  if (effect) parts.push(effect)
  if (segment.speed != null && segment.speed !== 1) parts.push(`${segment.speed}× speed`)
  if (segment.reverse) parts.push('reversed')
  const transition = transitionLabel(segment.transition)
  if (transition) parts.push(transition)
  if (segment.overlay) parts.push(`${segment.overlayKind === 'sticker' ? 'sticker' : 'GIF'}: ${segment.overlay}`)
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
  // whether the stage shows the finished edit instead of the live source clip
  const [showResult, setShowResult] = useState(false)
  // the room is rehydrated from IndexedDB once, then written back as it changes
  const [hydrated, setHydrated] = useState(false)
  const pendingWrite = useRef<(() => void) | null>(null)
  const quotaWarned = useRef(false)
  const durableAsked = useRef(false)
  // the "@..." the caret currently sits in, if any
  const [mention, setMention] = useState<{ start: number; query: string; index: number } | null>(null)
  // a time being typed, e.g. "0:52", and the timestamp card shown for it
  const [clock, setClock] = useState<{ from: number; to: number; token: string; duration: number; hasClip: boolean; index: number } | null>(null)
  // a file is hovering over the stage
  const [dragging, setDragging] = useState(false)
  const dragDepth = useRef(0)

  const accent = style ? ACCENTS[style.slug] : BLUE
  const active = clips.find((clip) => clip.id === activeId) ?? null
  const source: Source | null = active && active.kind !== 'link' ? { kind: active.kind, value: active.value, key: active.id } : null
  // the File behind the active preview, so it can be uploaded for rendering/restyling
  const localFile = active?.file ?? null
  // a pasted direct link that isn't uploaded and isn't YouTube
  const directUrl = active && active.kind === 'file' && !active.file && /^https?:\/\//i.test(active.value) ? active.value : ''
  const busy = job?.status === 'rendering' || job?.status === 'transferring' || cuttingNow
  const options = buildMentionOptions(clips, mention?.query ?? '')
  const timeOptions = clock ? buildTimeOptions({ text, start: clock.to, end: clock.to, duration: clock.duration, minutes: 0, hasClip: clock.hasClip }, clock.token) : []
  const suggestionCount = mention && options.length > 0 ? options.length : clock && timeOptions.length > 0 ? timeOptions.length : 0
  const suggestionIndex = mention ? Math.min(mention.index, Math.max(0, options.length - 1)) : clock ? Math.min(clock.index, Math.max(0, timeOptions.length - 1)) : 0
  const cutFailed = !cuttingNow && job?.kind === 'cut' && job.status === 'error'

  // times typed in the box (complete stamps and the one being typed) shown as pins on the track
  const markers = React.useMemo(() => {
    const list: { time: number; label: string }[] = []
    const seen = new Set<number>()
    const scan = /(?<![\w:])(\d{1,2}:\d{2}(?::\d{2})?)(?![\w:])/g
    let m: RegExpExecArray | null
    while ((m = scan.exec(text))) {
      const seconds = clockSeconds(m[1])
      if (seconds !== null && !seen.has(seconds)) {
        seen.add(seconds)
        list.push({ time: seconds, label: clockLabel(seconds) })
      }
    }
    if (clock) {
      const seconds = clockSeconds(clock.token)
      if (seconds !== null && !seen.has(seconds)) list.push({ time: seconds, label: clockLabel(seconds) })
    }
    return list
  }, [text, clock])

  // Adding, removing or reordering clips only changes which source clip the
  // stage previews; a finished edit and an in-flight cut are left untouched so
  // editing the room never throws away the result you are about to download.
  const selectClip = (id: number) => {
    if (id === activeId) return
    if (!clips.some((clip) => clip.id === id)) return
    setShowResult(false)
    setNote('')
    setState(EMPTY)
    setActiveId(id)
  }

  const addFiles = (files: File[]) => {
    const videos = files.filter(isVideoFile)
    if (videos.length === 0) {
      if (files.length) setNote(files.length > 1 ? "Those files aren't videos." : "That file isn't a video.")
      return
    }
    const current = clipsRef.current
    const seen = new Set(current.filter((clip) => clip.file).map((clip) => `${clip.file!.name}:${clip.file!.size}`))
    const fresh: File[] = []
    let dupes = 0
    for (const video of videos) {
      const key = `${video.name}:${video.size}`
      if (seen.has(key)) {
        dupes += 1
        continue
      }
      seen.add(key)
      fresh.push(video)
    }
    const room = MAX_CLIPS - current.length
    if (fresh.length === 0) return setNote(dupes === 1 ? 'That clip is already in the edit.' : `Those ${dupes} clips are already in the edit.`)
    if (room <= 0) return setNote(`Up to ${MAX_CLIPS} clips can be edited at once. Remove one to add more.`)
    const take = fresh.slice(0, room)
    const added: Clip[] = take.map((file) => ({
      id: ++clipSeq.current,
      kind: 'file',
      value: URL.createObjectURL(file),
      name: file.name,
      file,
    }))
    const notes: string[] = []
    if (added.length === 1) notes.push(`Added ${added[0].name}`)
    else notes.push(`Added ${added.length} clips`)
    if (dupes) notes.push(`${dupes} duplicate${dupes === 1 ? '' : 's'} skipped`)
    if (fresh.length > take.length) notes.push(`only ${MAX_CLIPS} fit at once`)
    if (!cuttingNow) setShowResult(false)
    setNote(notes.join(' · '))
    setState(EMPTY)
    setClips((prev) => [...prev, ...added])
    setActiveId(added[added.length - 1].id)
  }

  const moveClip = (id: number, toIndex: number) => {
    setClips((prev) => {
      const from = prev.findIndex((clip) => clip.id === id)
      if (from < 0 || toIndex < 0 || toIndex >= prev.length || from === toIndex) return prev
      const next = [...prev]
      const [moved] = next.splice(from, 1)
      next.splice(toIndex, 0, moved)
      return next
    })
    // the next cut will follow the new order; a finished edit stays available
    setJob((current) => (current?.kind === 'cut' && current.status === 'cut' ? { ...current, stale: true } : current))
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
    if (!cuttingNow) setShowResult(false)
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
      if (!cuttingNow) setShowResult(false)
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

  // --- persistence: the room survives reloads, tab crashes and phone sleeps ---

  useEffect(() => {
    let cancelled = false
    void (async () => {
      const snap = await loadRoom()
      if (cancelled) return
      const room = snap.room
      if (room) {
        const stored = new Map(snap.clips.map((clip) => [clip.id, clip]))
        const ordered: StoredClip[] = []
        for (const id of room.clipOrder) {
          const clip = stored.get(id)
          if (clip) {
            ordered.push(clip)
            stored.delete(id)
          }
        }
        // any clip written after the room record (crash mid-save) is kept at the end
        for (const clip of snap.clips) if (stored.has(clip.id)) ordered.push(clip)
        const restored: Clip[] = ordered.map((clip) => {
          if (clip.kind === 'file' && clip.blob) {
            const type = clip.blob.type || 'video/mp4'
            const file = new File([clip.blob], clip.name, { type })
            return { id: clip.id, kind: 'file', value: URL.createObjectURL(file), name: clip.name, file, duration: clip.duration }
          }
          return { id: clip.id, kind: clip.kind, value: clip.value, name: clip.name, duration: clip.duration }
        })
        clipSeq.current = restored.reduce((max, clip) => Math.max(max, clip.id), 0)
        if (restored.length > 0) {
          setClips(restored)
          const chosen = restored.find((clip) => clip.id === room.activeId) ?? restored[0]
          setActiveId(chosen.id)
        }
        if (room.text) setText(room.text)
        const savedStyle = room.styleSlug ? STYLES.find((s) => s.slug === room.styleSlug) ?? null : null
        if (savedStyle) setStyle(savedStyle)
        if (Array.isArray(room.steps) && room.steps.length > 0) setSteps(room.steps as CutStep[])
        if (room.job) {
          const saved = room.job as unknown as Job
          const settled = saved.status === 'rendered' || saved.status === 'transferred' || saved.status === 'cut'
          if (saved.kind !== 'transfer' && settled && snap.resultBlob) {
            const url = URL.createObjectURL(snap.resultBlob)
            resultUrl.current = url
            setJob({ ...saved, url })
            setShowResult(true)
          } else if (saved.kind === 'transfer' && saved.status === 'transferred' && saved.remoteUrl && /^https?:\/\//i.test(saved.remoteUrl)) {
            setJob({ ...saved, url: saved.remoteUrl, remoteUrl: saved.remoteUrl })
            setShowResult(true)
          } else if (saved.status === 'rendering' || saved.status === 'transferring' || saved.kind === 'cut') {
            // an unfinished run cannot be resumed, and a finished one lost its video
            setJob(null)
            setCuttingNow(false)
            setSteps([])
            setNote('Your last edit was interrupted when the page reloaded — your clips are still here, run it again.')
          } else {
            setJob(saved)
          }
        }
        // stored clips carry Blobs (not Files), so sync signatures from the stored copies
        markSynced(snap.clips.filter((clip) => restored.some((r) => r.id === clip.id)))
      }
      setHydrated(true)
    })()
    return () => {
      cancelled = true
    }
  }, [])

  // a signature of each clip's bytes + name + length, so editing the prompt or
  // reordering never rewrites the videos into IndexedDB
  useEffect(() => {
    if (!hydrated) return
    const write = () => {
      const list = clipsRef.current
      const signatures = new Map<number, string>()
      const stored: StoredClip[] = list.map((clip) => {
        signatures.set(clip.id, clipSignature(clip))
        if (clip.kind === 'file' && clip.file) return { id: clip.id, kind: 'file', value: '', name: clip.name, duration: clip.duration, blob: clip.file }
        return { id: clip.id, kind: clip.kind, value: clip.value, name: clip.name, duration: clip.duration }
      })
      let jobMeta: Record<string, unknown> | null = null
      if (job) {
        const copy: Record<string, unknown> = { ...job }
        delete copy.url
        // a remote restyle can be replayed after a reload; local object URLs cannot
        if (job.remoteUrl) copy.url = job.remoteUrl
        jobMeta = copy
      }
      const room: StoredRoom = {
        clipOrder: list.map((clip) => clip.id),
        activeId,
        text,
        styleSlug: style?.slug ?? null,
        job: jobMeta,
        steps: steps as unknown[],
      }
      void (async () => {
        if (!durableAsked.current && list.length > 0) {
          durableAsked.current = true
          requestDurableStorage()
        }
        const [clipsOk, roomOk] = await Promise.all([saveClips(stored, signatures), saveRoom(room)])
        if ((!clipsOk || !roomOk) && !quotaWarned.current) {
          quotaWarned.current = true
          setNote("This browser's storage is full, so this edit may not survive a reload. Remove a clip or finish it first.")
        }
      })()
    }
    const timer = window.setTimeout(() => {
      write()
      pendingWrite.current = null
    }, 350)
    pendingWrite.current = write
    return () => window.clearTimeout(timer)
  }, [hydrated, clips, activeId, text, style, job, steps])

  // flush a pending write when the tab is hidden or closed, and warn before
  // leaving mid-cut (the upload would be lost)
  useEffect(() => {
    const flush = () => {
      if (document.visibilityState === 'hidden' && pendingWrite.current) {
        pendingWrite.current()
        pendingWrite.current = null
      }
    }
    const leave = (event: BeforeUnloadEvent) => {
      if (!cuttingNow) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('pagehide', flush)
    document.addEventListener('visibilitychange', flush)
    window.addEventListener('beforeunload', leave)
    return () => {
      window.removeEventListener('pagehide', flush)
      document.removeEventListener('visibilitychange', flush)
      window.removeEventListener('beforeunload', leave)
    }
  }, [cuttingNow])

  useEffect(() => {
    const el = stepsList.current
    if (el) el.scrollTop = el.scrollHeight
  }, [steps])

  // remember each clip's length so the chips can show it
  useEffect(() => {
    if (!state.ready || !(state.duration > 0) || activeId === null) return
    const d = Math.round(state.duration * 10) / 10
    setClips((prev) => (prev.some((clip) => clip.id === activeId && clip.duration === d) ? prev : prev.map((clip) => (clip.id === activeId ? { ...clip, duration: d } : clip))))
  }, [state.ready, state.duration, activeId])

  // --- @mentions ------------------------------------------------------------

  const detectMention = (el: HTMLTextAreaElement) => {
    const caret = el.selectionStart ?? el.value.length
    const before = el.value.slice(0, caret)
    const match = /(^|\s)@([\w-]*)$/.exec(before)
    if (match) {
      const query = match[2]
      const start = caret - query.length - 1
      setClock(null)
      setMention((current) => (current && current.start === start && current.query === query ? current : { start, query, index: 0 }))
      return
    }
    setMention(null)
    if (el.selectionStart !== el.selectionEnd) {
      setClock(null)
      return
    }
    const hit = detectClock({
      text: el.value,
      start: caret,
      end: caret,
      duration: state.duration || active?.duration || 0,
      minutes: 0,
      hasClip: clips.length > 0,
    })
    if (!hit) {
      setClock(null)
      return
    }
    const duration = state.duration || active?.duration || 0
    setClock((current) =>
      current && current.from === hit.from && current.to === hit.to && current.token === hit.token && current.duration === duration
        ? current
        : { from: hit.from, to: hit.to, token: hit.token, duration, hasClip: clips.length > 0, index: 0 },
    )
  }

  const applySuggestion = (from: number, insert: string) => {
    const el = inputRef.current
    const end = el?.selectionStart ?? clock?.to ?? text.length
    const next = `${text.slice(0, from)}${insert} ${text.slice(end)}`
    const pos = from + insert.length + 1
    setText(next)
    setClock(null)
    requestAnimationFrame(() => {
      const field = inputRef.current
      if (!field) return
      field.focus()
      field.setSelectionRange(pos, pos)
    })
  }

  const pickTime = (option: TimeOption) => {
    if (!clock || option.tone === 'muted') return
    applySuggestion(clock.from, option.insert)
  }

  const pickMention = (option: MentionOption) => {
    if (!mention) return
    applySuggestion(mention.start, `@${option.insert}`)
    setMention(null)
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
    if (clock && timeOptions.length > 0) {
      const total = timeOptions.length
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const delta = event.key === 'ArrowDown' ? 1 : -1
        setClock((c) => (c ? { ...c, index: (Math.min(c.index, total - 1) + delta + total) % total } : c))
        return
      }
      if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault()
        pickTime(timeOptions[Math.min(clock.index, total - 1)])
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setClock(null)
        return
      }
    }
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

  const onInputBlur = () => {
    setMention(null)
    setClock(null)
  }

  // --- render / restyle ------------------------------------------------------

  const runRender = async () => {
    if (!localFile || !style || busy) return
    const run = ++runRef.current
    if (resultUrl.current) {
      URL.revokeObjectURL(resultUrl.current)
      resultUrl.current = ''
    }
    setSteps([])
    setShowResult(false)
    void saveResultBlob(null)
    const slug = style.slug
    const name = style.name
    setJob({ kind: 'render', status: 'rendering' })
    try {
      const blob = await renderVideo(localFile, slug)
      if (run !== runRef.current) return
      const url = URL.createObjectURL(blob)
      resultUrl.current = url
      setShowResult(true)
      setJob({ kind: 'render', status: 'rendered', detail: name, url, download: `clippity-${slug}.mp4` })
      void saveResultBlob(blob)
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
    setShowResult(false)
    void saveResultBlob(null)
    setJob({ kind: 'transfer', status: 'transferring' })
    try {
      const video = localFile ? await readAsDataUri(localFile) : directUrl
      if (run !== runRef.current) return
      const result = await transferVideo({ video, style: style?.slug, prompt: typed || undefined })
      if (run !== runRef.current) return
      const remote = /^https?:\/\//i.test(result.video) ? result.video : undefined
      void saveResultBlob(null)
      setShowResult(true)
      setJob({ kind: 'transfer', status: 'transferred', detail: result.model, url: result.video, remoteUrl: remote, download: 'clippity-ai.mp4' })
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
    setShowResult(false)
    void saveResultBlob(null)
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
      void saveResultBlob(result.blob)
      setShowResult(true)
      setJob({
        kind: 'cut',
        status: 'cut',
        detail: parts.join(' · '),
        url,
        download: 'clippity-cut.mp4',
        segments: result.segments.map(describeSegment),
        recipes: result.recipes?.slice(0, 4).map((recipe) => recipe.name),
        picks: result.picks?.map(({ term, id, title, kind }) => ({ term, id, title, kind })),
        missingGifs: Array.from(new Set(result.segments.filter((segment) => segment.overlay && !result.picks?.some((pick) => pick.term.toLowerCase() === segment.overlay!.toLowerCase())).map((segment) => segment.overlay!))),
        // only a real Box shared link; the "Open in Box" button plays via the agent's /box route
        shareUrl: result.shareUrl,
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
    setClock(null)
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
    setClock(null)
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
  const finished = Boolean(job && job.url && (job.status === 'rendered' || job.status === 'transferred' || job.status === 'cut'))
  const shown = finished && showResult && job?.url ? job.url : ''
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
    const on = i === suggestionIndex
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

  // timestamp card rows: what the typed time can become
  const timeRows: React.ReactNode[] = timeOptions.map((option, i) => {
    const on = i === suggestionIndex
    return (
      <li key={option.key} role="presentation">
        <button
          type="button"
          role="option"
          aria-selected={on}
          aria-disabled={option.tone === 'muted'}
          tabIndex={-1}
          onMouseDown={(event) => {
            event.preventDefault()
            pickTime(option)
          }}
          onMouseEnter={() => setClock((c) => (c ? { ...c, index: i } : c))}
          className={cn(
            'flex w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3 py-2 text-left text-[13px] font-semibold',
            option.tone === 'muted'
              ? 'cursor-default text-[#F2552C]'
              : on
                ? 'bg-black text-white dark:bg-white dark:text-black'
                : 'text-black dark:text-white',
          )}
        >
          <span className="flex shrink-0 items-center gap-2 tabular-nums">
            {option.label.includes('→') ? (
              <svg viewBox="0 0 24 24" className="size-3.5 shrink-0 opacity-70" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d={option.tone === 'muted' ? 'M12 8v5M12 16.5v.5' : 'M4 12h15M13 6l6 6-6 6'} />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" className="size-3.5 shrink-0 opacity-70" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="8.5" />
                <path d="M12 7.5V12l3 2" />
              </svg>
            )}
            {option.label}
          </span>
          <span className="shrink-0 text-[11px] font-medium opacity-60">{option.detail}</span>
        </button>
      </li>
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
            onDragEnter={(e) => {
              e.preventDefault()
              if (!e.dataTransfer.types.includes('Files')) return
              dragDepth.current += 1
              setDragging(true)
            }}
            onDragOver={(e) => {
              e.preventDefault()
              e.dataTransfer.dropEffect = 'copy'
            }}
            onDragLeave={(e) => {
              e.preventDefault()
              dragDepth.current = Math.max(0, dragDepth.current - 1)
              if (dragDepth.current === 0) setDragging(false)
            }}
            onDrop={(e) => {
              e.preventDefault()
              dragDepth.current = 0
              setDragging(false)
              addFiles(Array.from(e.dataTransfer.files))
            }}
            className={cn(
              'relative aspect-video overflow-hidden rounded-[32px] border bg-[#F4F4F9] transition-colors dark:bg-[#0f0f0f]',
              dragging ? 'border-[#FC087D]/60 ring-2 ring-[#FC087D]/30' : 'border-black/[0.08] dark:border-white/10',
            )}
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
            <AnimatePresence>
              {dragging && (
                <motion.div
                  key="drop"
                  initial={{ opacity: 0, backdropFilter: 'blur(0px)' }}
                  animate={{ opacity: 1, backdropFilter: 'blur(8px)' }}
                  exit={{ opacity: 0, backdropFilter: 'blur(0px)' }}
                  transition={{ duration: 0.18 }}
                  className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-white/55 dark:bg-black/55"
                >
                  <motion.div
                    animate={{ y: [0, -6, 0] }}
                    transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
                    className="grid size-16 place-items-center rounded-[22px] bg-[#FC087D] text-white shadow-[0_18px_40px_-14px_#FC087D]"
                  >
                    <svg viewBox="0 0 24 24" className="size-7" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <path d="M12 16V4M7 9l5-5 5 5M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2" />
                    </svg>
                  </motion.div>
                  <p className="text-[15px] font-semibold text-black dark:text-white">
                    {clips.length >= MAX_CLIPS ? `${MAX_CLIPS} clips is the limit` : clips.length > 0 ? 'Drop to add to the edit' : 'Drop to start an edit'}
                  </p>
                  <p className="text-[12px] font-medium text-[#868593]">
                    {clips.length > 0 ? `${clips.length} of ${MAX_CLIPS} clips in the edit · MP4, MOV, WebM` : 'MP4, MOV or WebM · several at once is fine'}
                  </p>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        </div>

        {/* the clips in this edit, in the order the agent receives them */}
        {clips.length > 0 && (
          <div className="flex flex-col items-center gap-2">
            <div className="flex flex-wrap items-center justify-center gap-1.5" role="group" aria-label="Clips in this edit">
              <AnimatePresence initial={false}>
                {clips.map((clip, i) => {
                  const on = clip.id === activeId
                  return (
                    <motion.div
                      key={clip.id}
                      layout
                      initial={{ opacity: 0, scale: 0.82, y: 8 }}
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={{ opacity: 0, scale: 0.82, transition: TAP }}
                      transition={SWAP}
                      className={cn(
                        'flex max-w-full items-center rounded-full text-xs font-semibold transition-colors',
                        on
                          ? 'bg-black text-white shadow-[0_10px_26px_-14px_rgba(0,0,0,0.6)] dark:bg-white dark:text-black dark:shadow-[0_10px_26px_-14px_rgba(255,255,255,0.45)]'
                          : 'bg-[#F4F4F9] text-black/70 hover:text-black dark:bg-[#1C1C1C] dark:text-white/70 dark:hover:text-white',
                      )}
                    >
                      {on && clips.length > 1 && (
                        <button
                          type="button"
                          disabled={i === 0}
                          onClick={() => moveClip(clip.id, i - 1)}
                          aria-label={`Move clip ${i + 1} earlier`}
                          title="Move earlier in the edit"
                          className="ml-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-full transition-colors hover:bg-black/15 disabled:cursor-default disabled:opacity-25 dark:hover:bg-white/15"
                        >
                          <svg viewBox="0 0 24 24" className="size-3" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="m14.5 6-6 6 6 6" />
                          </svg>
                        </button>
                      )}
                      <button type="button" onClick={() => selectClip(clip.id)} aria-pressed={on} title={`Preview ${clip.name}`} className={cn('flex min-w-0 cursor-pointer items-center gap-1.5 rounded-full py-1.5 pr-1', on && clips.length > 1 ? 'pl-1' : 'pl-3')}>
                        <span
                          className={cn(
                            'grid size-4 shrink-0 place-items-center rounded-full text-[10px] font-bold tabular-nums',
                            on ? 'bg-[#FC087D] text-white' : 'bg-black/[0.06] dark:bg-white/10',
                          )}
                        >
                          {i + 1}
                        </span>
                        <span className="max-w-[130px] truncate">{clip.name}</span>
                        {clip.duration && clip.duration > 0 && <span className="shrink-0 text-[10px] font-medium tabular-nums opacity-50">{formatTime(clip.duration)}</span>}
                      </button>
                      {on && clips.length > 1 && (
                        <button
                          type="button"
                          disabled={i === clips.length - 1}
                          onClick={() => moveClip(clip.id, i + 1)}
                          aria-label={`Move clip ${i + 1} later`}
                          title="Move later in the edit"
                          className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-full transition-colors hover:bg-black/15 disabled:cursor-default disabled:opacity-25 dark:hover:bg-white/15"
                        >
                          <svg viewBox="0 0 24 24" className="size-3" fill="none" stroke="currentColor" strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <path d="m9.5 6 6 6-6 6" />
                          </svg>
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => removeClip(clip.id)}
                        aria-label={`Remove clip ${i + 1}`}
                        title={`Remove clip ${i + 1}`}
                        className={cn(
                          'mr-1 grid size-5 shrink-0 cursor-pointer place-items-center rounded-full transition-colors',
                          on ? 'hover:bg-black/15 dark:hover:bg-white/15' : 'hover:bg-black/[0.08] dark:hover:bg-white/10',
                        )}
                      >
                        <svg viewBox="0 0 24 24" className="size-3" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
                          <path d="M6 6l12 12M18 6 6 18" />
                        </svg>
                      </button>
                    </motion.div>
                  )
                })}
              </AnimatePresence>
              {clips.length < MAX_CLIPS && (
                <motion.button
                  layout
                  type="button"
                  onClick={() => picker.current?.click()}
                  whileTap={{ scale: 0.9 }}
                  transition={TAP}
                  aria-label="Add another clip"
                  title="Add more clips"
                  className="grid size-7 cursor-pointer place-items-center rounded-full border border-dashed border-black/20 text-[#868593] transition-colors hover:border-[#FC087D] hover:text-[#FC087D] dark:border-white/25 dark:hover:border-[#FC087D]"
                >
                  <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
                    <path d="M12 5v14M5 12h14" />
                  </svg>
                </motion.button>
              )}
            </div>
            {clips.length > 1 && (
              <p className="text-[11px] font-medium text-[#868593]">
                {clips.length} of {MAX_CLIPS} clips · the order above is the edit order{activeId === clips[0].id ? '' : ' · tap a clip to preview it'}
              </p>
            )}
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
            markers={markers}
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
        {finished && job && (
          <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={SWAP} className="space-y-2">
            {!showResult && (
              <p className="text-center text-[11px] leading-relaxed font-medium text-[#868593]">
                {job.stale ? 'Your clips changed since this edit was made — it stays here until you run the next one.' : 'Your edit is ready.'}{' '}
                <button type="button" onClick={() => setShowResult(true)} className="font-semibold text-black underline decoration-dotted underline-offset-2 dark:text-white">
                  Show it in the stage
                </button>
              </p>
            )}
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
                {job.picks && job.picks.length > 0 && (
                  <div className="flex flex-wrap items-center justify-center gap-1.5 pt-0.5">
                    <span className="text-[11px] font-medium text-[#868593]">Giphy picked</span>
                    {job.picks.map((pick) => (
                      <a
                        key={pick.id}
                        href={`/gifs/file/${pick.id}?type=gif`}
                        target="_blank"
                        rel="noreferrer"
                        title={pick.title}
                        className="flex items-center gap-1.5 rounded-full bg-[#FC087D]/[0.08] py-0.5 pr-2.5 pl-0.5 text-[11px] font-semibold text-black/75 transition-colors hover:bg-[#FC087D]/[0.16] dark:text-white/80"
                      >
                        <img
                          src={`/gifs/file/${pick.id}?type=still`}
                          alt={pick.title}
                          loading="lazy"
                          className="size-5 rounded-full bg-black/5 object-cover"
                          onError={(e) => {
                            e.currentTarget.style.visibility = 'hidden'
                          }}
                        />
                        {pick.term}
                        <span className="font-medium text-[#868593]">{pick.kind === 'sticker' ? 'sticker' : 'GIF'}</span>
                      </a>
                    ))}
                  </div>
                )}
                {job.missingGifs && job.missingGifs.length > 0 && (
                  <p className="text-center text-[11px] leading-relaxed text-[#868593]">
                    No Giphy match for {job.missingGifs.map((term) => `"${term}"`).join(', ')} — those scenes render without it
                  </p>
                )}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-center gap-2">
              <a
                href={job.kind === 'cut' && job.boxFileId ? boxPlayUrl(job.boxFileId, true) : job.url}
                download={job.download}
                target={job.download ? undefined : '_blank'}
                rel={job.download ? undefined : 'noreferrer'}
                className="rounded-full bg-black px-4 py-1.5 text-[13px] font-semibold text-white dark:bg-white dark:text-black"
              >
                {job.download ? 'Download MP4' : 'Open MP4'}
              </a>
              {job.kind === 'cut' && job.boxFileId && (
                <a
                  href={boxPlayUrl(job.boxFileId)}
                  target="_blank"
                  rel="noreferrer"
                  title="Plays straight from Box in your browser — no Box account needed"
                  className="rounded-full bg-[#1A73F2] px-4 py-1.5 text-[13px] font-semibold text-white"
                >
                  Open in Box
                </a>
              )}
              {job.kind === 'cut' && job.shareUrl && (
                <a
                  href={job.shareUrl}
                  target="_blank"
                  rel="noreferrer"
                  title="Box shared link, for sending to someone else"
                  className="rounded-full border border-[#1A73F2]/30 px-4 py-1.5 text-[13px] font-semibold text-[#1A73F2]"
                >
                  Share link
                </a>
              )}
              {job.kind === 'cut' && job.boxFileId && (
                <span className="rounded-full bg-[#1A73F2]/10 px-3 py-1 text-[11px] font-semibold text-[#1A73F2]">Saved to Box</span>
              )}
            </div>
            {job.kind === 'cut' && job.boxFileId && (
              <p className="text-center text-[11px] leading-relaxed text-[#868593]">
                {job.shareUrl ? 'Saved to Box and stored here. ' : ''}Open in Box plays the video from Box — anyone with the link can watch, no Box account needed.
              </p>
            )}
            {job.kind === 'cut' && !job.boxFileId && (job.boxSetupUrl || job.boxError) && (
              <p className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-center text-[11px] leading-relaxed text-[#868593]">
                {job.boxSetupUrl && (
                  <a href={job.boxSetupUrl} target="_blank" rel="noreferrer" className="font-semibold underline decoration-dotted underline-offset-2 hover:text-black dark:hover:text-white">
                    Connect Box so edits are saved there too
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
        <AnimatePresence initial={false}>
          {steps.length > 0 && (() => {
            const sceneStep = [...steps].reverse().find((step) => step.scene !== undefined && step.scenes !== undefined)
            const sceneDone = sceneStep?.scene ?? 0
            const sceneTotal = sceneStep?.scenes ?? 0
            const sceneRatio = sceneTotal > 0 ? Math.min(1, sceneDone / sceneTotal) : 0
            const done = !cuttingNow && !cutFailed
            return (
              <motion.section
                key="agent-work"
                aria-label="Agent activity"
                initial={{ opacity: 0, y: 10, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.985, transition: { duration: 0.2 } }}
                transition={SWAP}
                className="overflow-hidden rounded-[24px] border border-black/[0.06] bg-white/80 shadow-[0_18px_50px_-24px_rgba(0,0,0,0.25)] backdrop-blur-xl dark:border-white/[0.08] dark:bg-[#141414]/85 dark:shadow-[0_18px_50px_-24px_rgba(0,0,0,0.8)]"
              >
                <div className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-3">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="relative grid size-9 shrink-0 place-items-center rounded-full bg-[#FC087D]/10 dark:bg-[#FC087D]/15">
                      {cuttingNow ? (
                        <motion.span
                          aria-hidden
                          className="absolute inset-0 rounded-full bg-[#FC087D]/25"
                          animate={{ scale: [0.9, 1.35, 0.9], opacity: [0.6, 0, 0.6] }}
                          transition={{ duration: 1.6, repeat: Infinity, ease: 'easeInOut' }}
                        />
                      ) : null}
                      <span className="relative grid size-5 place-items-center">
                        <FluidOrb size={20} color={cutFailed ? '#F2552C' : done ? '#10B981' : '#FC087D'} />
                      </span>
                    </span>
                    <div className="min-w-0">
                      <p className="flex items-center gap-2 text-[13px] leading-tight font-semibold text-black dark:text-white">
                        {cuttingNow ? 'Agent working' : cutFailed ? 'Agent stopped' : 'Agent finished'}
                        {sceneTotal > 0 && (
                          <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[10px] font-semibold tabular-nums text-[#868593] dark:bg-white/[0.08]">
                            scene {Math.min(sceneDone, sceneTotal)} / {sceneTotal}
                          </span>
                        )}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] font-medium text-[#868593]">
                        {cuttingNow
                          ? steps[steps.length - 1]?.label ?? 'Thinking'
                          : cutFailed
                            ? 'Something went wrong along the way'
                            : `${steps.length} step${steps.length === 1 ? '' : 's'} done${job?.detail && job.kind === 'cut' ? ` · ${job.detail}` : ''}`}
                      </p>
                    </div>
                  </div>
                  {cuttingNow && (
                    <span className="flex shrink-0 items-center gap-1.5 rounded-full bg-black/[0.04] px-2.5 py-1 text-[11px] font-medium text-[#868593] dark:bg-white/[0.06]">
                      <motion.span
                        aria-hidden
                        className="size-1.5 rounded-full bg-[#FC087D]"
                        animate={{ opacity: [1, 0.25, 1] }}
                        transition={{ duration: 1, repeat: Infinity, ease: 'easeInOut' }}
                      />
                      Press stop to cancel
                    </span>
                  )}
                </div>
                {sceneTotal > 0 && (
                  <div className="h-[3px] w-full bg-black/[0.05] dark:bg-white/[0.06]" role="progressbar" aria-label="Scenes rendered" aria-valuemin={0} aria-valuemax={sceneTotal} aria-valuenow={Math.min(sceneDone, sceneTotal)}>
                    <motion.div
                      className={cn('h-full rounded-full', cutFailed ? 'bg-[#F2552C]' : 'bg-[#FC087D]')}
                      initial={false}
                      animate={{ width: `${Math.max(sceneRatio * 100, sceneDone > 0 ? 4 : 0)}%` }}
                      transition={{ duration: 0.4, ease: [0.32, 0.72, 0, 1] }}
                    />
                  </div>
                )}
                <ol ref={stepsList} aria-live="polite" aria-label="Agent steps" className="clippity-scroll max-h-52 space-y-0.5 overflow-y-auto px-2 pt-2 pb-2.5">
                  {steps.map((step, i) => {
                    const live = cuttingNow && i === steps.length - 1
                    const dead = cutFailed && i === steps.length - 1
                    const last = i === steps.length - 1
                    const badges: string[] = []
                    if (step.recipes) badges.push(`${step.recipes} recipe${step.recipes === 1 ? '' : 's'}`)
                    if (step.source) badges.push(step.source === 'model' ? 'editor model' : step.source === 'reference' ? 'from reference' : 'from your words')
                    if (step.gif) badges.push('Giphy')
                    if (step.overlay && !step.gif && !step.missing) badges.push('overlay')
                    if (step.missing) badges.push('missed')
                    return (
                      <motion.li
                        key={`${i}-${step.label}`}
                        initial={{ opacity: 0, y: 5 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={TAP}
                        className={cn(
                          'flex items-start gap-2.5 rounded-[14px] px-2.5 py-1.5 text-[12px] leading-snug transition-colors',
                          live
                            ? 'bg-[#FC087D]/[0.07] font-semibold text-black dark:bg-[#FC087D]/[0.12] dark:text-white'
                            : dead
                              ? 'bg-[#F2552C]/[0.08] font-medium text-[#F2552C]'
                              : last && done
                                ? 'font-medium text-black/80 dark:text-white/80'
                                : 'font-medium text-[#868593]',
                        )}
                      >
                        <span
                          className={cn(
                            'mt-[1px] grid size-4 shrink-0 place-items-center rounded-full',
                            live ? 'text-[#FC087D]' : dead ? 'text-[#F2552C]' : done ? 'text-emerald-600 dark:text-emerald-400' : 'text-[#868593]/70',
                          )}
                          aria-hidden
                        >
                          {live ? (
                            <motion.svg
                              viewBox="0 0 24 24"
                              className="size-4 drop-shadow-[0_2px_6px_rgba(252,8,125,0.45)]"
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
                            <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round">
                              <path d="m5 12.5 4.2 4.2L19 7" />
                            </svg>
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
                          {badges.length > 0 && (
                            <span className="ml-1.5 inline-flex flex-wrap gap-1 align-middle">
                              {badges.map((badge) => (
                                <span key={badge} className="rounded-full bg-black/[0.05] px-1.5 py-[1px] text-[10px] font-semibold text-[#868593] dark:bg-white/[0.08]">
                                  {badge}
                                </span>
                              ))}
                            </span>
                          )}
                        </span>
                      </motion.li>
                    )
                  })}
                </ol>
              </motion.section>
            )
          })()}
        </AnimatePresence>
        <PromptBox
          className="w-full"
          value={text}
          onValueChange={(next) => {
            setText(next)
            if (!next) {
              setMention(null)
              setClock(null)
            }
          }}
          onSubmit={send}
          status={cuttingNow ? 'streaming' : 'idle'}
          onStop={cancelCut}
          efforts={EFFORTS}
          hint="Hold for more styles"
          placeholder={['Paste a video link', 'Cut from 0:05 to 0:12', 'Type a time like 0:52 to cut from it', 'Make a montage with @clip1 and @clip2', 'Make it feel retro']}
          inputRef={inputRef}
          inputProps={{
            'aria-label': 'Link, edit or style',
            'aria-expanded': suggestionCount > 0,
            'aria-controls': suggestionCount > 0 ? 'clippity-suggestions' : undefined,
            'aria-autocomplete': 'list',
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
                aria-label="Add clips"
                title={clips.length >= MAX_CLIPS ? `${MAX_CLIPS} clips is the limit` : clips.length > 0 ? `Add more clips (${clips.length}/${MAX_CLIPS})` : 'Add one or several clips at once'}
                whileTap={{ scale: 0.88 }}
                transition={TAP}
                onClick={() => picker.current?.click()}
                disabled={clips.length >= MAX_CLIPS}
                className="flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-black/[0.06] px-2.5 text-[13px] font-semibold text-[#868593] transition-colors hover:text-black disabled:cursor-default disabled:opacity-40 dark:bg-white/[0.08] dark:hover:text-white"
              >
                <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" aria-hidden="true">
                  <path d="M12 5v14M5 12h14" />
                </svg>
                {clips.length > 0 && (
                  <span className="tabular-nums">
                    {clips.length}/{MAX_CLIPS}
                  </span>
                )}
              </motion.button>
              <AnimatePresence>
                {suggestionCount > 0 && (
                  <motion.div
                    key={clock ? `time-${clock.from}-${clock.token}` : 'mention'}
                    initial={{ opacity: 0, y: 6, scale: 0.98 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: 4, scale: 0.98 }}
                    transition={TAP}
                    className="absolute bottom-full left-2 z-30 mb-2 w-80 max-w-[calc(100%-1rem)] overflow-hidden rounded-2xl border border-black/[0.08] bg-white/95 shadow-[0_18px_50px_-12px_rgba(0,0,0,0.35)] backdrop-blur-xl dark:border-white/10 dark:bg-[#1c1c1c]/95"
                  >
                    {clock && timeRows.length > 0 ? (
                      <>
                        <div className="flex items-center justify-between gap-2 px-3 pt-2.5 pb-1">
                          <span className="flex items-center gap-1.5 text-[11px] font-semibold tracking-wide text-[#868593] uppercase">
                            <span className="size-1.5 rounded-full bg-[#FC087D]" aria-hidden />
                            Cut from {clock.token}
                          </span>
                          <span className="text-[10px] font-medium text-[#868593]">{clock.duration > 0 && clock.hasClip ? `${formatTime(clock.duration)} clip` : 'time'}</span>
                        </div>
                        <ul id="clippity-suggestions" role="listbox" aria-label="Timestamp suggestions" className="clippity-scroll max-h-64 overflow-y-auto p-1 pt-0.5">
                          {timeRows}
                        </ul>
                        <div className="flex items-center justify-between gap-2 border-t border-black/[0.05] px-3 py-1.5 text-[10px] font-medium text-[#868593] dark:border-white/[0.06]">
                          <span>↑↓ choose · ⏎ or Tab to insert · Esc to close</span>
                        </div>
                      </>
                    ) : (
                      <ul id="clippity-suggestions" role="listbox" aria-label="Mention a clip or effect" className="clippity-scroll max-h-64 overflow-y-auto p-1">
                        {mentionRows}
                      </ul>
                    )}
                  </motion.div>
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
