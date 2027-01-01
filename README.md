# Clippity

An agentic video editor. Paste a clip or a YouTube link, tell the agent how you
want it to feel — *"make it feel retro"*, *"something cinematic"* — and it
suggests a deck of edit styles with live canvas previews.

Built with React 19, Vite, TypeScript, and Tailwind v4. The interface is a
custom dark editor, and the style-suggestion agent is a small Node + Hono
service that runs on a Fly.io **Sprite** (`clippity-agent`).

**Live:** <https://clippity-agent-bqljk.sprites.app> — the sprite serves both
the built frontend and the API from one origin, so the browser calls
`/suggest`, `/remember`, `/health` on the same URL with no `VITE_AGENT_URL`.

## Layout

```
src/                        the Vite + React frontend (the editor UI)
agent/                      the Node + Hono agent that turns a prompt into styles
  server.ts                 routes: /health, /suggest, /remember, /render, /transfer, /cut
  agent.ts                  picks the chat connector + blends Pinecone style memory
  render.ts                 real editing: the nine looks rendered with ffmpeg, plus timestamp cuts
  cut-plan.ts               timestamp parser ("0:05-0:12", "cut out 0:02", "last 5 seconds") + LLM fallback
  source.ts                 fetches a link: direct video download, or yt-dlp for pages like YouTube
  connectors/nvidia.ts      Nemotron Lightning suggestions (key or Sprites gateway)
  connectors/pinecone.ts    style memory: embed, remember, recall
  connectors/huggingface.ts AI restyling via Hugging Face Inference Providers (fal-ai queue, Wan 2.2 I2V)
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

The Vite dev server proxies `/suggest`, `/remember`, `/render`, `/transfer`,
`/cut` and `/health` to the agent on `:8787`, so no `VITE_AGENT_URL` is needed for local
development. With no model credentials the agent uses the deterministic keyword
matcher, so it works offline. Rendering (`/render`) needs `ffmpeg` and `ffprobe`
on `PATH` (already installed on the sprite); restyling (`/transfer`) works once
Hugging Face is connected (or `HF_TOKEN` is set).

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
- **`POST /transfer`** — AI restyling with **Hugging Face Inference Providers**
  (paid from the account's Hugging Face credits; no Replicate involved).
  Hugging Face hosts no video-in/video-out model, so restyling works from one
  representative frame: ffmpeg grabs a frame from the clip (0.5 s in, capped
  at `TRANSFER_FRAME_SIDE`, default 768 px, written as JPEG), and the
  image-to-video model animates it under the instruction. The default model is
  `Wan-AI/Wan2.2-I2V-A14B` through the fal-ai queue route
  (`fal-ai/wan/v2.2-a14b/image-to-video`, resolution `480p`). JSON body
  `{ video, style?, prompt? }` where `video` is a base64 data URI or public
  URL; `style` names a catalogued look and/or `prompt` describes the change.
  The job is submitted to `POST {base}/fal-ai/{providerId}?_subdomain=queue`,
  polled at `…/status` until `COMPLETED`, then the result MP4 is downloaded and
  returned as a data URI: `{ video, model }`. Returns `501 { error, setupUrl }`
  until Hugging Face is connected (or `HF_TOKEN` is set); `422` for unreadable
  clips, `502`/`504` on provider failure or timeout.
- **`POST /cut`** — timestamp cutting. Multipart (`file` upload + `instruction`)
  or JSON `{ url | video (data URI), instruction }`. Direct `.mp4/.webm/.mov/...`
  links are downloaded straight; YouTube and other pages go through `yt-dlp`.
  The instruction is parsed deterministically first — ranges (`0:02-0:05`,
  `0:07 to 0:09`, `1:20–1:30`, `90s`), drops ("cut out 0:02 to 0:04" keeps the
  gaps), `first N seconds`, `last N minutes`, `from 0:10` — and only
  instructions the parser cannot resolve fall back to the NVIDIA chat model
  (JSON `{ segments: [{ start, end }] }`). ffmpeg trims the kept ranges, keeps
  audio, concatenates them, and returns an H.264 MP4 with headers
  `x-cut-segments` (`[{"start":2,"end":5}]`, in the output's playing order),
  `x-cut-source` (`parser` | `model`), `x-cut-duration` and `x-cut-output`.
  Limits: `CUT_MAX_SECONDS` (90), `CUT_DOWNLOAD_MB` (150), one side capped at
  `RENDER_MAX_SIDE` (1280). Errors are JSON `{ error }`: `422` when no range can
  be found or the site refuses server downloads, `413`/`504` for size/timeout.
  **YouTube note:** YouTube blocks datacenter IPs ("Sign in to confirm you're
  not a bot"), so on the sprite YouTube links return a clear `422` — upload the
  file or use a direct video link instead.
- **`GET /health`** → `{ ok, service, chat: 'nvidia'|'openai'|'local', memory, transfer, cut, cutModel }`
  where `transfer` is true when Hugging Face is configured and `cutModel` when
  the LLM cut fallback has a model available.

In the UI, **Render this look** sends the loaded clip + selected style to
`/render` and shows the result with a Download MP4 link; **Restyle with AI**
sends the clip to `/transfer` (the selected style's instruction, or whatever you
typed in the prompt box) and plays the returned MP4 with a Download MP4 link.
**Cut by timestamps** (or typing a sentence with a time range into the prompt
box while a clip is loaded) sends the clip or its link plus the instruction to
`/cut`, then shows the resolved ranges and plays the cut MP4 with a download.
The look cards are Eyecandy-style tiles: looping muted MP4 thumbnails
transcoded from Eyecandy's public demo GIFs and vendored under `public/styles/`
(so the page does not hotlink or depend on eyecannndy.com at runtime), with a
link out to each technique on Eyecandy.
The interface is dark-only (`.dark` on `<html>`, a deep `#0a0406` background).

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
| `HF_GATEWAY_URL` | `https://api.sprites.dev/v1/gateway/huggingface/<id>` | Hugging Face via connector gateway (no auth header); only reaches chat/embedding routes, not fal-ai video |
| `HF_TOKEN` | `hf_…` | direct Hugging Face token (takes precedence); required for AI restyling on the sprite |
| `HF_ROUTER_URL` | `https://router.huggingface.co` | public Inference Providers router (used with `HF_TOKEN`) |
| `TRANSFER_MODEL` | `Wan-AI/Wan2.2-I2V-A14B` | image-to-video model on Hugging Face (shown in the UI) |
| `TRANSFER_PROVIDER_ID` | `fal-ai/wan/v2.2-a14b/image-to-video` | fal-ai provider route behind that model |
| `TRANSFER_RESOLUTION` | `480p` | generated clip resolution (`480p`, `580p` or `720p`) |
| `TRANSFER_TIMEOUT_MS` / `TRANSFER_POLL_MS` | `300000` / `1500` | generation budget and queue poll interval |
| `TRANSFER_FRAME_SIDE` / `TRANSFER_FRAME_TIMEOUT_MS` | `768` / `30000` | size cap and ffmpeg time limit for the starting frame |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | binaries used by `/render` and frame capture |
| `MAX_UPLOAD_MB` | `80` | upload cap for `/render` |
| `RENDER_MAX_SIDE` / `RENDER_MAX_SECONDS` | `1280` / `30` | render size and length caps |
| `RENDER_TIMEOUT_MS` | `120000` | ffmpeg time limit for render |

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

### Enabling AI restyling (Hugging Face)

`/render` works as soon as `ffmpeg` is on the sprite (`/usr/bin/ffmpeg`, already
installed). `/transfer` stays `501` until a Hugging Face credential is present.

The Sprites **Hugging Face connector gateway** only allows chat completions
and embeddings (`POST /v1/chat/completions`, `GET /v1/models`,
`POST /hf-inference/models/<id>` for embedding models). fal-ai queue routes and
image/video generation (`Wan-AI/Wan2.2-I2V-A14B`, `FLUX`, …) return
`403 endpoint is not supported by the Hugging Face connector`. AI restyling on
the sprite therefore needs a direct token:

1. Create a **fine-grained** token at <https://huggingface.co/settings/tokens>
   with the **Make calls to Inference Providers** permission (`hf_…`). The
   account's Hugging Face credits pay for the routed fal-ai runs.
2. Set `HF_TOKEN` in the `clippity-agent` service environment (it takes
   precedence over `HF_GATEWAY_URL`). On Sprites 1 a service's env can only be
   replaced by recreating it: write the full service JSON (name, cmd, args,
   env with every existing variable plus `HF_TOKEN`, dir, http_port) to a file,
   push it to the sprite, then run `sprite-env curl -X DELETE /v1/services/clippity-agent`
   followed by `sprite-env curl -X PUT /v1/services/clippity-agent --data-binary @<file>`.
   Delete the body file afterwards — it contains the token.
3. Check `curl https://clippity-agent-bqljk.sprites.app/health` reports
   `"transfer":true`.

`HF_TOKEN` is sent as a bearer to the public router (`HF_ROUTER_URL`, default
`https://router.huggingface.co`); the sprite does not go through the connector
gateway for restyling. Until a credential is present the UI shows the setup
link when a restyle is requested.

## Security

- Never commit an API key. Fly.io token: stored in `~/.fly` by `fly auth login`.
- NVIDIA and Pinecone credentials stay in the Fly connectors; the gateway attaches
  them, so the sprite's env only holds those connection gateway URLs. The
  Hugging Face token (`HF_TOKEN`) is stored in the sprite service env only and
  is never committed; revoke it at <https://huggingface.co/settings/tokens> if
  it is exposed.
- The browser-facing `VITE_AGENT_URL` is not a secret. Do not put provider keys
  in any `VITE_*` variable — those are bundled into the client.
