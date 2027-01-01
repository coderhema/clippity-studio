import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveSuggest } from './agent.js'
import { nvidiaEnabled } from './connectors/nvidia.js'
import { memoryEnabled, remember } from './connectors/pinecone.js'
import { transferVideo, type TransferControl } from './connectors/cosmos.js'
import { STYLES } from './styles.js'

const app = new Hono()

app.use('*', cors())

function chatMode(): 'nvidia' | 'openai' | 'local' {
  if (nvidiaEnabled()) return 'nvidia'
  if (process.env.OPENAI_API_KEY) return 'openai'
  return 'local'
}

app.get('/health', (c) =>
  c.json({
    ok: true,
    service: 'clippity-agent',
    chat: chatMode(),
    memory: memoryEnabled(),
    transfer: Boolean(process.env.NVIDIA_API_KEY),
  }),
)

const VALID_SLUGS = new Set(STYLES.map((s) => s.slug))

// Record a style the visitor picked for a prompt, so later similar prompts
// surface it first. Accepted from the UI on card pick; never blocks the deck.
app.post('/remember', async (c) => {
  let body: { prompt?: unknown; slug?: unknown; slugs?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Expected JSON body with "prompt" and "slug".' }, 400)
  }

  const prompt = typeof body?.prompt === 'string' ? body.prompt.trim() : ''
  const raw = Array.isArray(body?.slugs) ? body.slugs : body?.slug !== undefined ? [body.slug] : []
  const slugs = raw.filter((s): s is string => typeof s === 'string' && VALID_SLUGS.has(s))
  if (!prompt) return c.json({ error: 'Prompt is required.' }, 422)
  if (slugs.length === 0) return c.json({ error: 'A valid style slug is required.' }, 422)

  if (!memoryEnabled()) return c.json({ remembered: false, reason: 'memory not configured' }, 200)

  try {
    const remembered = await remember({ prompt, slugs })
    return c.json({ remembered }, 200)
  } catch (err) {
    console.error('remember failed:', err instanceof Error ? err.message : err)
    return c.json({ error: 'Failed to remember pick.' }, 502)
  }
})

app.post('/transfer', async (c) => {
  const key = process.env.NVIDIA_API_KEY
  if (!key) {
    return c.json(
      { error: 'Video transfer requires NVIDIA_API_KEY (Cosmos3 is not reachable through the current connector gateway).' },
      501,
    )
  }

  let body: {
    reference?: unknown
    style?: unknown
    prompt?: unknown
    control?: unknown
  }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Expected JSON body.' }, 400)
  }

  const reference = typeof body.reference === 'string' ? body.reference : ''
  if (!reference.trim()) return c.json({ error: "A 'reference' video (URL or data URI) is required." }, 422)

  const style = typeof body.style === 'string' && body.style ? body.style : undefined
  const prompt = typeof body.prompt === 'string' ? body.prompt : undefined
  const control = (['edge', 'blur', 'seg', 'wsm'] as const).includes(body.control as TransferControl)
    ? (body.control as TransferControl)
    : 'seg'

  try {
    const result = await transferVideo({ reference, style, prompt, control })
    return c.json(result)
  } catch (err) {
    console.error('transfer failed', err)
    return c.json({ error: 'Failed to transfer video.' }, 502)
  }
})

app.post('/suggest', async (c) => {
  let prompt: string
  try {
    const body = await c.req.json<{ prompt?: unknown }>()
    prompt = typeof body?.prompt === 'string' ? body.prompt : ''
  } catch {
    return c.json({ error: 'Expected JSON body with a string "prompt".' }, 400)
  }

  if (!prompt.trim()) return c.json({ error: 'Prompt is required.' }, 422)

  const suggest = resolveSuggest()
  try {
    const styles = await suggest(prompt.trim())
    return c.json({ styles })
  } catch (err) {
    console.error('suggest failed', err)
    return c.json({ error: 'Failed to suggest styles.' }, 500)
  }
})

// Serve the built frontend from the same origin as the API. On the sprite the
// Vite build (`dist/`) is pushed next to this file; locally `agent/dist` is
// absent unless STATIC_DIR points at the repo's `dist/`.
const here = dirname(fileURLToPath(import.meta.url))
const STATIC_DIR = process.env.STATIC_DIR || join(here, 'dist')
const INDEX_HTML = join(STATIC_DIR, 'index.html')
const hasStatic = existsSync(INDEX_HTML)
const API_PATHS = ['/health', '/suggest', '/remember', '/transfer']

if (hasStatic) {
  app.use(
    '*',
    serveStatic({
      root: STATIC_DIR,
      onFound: (path, c) => {
        if (path.endsWith('index.html')) c.header('Cache-Control', 'no-cache')
        else if (/[\\/]assets[\\/]/.test(path)) c.header('Cache-Control', 'public, max-age=31536000, immutable')
      },
    }),
  )
}

app.notFound((c) => {
  const { path } = c.req
  const isApi = API_PATHS.some((p) => path === p || path.startsWith(`${p}/`))
  const isAsset = path === '/assets' || path.startsWith('/assets/')
  const isPage = c.req.method === 'GET' || c.req.method === 'HEAD'
  // Unknown extension-less paths fall back to the single page; missing assets
  // and unknown API routes stay 404s.
  if (hasStatic && !isApi && !isAsset && isPage && !/\.[a-z0-9]+$/i.test(path)) {
    c.header('Cache-Control', 'no-cache')
    return c.html(readFileSync(INDEX_HTML, 'utf8'))
  }
  return c.json({ error: 'Not found' }, 404)
})

const port = Number(process.env.PORT ?? 8787)
serve({ fetch: app.fetch, port, hostname: '0.0.0.0' }, (info) => {
  console.log(
    `clippity-agent listening on :${info.port} (chat=${chatMode()}, memory=${memoryEnabled() ? 'pinecone' : 'off'}, static=${hasStatic ? STATIC_DIR : 'off'})`,
  )
})
