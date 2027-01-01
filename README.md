# Clippity

An agentic video editor. Paste a clip or a YouTube link, tell the agent how you
want it to feel — *"make it feel retro"*, *"something cinematic"* — and it
suggests a deck of edit styles with live canvas previews.

Built with React 19, Vite, TypeScript, and Tailwind v4. The UI (components) is
ported from a Rare UI–inspired design, and the style-suggestion agent is a small
Node + Hono service that runs on a Fly.io **Sprite** (`clippity-agent`).

**Live:** <https://clippity-agent-bqljk.sprites.app> — the sprite serves both
the built frontend and the API from one origin, so the browser calls
`/suggest`, `/remember`, `/health` on the same URL with no `VITE_AGENT_URL`.

## Layout

```
src/                        the Vite + React frontend (the editor UI)
agent/                      the Node + Hono agent that turns a prompt into styles
  server.ts                 routes: /health, /suggest, /remember, /render, /transfer
  agent.ts                  picks the chat connector + blends Pinecone style memory
  render.ts                 real editing: the nine looks rendered with ffmpeg
  connectors/nvidia.ts      Nemotron Lightning suggestions (key or Sprites gateway)
  connectors/pinecone.ts    style memory: embed, remember, recall
  connectors/replicate.ts   video-to-video restyling (Wan 2.7 Video Edit on Replicate)
  connectors/openai.ts      OpenAI-compatible fallback adapter
  rank.ts                   deterministic keyword matcher (offline fallback)
  styles.ts                 the 9-style catalogue shared contract
  Dockerfile, fly.toml      stale Fly Machines config; the sprite is set up by hand (see below)
```

`agent/server.ts` also serves the built frontend (`dist/`, copied next to it on
the sprite) from the same Hono app: hashed `/assets/*` are cached immutably,
`index.html` is `no-cache`, unknown extension-less paths fall back to the single
page, and missing assets or unknown API routes stay `404`.

## Run it locally

The frontend and the agent are two processes.

```powershell
# 1. Install frontend deps and start Vite
npm install
npm run dev

# 2. In another terminal, install + run the agent
cd agent
npm install
npm run dev        # listens on http://localhost:8787
```

The Vite dev server proxies `/suggest`, `/remember`, `/render`, `/transfer` and
`/health` to the agent on `:8787`, so no `VITE_AGENT_URL` is needed for local
development. With no model credentials the agent uses the deterministic keyword
matcher, so it works offline. Rendering (`/render`) needs `ffmpeg` and `ffprobe`
on `PATH` (already installed on the sprite); restyling (`/transfer`) works once
Replicate is connected.

To run the whole thing as one server locally (what the sprite runs):

```powershell
npm run build                                   # writes dist/
$env:STATIC_DIR = "$PWD\dist"                   # optional: agent/dist is the default
cd agent; npm run dev                           # http://localhost:8787 serves UI + API
```

`VITE_AGENT_URL` is only for pointing a *separately hosted* frontend at a
remote agent. Leave it unset for builds you push to the sprite: the bundle then
calls its own origin, which is the same sprite URL.

## What the agent does

- **`POST /suggest`** `{ prompt }` → `{ styles: Style[] }` (1–3 of the 9 catalogued styles).
  - Chat model: `nvidia/nemotron-3.5-lightning-30b-a3b` via NVIDIA NIM, sent with
    `chat_template_kwargs.enable_thinking = false` (the model is a reasoner and
    returns `content: null` without it). Falls back to the local matcher on error.
  - If Pinecone memory is configured, the prompt is embedded and styles the
    visitor previously picked for similar prompts are boosted to the front; the
    model fills the remaining slots. Recall failures never break a suggestion.
- **`POST /remember`** `{ prompt, slug }` (or `slugs: string[]`) → stores the pick in
  Pinecone namespace `clippity-memory` (index `chit`, dense/cosine/1024). The UI
  calls this when a visitor picks a card. No-op (`remembered: false`) when memory
  is not configured.
- **`POST /render`** — *real* rendering. Multipart form with a video `file` and a
  `slug` from the catalogue; returns an H.264/AAC MP4 (`video/mp4`) rendered by
  ffmpeg on the agent. Every one of the nine looks has an ffmpeg filter graph
  (VHS scanlines, fisheye lens, kaleidoscope tile, slit-scan smear, wigglegram
  wobble, morphing glow, trip zoom/colour drift, void vignette, cinema bars).
  The clip is probed first: longest side capped at `RENDER_MAX_SIDE` (default
  1280), up to `RENDER_MAX_SECONDS` (default 30) kept, audio preserved. Errors
  are JSON `{ error }`: `422` for non-video/unknown slug, `413` over
  `MAX_UPLOAD_MB` (default 80), `504` on timeout.
- **`POST /transfer`** — video-to-video restyling with
  `wan-video/wan-2.7-videoedit` on Replicate. JSON body
  `{ video, style?, prompt? }` where `video` is a base64 data URI or public
  URL; `style` names a catalogued look and/or `prompt` describes the change.
  Data URIs are normalised first (720p H.264 MP4, 2–10 s, shorter clips looped),
  then the prediction is created and polled until it returns the edited MP4
  URL: `{ video, model }`. Returns `501 { error, setupUrl }` until Replicate is
  connected (or a token is set); `502`/`504` on provider failure.
- **`GET /health`** → `{ ok, service, chat: 'nvidia'|'openai'|'local', memory, transfer }`
  where `transfer` is true when Replicate is configured.

In the UI, **Render this look** sends the loaded clip + selected style to
`/render` and shows the result with a Download MP4 link; **Restyle with AI**
sends the clip to `/transfer` (the selected style's instruction, or whatever you
typed in the prompt box) and plays the returned MP4.

### Configuration (env)

Credentials are never committed or stored in the sprite's files. On the sprite,
the Fly **connectors** hold the NVIDIA and Pinecone credentials and expose them
through the Sprites connector gateway. The service only needs the gateway bases:

| Variable | Example / default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `STATIC_DIR` | `./dist` next to `server.ts` | built frontend served from the same origin; static serving is off if it has no `index.html` |
| `NVIDIA_GATEWAY_URL` | `https://api.sprites.dev/v1/gateway/custom_api/<id>` | NVIDIA via connector gateway (no auth header) |
| `PINECONE_BASE_URL` | `https://api.sprites.dev/v1/gateway/pinecone/<id>` | Pinecone via connector gateway |
| `PINECONE_INDEX` | `chit` | existing dense cosine index (1024) |
| `PINECONE_NAMESPACE` | `clippity-memory` | memory namespace, leaves other data alone |
| `PINECONE_EMBED_MODEL` | `llama-text-embed-v2` | Pinecone-hosted embeddings (1024) |
| `NVIDIA_API_KEY` | — | optional direct key for `/suggest` |
| `NVIDIA_BASE_URL` | `https://integrate.api.nvidia.com/v1` | direct NVIDIA base (with `NVIDIA_API_KEY`) |
| `NVIDIA_VLM_MODEL` | `nvidia/nemotron-3.5-lightning-30b-a3b` | chat model |
| `OPENAI_API_KEY` | — | optional fallback chat provider |
| `REPLICATE_GATEWAY_URL` | `https://api.sprites.dev/v1/gateway/replicate/<id>` | Replicate via connector gateway (no auth header); enables `/transfer` |
| `REPLICATE_API_TOKEN` | `r8_…` | direct Replicate token for local dev (takes precedence) |
| `TRANSFER_MODEL` | `wan-video/wan-2.7-videoedit` | video-to-video model on Replicate |
| `TRANSFER_RESOLUTION` | `720p` | output resolution (`720p` or `1080p`) |
| `TRANSFER_TIMEOUT_MS` | `240000` | how long to wait for a prediction |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | binaries used by `/render` and clip prep |
| `MAX_UPLOAD_MB` | `80` | upload cap for `/render` |
| `RENDER_MAX_SIDE` / `RENDER_MAX_SECONDS` | `1280` / `30` | render size and length caps |
| `RENDER_TIMEOUT_MS` / `TRANSFER_PREP_TIMEOUT_MS` | `120000` / `60000` | ffmpeg time limits for render / pre-upload transcode |

NVIDIA's hosted embedding models (`nemotron-3.5-embed-*`) are currently
`DEGRADED`/404, so style memory uses Pinecone's `llama-text-embed-v2` instead.

## Tests / checks

```powershell
npm run build               # tsc + vite build (frontend)
npm run lint                # oxlint
cd agent; npm run build     # type-check the agent
```

## Deploying to the Sprite (Sprites 1)

The existing sprite `clippity-agent` runs on **Sprites 1**, where services are
managed inside the sprite with `sprite-env services`, not `fly deploy`.

```powershell
$fly = "$env:USERPROFILE\.fly\bin\fly.exe"

# 0. Build the frontend same-origin (no VITE_AGENT_URL in the shell or .env.local)
npm run build

# 1. Push the agent source (no node_modules)
foreach ($f in 'package.json','package-lock.json','tsconfig.agent.json','server.ts','agent.ts','rank.ts','render.ts','styles.ts') {
  & $fly sprites file push -s clippity-agent "agent\$f" "/home/sprite/clippity-agent/$f"
}
& $fly sprites file push -s clippity-agent -r agent\connectors /home/sprite/clippity-agent/connectors
# The built UI goes next to server.ts as dist/
& $fly sprites file push -s clippity-agent -r dist /home/sprite/clippity-agent/dist

# 2. Install deps inside the sprite (Node 24 and npm are at /.sprite/bin)
& $fly sprites exec -s clippity-agent -- sh -c "cd /home/sprite/clippity-agent && npm ci"

# After any redeploy, restart the service so it loads the new server.ts
& $fly sprites exec -s clippity-agent -- sprite-env services restart clippity-agent --no-stream

# 3. Register the HTTP service; the sprite proxy wakes it on demand.
#    Set the two gateway bases to the URLs shown by
#    `fly sprites exec -s clippity-agent -- curl -sS https://api.sprites.dev/v1/gateway/list`.
& $fly sprites exec -s clippity-agent -- sprite-env services create clippity-agent `
  --cmd /home/sprite/clippity-agent/node_modules/.bin/tsx `
  --args server.ts --dir /home/sprite/clippity-agent --http-port 8787 `
  --env PORT=8787,NVIDIA_GATEWAY_URL=<nvidia-gateway>,PINECONE_BASE_URL=<pinecone-gateway>,PINECONE_INDEX=chit,PINECONE_NAMESPACE=clippity-memory

# 4. Make the URL reachable by the browser (currently `sprite` = private)
& $fly sprites config update clippity-agent --org olugbemi-tolulope --url-auth public
```

Service logs live at `/.sprite/logs/services/clippity-agent.log` inside the sprite.
`fly sprites exec -s clippity-agent -- curl -sS http://127.0.0.1:8787/health` checks it from inside.

### Enabling video-to-video (Replicate)

`/render` works as soon as `ffmpeg` is on the sprite (`/usr/bin/ffmpeg`, already
installed). `/transfer` stays `501` until Replicate is connected:

1. Create a token at <https://replicate.com/account/api-tokens> (`r8_…`).
2. Open <https://fly.io/dashboard/olugbemi-tolulope/sprites/connectors/new?type=replicate&sprite=clippity-agent>
   and paste the token.
3. Read the connection id from the gateway list inside the sprite:
   `fly sprites exec -s clippity-agent -- curl -sS https://api.sprites.dev/v1/gateway/list`
   and set `REPLICATE_GATEWAY_URL=https://api.sprites.dev/v1/gateway/replicate/<id>`
   in the `clippity-agent` service environment, then restart it.

Replicate bills per prediction; the sprite never sees the token once the
connector holds it. Until then the UI shows the setup link when a restyle is
requested.

## Security

- Never commit an API key. Fly.io token: stored in `~/.fly` by `fly auth login`.
- Model and Pinecone credentials stay in the Fly connectors; the gateway attaches
  them, so the sprite's env and filesystem only hold connection gateway URLs.
- The browser-facing `VITE_AGENT_URL` is not a secret. Do not put provider keys
  in any `VITE_*` variable — those are bundled into the client.
