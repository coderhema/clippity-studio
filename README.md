# Clippity

An agentic video clipper. Drop in one or more clips (or paste links), then
tell the agent what to do: *"cut from 0:05 to 0:12 with vhs and a whip pan"*,
*"montage of @clip1 and @clip2 with white flash"*, or *"make @clip1 look like
this https://… match the cuts"*. The agent plans the edit, renders it with
ffmpeg, and shows each step with a little cursor while it works. You can also
ask for a look in words ("make it feel retro") and pick from a deck of styles
with live previews.

Built with React 19, Vite, TypeScript, and Tailwind v4. The interface is a
dark editor, and the agent is a Node + Hono service that runs on a
Fly.io **Sprite** (`clippity-agent`).

**Live:** <https://clippity-agent-bqljk.sprites.app> — the sprite serves both
the built frontend and the API from one origin, so the browser calls the API
on the same URL with no `VITE_AGENT_URL`.

## Layout

```
src/                        the Vite + React frontend (the editor UI)
agent/                      the Node + Hono agent that turns a prompt into styles
  server.ts                 routes: /health, /suggest, /remember, /render, /transfer, /cut, /library
  agent.ts                  picks the chat connector + blends Pinecone style memory
  render.ts                 real editing: 31 looks + 5 motion effects, 60 transitions, speed/reverse, GIF/sticker overlays, multi-source cuts
  cut-plan.ts               multi-clip planner: timestamps, @clip / @effect mentions, editing vocabulary, reference matching, LLM fallback
  source.ts                 fetches a link: direct video download, or yt-dlp for pages like YouTube
  connectors/nvidia.ts      Nemotron Lightning suggestions (key or Sprites gateway)
  connectors/pinecone.ts    style memory + clipping-style library (58 recipes, embed, remember, recall, seed)
  connectors/box.ts         media storage in Box (upload, folder, playback proxy)
connectors/giphy.ts       Giphy search + download for GIF and sticker overlays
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
  ffmpeg on the agent. Every one of the 31 looks has an ffmpeg filter graph
  (the original nine — VHS scanlines, fisheye lens, kaleidoscope tile, slit-scan
  smear, wigglegram wobble, morphing glow, trip zoom/colour drift, void
  vignette, cinema bars — plus dream, film, glitch, golden hour, neon, night
  vision, pixelate, sketch, spin, thermal and zoom � plus bloom, vivid, teal-orange, duotone, posterize, emboss, chroma-shift, arctic, matte, negative and vignette).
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
- **`POST /cut`** — the agentic editor. It streams **NDJSON** (`application/x-ndjson`):
  `{ type: "step", label, ... }` lines while working, then one
  `{ type: "result", mp4, mime, segments, source, duration, clips, cuts?, recipes, shareUrl?, ... }`
  (or `picks` for Giphy overlays), or `{ type: "error", error, status }` line. Validation failures (`422`: no
  instruction, no clips, more than `MAX_CUT_CLIPS` = 8; `413`: too large) are
  plain JSON.
  - **Input.** Multipart with an ordered list of `clip` fields: each is a File,
    or a string URL (the UI appends File or URL in chip order), plus
    `instruction` and an optional `reference` URL. JSON is also accepted:
    `{ clips: [string | { url?, video?, name? }], reference?, instruction }`.
    `clips` covers multiple sources; legacy single-source bodies (`file`,
    `files`, `url`, `urls`, `video`) still work. Direct `.mp4/.webm/.mov/...`
    links are downloaded straight; YouTube and other pages go through `yt-dlp`.
  - **Style library (Pinecone).** Before planning, the instruction is embedded
    and matched against the `clippity-styles` namespace (58 recipes: the 31
    looks plus techniques such as beat-synced cuts, montage, b-roll, match cut, smash cut, speed ramp, jump
    cuts, L/J-cuts, slow-mo drop, whip pan, flash cut, hook…). The top matches
    steer the plan and come back in `recipes`. When Pinecone is offline the same
    recipes are scored locally, so planning still works. `seedRecipes()` runs at
    boot when the library is enabled.
  - **Planner.** The instruction is parsed deterministically first: ranges
    (`0:02-0:05`, `0:07 to 0:09`, `1:20–1:30`, `90s`), drops ("cut out 0:02 to
    0:04" keeps the gaps), `first N seconds`, `last N minutes`, `from 0:10`;
    `@clipN` targets and `@effect` mentions; effects (the 31 looks plus `punch-in`, `shake`, `freeze-frame`, `flicker` and `zoom-pulse`), speed, reverse, transitions (60 of them: cuts like
    `dissolve`, `whip`, `flash`, `fade`, plus circle/rect crop, distance, fade to grey, quick/slow fade, slide, glide, blinds, slice, squeeze, radial, iris, corner wipes, vertical/horizontal open/close, cover, reveal, zoom and more) and
    montage/supercut/trailer keywords. GIF/sticker overlays are parsed too:
    *"add a gif of fire"*, *"giphy party parrot"*, *"sticker of a cat in the top
    right"* (positions: bottom-right default, bottom-left, top-right, top-left,
    centre), negations like *"no gifs"*, and the NVIDIA model prompt carries the
    same `overlay` / `overlayKind` / `overlayPosition` fields. Empty text with
    several clips keeps everything (a plain join). When the instruction asks to
    match a reference ("look like this https://…", "match the cuts / pacing /
    rhythm"), the reference is fetched and analysed with ffmpeg scene detection
    (`detectCuts`) and the sources are cut on its rhythm. Only unresolved
    instructions fall back to the NVIDIA chat model; anything still unplanned
    ends in `keepAll`.
  - **Overlays (Giphy).** Requested GIFs and stickers are searched on Giphy
    (stickers prefer the alpha GIF, GIFs prefer the MP4; `GIPHY_API_KEY` is
    optional because a public beta key is used when it is unset), downloaded
    and composited over the scene at 32% of the frame width with ffmpeg
    `overlay` (`-ignore_loop 0` for GIFs, `-stream_loop -1` for MP4s),
    unaffected by the look or the audio. Each search is a step line in the
    stream; a missing GIF degrades to a scene without it and is reported in
    `picks` (only successes) and the UI. Overlay failures never fail the edit.
  - **Render.** ffmpeg renders each scene (trim, look/effect, speed 0.25–4,
    reverse, transition, overlay), then joins them. The result carries `segments`
    (`[{ source, start, end, effect?, speed?, reverse?, transition?, overlay?,
    overlayKind?, overlayPosition? }]`), `picks`, `source` (`parser` | `model` |
    `reference`), `clips` metadata and `cuts`.
  - **Box storage.** When Box is connected the finished MP4 is uploaded into
    the `clippity` folder; the result carries `boxFileId` and `boxUrl`, which is
    the agent's own `GET /box/<id>` playback URL (Range-capable, CORS-open) so
    the finished edit plays in any browser without the viewer signing in to
    Box. A shared Box link (`shareUrl`) is only returned when a direct
    `BOX_TOKEN` is configured, because the Sprites Box gateway allows list,
    create folder, upload and download but refuses shared-link creation.
    Stored edits can be played or downloaded through the agent's `GET /box/:id`
    proxy. Failures are reported as `boxError` and never fail the edit. With
    Box not connected the result includes `boxSetupUrl`.
  - **Keep-alive.** While `/cut` works (planning, rendering scene by scene) the
    NDJSON stream emits `{ "type": "ping", "t": <ms> }` every `CUT_HEARTBEAT_MS`
    (default `8000`, minimum `2000`) so mobile networks and proxies do not close
    an idle connection. Clients ignore `ping` lines. If the client disconnects,
    the server logs it and still finishes the render, so a retry can reuse it.
  - **Error handling on the client.** `/cut`, `/render`, `/transfer` and the
    `/health` probe check the response content type. A gateway, wake page or
    captive portal that answers with HTML is never shown raw or fed to
    `<video>`; the editor instead says the host sent a web page instead of a
    result (with the HTTP status and a hint when it asked for a sign-in).
  - Limits: `CUT_MAX_SECONDS` (90 per source), `CUT_DOWNLOAD_MB` (150), one side
    capped at `RENDER_MAX_SIDE` (1280). **YouTube note:** YouTube blocks
    datacenter IPs ("Sign in to confirm you're not a bot"), so on the sprite
    YouTube links return a clear `422` — upload the file or use a direct video
    link instead.
- **`GET /library`** — the clipping-style library: `{ enabled, namespace, recipes }`
  with the 58 built-in recipes. **`POST /library`** (re)seeds them into the
  Pinecone `clippity-styles` namespace and returns `{ seeded }` (`seeded: 0`
  when Pinecone is not configured).
- **`GET /box/:id`** — streams a finished edit stored in Box from the
  `clippity` folder, passing `Range` through (206 for partial content) so the
  browser can seek it. `?download=1` adds a `Content-Disposition: attachment`
  header. Returns 404 when Box is not connected or the id is not valid.
- **`GET /gifs/search?q=&type=gifs|stickers&limit=`** and **`GET /gifs/trending`** —
  Giphy search/trending mapped to `{ id, title, kind, page, gif, mp4, still, width, height }`.
  **`GET /gifs/file/:id?type=gif|mp4|still`** streams a Giphy animation or still
  through the agent so the editor can preview picks without third-party scripts.
- **`GET /health`** → `{ ok, service, chat: 'nvidia'|'openai'|'local', memory, library, recipes, transfer, box, cut, cutModel, giphy }`
  where `transfer` is true when Hugging Face is configured, `box` when Box is,
  `library` when Pinecone is, `recipes` is the catalogue size and `cutModel`
  when the LLM cut fallback has a model available.

In the UI, the editor is one room: a stage, a row of clip chips (each can be
activated or removed), and one prompt box. **+** or dropping files on the stage
adds up to 8 videos (duplicates are skipped, chips animate in, can be
reordered or removed, and a drop overlay shows while dragging); pasting a lone
video link adds it as a clip. Typing a time like `0:52` opens a suggestion
popover of cut points derived from the clips' lengths (the typed time, `+5s`,
`+10s`, to the end, skipped when past the clip); arrow keys choose, Enter/Tab
inserts, and chosen cut points also appear as pink pins on the scrubber. The
pink **Clip** button (or Enter with a cutting/editing instruction) sends the
chips to `/cut`. Type `@` in the prompt to mention a clip (`@clip1`) or an
effect (`@vhs`, `@punch-in`). A link inside a sentence — *"make @clip1 look like this
https://… match the cuts"* — is sent as the `reference`; the agent then shows
each step (fetching, watching the reference for cuts, recalling the library,
planning, rendering scene by scene) in a live list with a moving cursor, and
the finished cut plays with segment chips, the recipes used, the Giphy picks
(thumbnail + term, opening the GIF), a download and, when Box is connected, a
**Saved to Box** badge; **Download MP4** then fetches
the stored copy through `/box/:id?download=1`. While you edit, the room is kept
in IndexedDB (`src/lib/persist.ts`): uploaded clips, the prompt state and the
last result survive a reload or a return to the page, and durable storage is
requested when available. If the agent cannot be reached the UI probes `/health`
and says why (agent offline on `:8787`, transient sprite wake/restart, or an
upload over the limit — 80 MB per file, 640 MB total). Sentences without a cut intent still
go to `/suggest`. **Render this look** sends the active clip + selected style
to `/render`; **Restyle with AI** sends it to `/transfer`.
The look and transition cards sit in a collapsible deck (the header toggles it,
the open/closed state is remembered in `localStorage`). Look cards are
Eyecandy-style tiles: looping muted MP4 thumbnails transcoded from Eyecandy's
public demo GIFs and vendored under `public/styles/` (so the page does not
hotlink or depend on eyecannndy.com at runtime), with a link out to each
technique on Eyecandy. Scrollbars throughout the app use the thin rounded
Clippity style.
The palette is defined with Tailwind's `.dark` class variant; the app ships
dark (a `.dark` class on `<html>`).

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
| `PINECONE_STYLES_NAMESPACE` | `clippity-styles` | clipping-style library namespace (also holds the 58 seeded recipes) |
| `PINECONE_RECIPE_MIN_SCORE` | `0.25` | minimum similarity for a library recipe to steer a plan |
| `PINECONE_EMBED_MODEL` | `llama-text-embed-v2` | Pinecone-hosted embeddings (1024) |
| `PINECONE_TIMEOUT_MS` | `8000` | Pinecone request timeout |
| `BOX_GATEWAY_URL` | `https://api.sprites.dev/v1/gateway/box/<id>` | Box via connector gateway (no auth header); uploads finished edits to the destination folder and serves them back through `/box/:id` (no shared links) |
| `BOX_TOKEN` | — | direct Box token alternative for local dev; the only way to get `shareUrl` shared links |
| `BOX_API_URL` / `BOX_WEB_URL` | `https://api.box.com` / `https://app.box.com` | Box API and web base URLs |
| `BOX_FOLDER_NAME` / `BOX_FOLDER_ID` | `clippity` / `0` | destination folder for edits (found or created on first upload) |
| `BOX_TIMEOUT_MS` | `30000` | Box upload timeout |
| `GIPHY_API_KEY` | public beta key | Giphy API key for GIF/sticker overlays (`/gifs`, `/cut` overlay picks) |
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
| `CUT_HEARTBEAT_MS` | `8000` | interval between keep-alive `ping` lines on the `/cut` stream (min `2000`) |
| `RENDER_MAX_SIDE` / `RENDER_MAX_SECONDS` | `1280` / `30` | render size and length caps |
| `RENDER_TIMEOUT_MS` | `120000` | ffmpeg time limit for render |

NVIDIA's hosted embedding models (`nemotron-3.5-embed-*`) are currently
`DEGRADED`/404, so style memory uses Pinecone's `llama-text-embed-v2` instead.

## Tests / checks

```powershell
npm run build               # tsc + vite build (frontend)
npm run lint                # oxlint
cd agent; npm run build     # type-check the agent
cd agent; npx tsx _test_cut.ts     # planner + reference matching cases
cd agent; npx tsx _test_render.ts  # ffmpeg effects, transitions, speed, scene detection
```

The agent harnesses are excluded from `tsconfig.agent.json`.

## Deploying to the Sprite (Sprites 1)

The existing sprite `clippity-agent` runs on **Sprites 1**, where services are
managed inside the sprite with `sprite-env services`, not `fly deploy`.

```powershell
$fly = "$env:USERPROFILE\.fly\bin\fly.exe"

# 0. Build the frontend same-origin (no VITE_AGENT_URL in the shell or .env.local)
npm run build

# 1. Push the agent source (no node_modules)
foreach ($f in 'package.json','package-lock.json','tsconfig.agent.json','server.ts','agent.ts','rank.ts','render.ts','styles.ts','cut-plan.ts','source.ts') {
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

### Enabling Box storage

Finished edits can be uploaded to Box, then played or downloaded back through
the agent. The style library and memory portions of the sprite gateway are
separate from Box:

1. Connect Box for the sprite at
   <https://fly.io/dashboard/olugbemi-tolulope/sprites/connectors/new?type=box&sprite=clippity-agent>.
2. Put the resulting gateway base in the service env as `BOX_GATEWAY_URL`
   (recreate the service the same way as for `HF_TOKEN`), optionally with
   `BOX_FOLDER_NAME` (default `clippity`). The folder is created on first upload.
3. `/health` then reports `"box":true`, and `/cut` results include
   `boxFileId` and `boxUrl`. If the upload fails the edit still completes and
   the result carries `boxError`. Until Box is connected the UI shows a
   **Connect Box for share links** hint under a finished cut.

What the Sprites Box gateway allows: listing folder items (`GET /2.0/folders/:id/items`),
creating folders (`POST /2.0/folders`), uploading (`POST /upload/files/content`,
multipart with `attributes` before `file`) and downloading
(`GET /2.0/files/:id/content`). Everything else — creating shared links,
updating or deleting files, and the `/api/2.0/*` prefix — is refused with
`403 endpoint is not supported by the Box connector`. So with only
`BOX_GATEWAY_URL` there is no shareable Box link; results link to
`boxUrl` is the agent's `/box/<id>` proxy, which plays or downloads the edit
in any browser without a Box account, so the result card's **Open in Box**
button opens that stream directly and **Download MP4** fetches it through
`/box/:id?download=1`. Set `BOX_TOKEN` to a direct Box token instead if
shared links are needed. The connector's OAuth token expires after about an hour; if uploads
start failing with `401`, reconnect Box from the Fly dashboard.

## Security

- Never commit an API key. Fly.io token: stored in `~/.fly` by `fly auth login`.
- NVIDIA and Pinecone credentials stay in the Fly connectors; the gateway attaches
  them, so the sprite's env only holds those connection gateway URLs. The
  Hugging Face token (`HF_TOKEN`) is stored in the sprite service env only and
  is never committed; revoke it at <https://huggingface.co/settings/tokens> if
  it is exposed.
- The browser-facing `VITE_AGENT_URL` is not a secret. Do not put provider keys
  in any `VITE_*` variable — those are bundled into the client.
