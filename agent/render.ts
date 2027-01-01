import { spawn } from 'node:child_process'
import { STYLES } from './styles.js'

/**
 * Real video editing: the nine catalogue looks, rendered with ffmpeg.
 *
 * Each style is a filter graph validated against ffmpeg (local 7.x and the
 * sprite's 8.x). One request = one clip + one slug; the clip is probed first so
 * the graph can be sized to the source (longest side capped, dimensions snapped
 * to multiples of 8 so every crop/tile stays exact).
 *
 * Env:
 *   FFMPEG_PATH            default `ffmpeg` (the sprite has /usr/bin/ffmpeg)
 *   FFPROBE_PATH           default `ffprobe`
 *   MAX_UPLOAD_MB          default `80`
 *   RENDER_MAX_SIDE        default `1280` (longest side of the rendered MP4)
 *   RENDER_MAX_SECONDS     default `30`   (longer clips are trimmed)
 *   RENDER_TIMEOUT_MS      default `120000`
 *   TRANSFER_MAX_SIDE      default `720`  (input to the AI video editor)
 *   TRANSFER_PREP_TIMEOUT_MS default `60000` (transcode before upload)
 */

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg'
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe'

export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 80) * 1024 * 1024
export const RENDER_MAX_SECONDS = Number(process.env.RENDER_MAX_SECONDS || 30)
const RENDER_MAX_SIDE = Number(process.env.RENDER_MAX_SIDE || 1280)
const RENDER_TIMEOUT_MS = Number(process.env.RENDER_TIMEOUT_MS || 120000)
const TRANSFER_MAX_SIDE = Number(process.env.TRANSFER_MAX_SIDE || 720)
const TRANSFER_TIMEOUT_MS = Number(process.env.TRANSFER_PREP_TIMEOUT_MS || 60000)

// AI video edit models take 2-10 s clips; shorter inputs are looped, longer trimmed.
const TRANSFER_MIN_SECONDS = 2
const TRANSFER_MAX_SECONDS = 10

export type ErrorStatus = 400 | 413 | 422 | 500 | 504

export class VideoError extends Error {
  status: ErrorStatus

  constructor(status: ErrorStatus, message: string) {
    super(message)
    this.name = 'VideoError'
    this.status = status
  }
}

export type VideoInfo = { width: number; height: number; duration: number }

function capture(bin: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString()
    })
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString()
      if (stderr.length > 8000) stderr = stderr.slice(-8000)
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) return reject(new VideoError(504, 'The video service timed out.'))
      if (code !== 0) return reject(new VideoError(500, `${bin} exited with code ${code}: ${stderr.trim().slice(-600)}`))
      resolve({ stdout, stderr })
    })
  })
}

export async function probeVideo(path: string): Promise<VideoInfo> {
  let stdout: string
  try {
    const result = await capture(
      FFPROBE,
      [
        '-v',
        'error',
        '-select_streams',
        'v:0',
        '-show_entries',
        'stream=width,height:stream_tags=rotate:stream_side_data=rotation',
        '-show_entries',
        'format=duration',
        '-of',
        'json',
        path,
      ],
      15000,
    )
    stdout = result.stdout
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) throw err
    throw new VideoError(422, "Couldn't read that video. Try an MP4, MOV or WebM clip.")
  }

  let raw: {
    streams?: { width?: number; height?: number; tags?: { rotate?: string }; side_data_list?: { rotation?: number }[] }[]
    format?: { duration?: string }
  }
  try {
    raw = JSON.parse(stdout) as typeof raw
  } catch {
    throw new VideoError(422, "Couldn't read that video. Try an MP4, MOV or WebM clip.")
  }

  const stream = raw.streams?.[0]
  if (!stream?.width || !stream?.height) {
    throw new VideoError(422, "That file doesn't contain a video track.")
  }

  let width = stream.width
  let height = stream.height
  // Phones record portrait video as landscape pixels plus a rotation flag;
  // ffmpeg auto-rotates on decode, so size the graph from the displayed frame.
  const rotation = Math.abs(
    Number(stream.side_data_list?.find((d) => typeof d.rotation === 'number')?.rotation ?? stream.tags?.rotate ?? 0),
  )
  if (rotation % 180 === 90) [width, height] = [height, width]

  const duration = Number(raw.format?.duration)
  return { width, height, duration: Number.isFinite(duration) && duration > 0 ? duration : 0 }
}

// Snap output dimensions to multiples of 8 (libx264 wants even; the
// kaleidoscope graph divides by 8 for its mirrored quarter).
function fit(width: number, height: number, maxSide: number): { w: number; h: number } {
  const scale = Math.min(1, maxSide / Math.max(width, height))
  const snap = (v: number) => Math.max(8, Math.round((v * scale) / 8) * 8)
  return { w: snap(width), h: snap(height) }
}

const BASE = (w: number, h: number) => `scale=${w}:${h}:flags=lanczos,setsar=1`

function styleGraph(slug: string, w: number, h: number): string {
  const base = BASE(w, h)
  switch (slug) {
    case 'vhs':
      return `${base},eq=saturation=1.5:contrast=1.08:gamma=0.96,rgbashift=rh=4:gh=0:bh=-5:edge=wrap,drawgrid=w=iw:h=4:t=1:c=black@0.22,vignette=PI/5,noise=alls=8:allf=t+u`
    case 'aspect-ratio-switch':
      return `${base},drawbox=x=0:y=0:w=iw:h=48:color=black:t=fill,drawbox=x=0:y=ih-48:w=iw:h=48:color=black:t=fill`
    case 'fisheye':
      return `${base},lenscorrection=cx=0.5:cy=0.5:k1=-0.22:k2=-0.05:i=bilinear:fc=black`
    case 'kaleidoscope':
      // quarter strip -> mirrored -> tiled 2x2 -> slow spin
      return `${base},scale=${w / 2}:${h / 2},crop=${w / 4}:${h / 2}:${w / 8}:0,hflip,scale=${w}:${h}:flags=bilinear,crop=${w / 2}:${h}:${w / 4}:0,hflip,tile=2x2,rotate=a='0.5*sin(2*PI*t/6)':c=black:ow=${w}:oh=${h}`
    case 'slit-scan':
      return `${base},rgbashift=rh=8:gh=4:bh=-8:edge=wrap,tmix=frames=6:weights='1 2 3 4 5 6',hue=h='40*sin(2*PI*t/3)':s=1.3`
    case 'wigglegram':
      return `${base},rotate=a='0.022*sin(2*PI*t*1.5)':c=black:ow=${w}:oh=${h},scale=w='trunc(iw*1.08/2)*2':h='trunc(ih*1.08/2)*2':eval=frame,crop=${w}:${h}`
    case 'morphing':
      return `${base},gblur=sigma=2,colorbalance=rs=0.15:bs=-0.1,eq=saturation=1.35:contrast=1.05`
    case 'trip':
      return `${base},fps=24,zoompan=z='min(zoom+0.0015,1.25)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${w}x${h}:fps=24,hue=h='t*20':s=1.5`
    case 'void':
      return `${base},eq=saturation=0:contrast=1.25,pad=iw+40:ih+40:20:20:color=white,noise=alls=6:allf=t+u,vignette=PI/6`
    default:
      throw new VideoError(422, `Unknown style "${slug}".`)
  }
}

/** True when a slug has a real ffmpeg recipe (every catalogued style does). */
export function canRender(slug: string): boolean {
  return STYLES.some((s) => s.slug === slug)
}

/** Render one style over the clip at `inputPath`, writing an H.264/AAC MP4. */
export async function renderStyle(inputPath: string, outputPath: string, slug: string): Promise<void> {
  if (!canRender(slug)) throw new VideoError(422, `Unknown style "${slug}".`)
  const info = await probeVideo(inputPath)
  const { w, h } = fit(info.width, info.height, RENDER_MAX_SIDE)

  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    '-y',
    '-i',
    inputPath,
    '-t',
    String(RENDER_MAX_SECONDS),
    '-vf',
    styleGraph(slug, w, h),
    '-r',
    '30',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    outputPath,
  ]

  try {
    await capture(FFMPEG, args, RENDER_TIMEOUT_MS)
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) {
      throw new VideoError(504, 'Rendering took too long. Try a shorter clip.')
    }
    if (err instanceof VideoError) throw new VideoError(500, 'The render failed on the video service.')
    throw err
  }
}

/**
 * Normalise a clip for an AI video-to-video model: MP4 (H.264/AAC), 30 fps,
 * longest side capped, trimmed to 10 s (looped up to 2 s if shorter).
 */
export async function prepareTransfer(inputPath: string, outputPath: string): Promise<{ duration: number }> {
  const info = await probeVideo(inputPath)
  const { w, h } = fit(info.width, info.height, TRANSFER_MAX_SIDE)

  const seconds =
    info.duration > 0
      ? info.duration < TRANSFER_MIN_SECONDS
        ? TRANSFER_MIN_SECONDS
        : Math.min(info.duration, TRANSFER_MAX_SECONDS)
      : TRANSFER_MAX_SECONDS

  const args = ['-hide_banner', '-loglevel', 'error', '-y']
  if (info.duration > 0 && info.duration < TRANSFER_MIN_SECONDS) args.push('-stream_loop', '-1')
  args.push(
    '-i',
    inputPath,
    '-t',
    String(seconds),
    '-vf',
    `${BASE(w, h)}`,
    '-r',
    '30',
    '-c:v',
    'libx264',
    '-preset',
    'veryfast',
    '-crf',
    '27',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-map',
    '0:v:0',
    '-map',
    '0:a?',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    outputPath,
  )

  try {
    await capture(FFMPEG, args, TRANSFER_TIMEOUT_MS)
  } catch (err) {
    if (err instanceof VideoError && err.status === 504) {
      throw new VideoError(504, 'Preparing the clip took too long. Try a shorter clip.')
    }
    if (err instanceof VideoError) throw new VideoError(422, "Couldn't prepare that clip for restyling.")
    throw err
  }

  return { duration: Math.min(info.duration || seconds, seconds) }
}
