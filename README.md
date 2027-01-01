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
  server.ts                 routes: /health, /suggest, /remember, /transfer
  agent.ts                  picks the chat connector + blends Pinecone style memory
  connectors/nvidia.ts      Nemotron Lightning suggestions (key or Sprites gateway)
  connectors/pinecone.ts    style memory: embed, remember, recall
  connectors/cosmos.ts      Cosmos3 video style transfer (needs a direct key)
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

The Vite dev server proxies `/suggest`, `/remember`, `/transfer` and `/health` to
the agent on `:8787`, so no `VITE_AGENT_URL` is needed for local development.
With no model credentials the agent uses the deterministic keyword matcher, so
it works offline.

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
- **`POST /transfer`** — Cosmos3 video style transfer. Returns `501` unless
  `NVIDIA_API_KEY` is set: Cosmos3 lives on `ai.api.nvidia.com`, which the
  current NVIDIA custom connector (pinned to `integrate.api.nvidia.com`) cannot
  reach.
- **`GET /health`** → `{ ok, service, chat: 'nvidia'|'openai'|'local', memory, transfer }`.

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
| `NVIDIA_API_KEY` | — | optional direct key; also enables `/transfer` |
| `NVIDIA_BASE_URL` | `https://integrate.api.nvidia.com/v1` | direct NVIDIA base (with `NVIDIA_API_KEY`) |
| `NVIDIA_VLM_MODEL` | `nvidia/nemotron-3.5-lightning-30b-a3b` | chat model |
| `OPENAI_API_KEY` | — | optional fallback chat provider |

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
foreach ($f in 'package.json','package-lock.json','tsconfig.agent.json','server.ts','agent.ts','rank.ts','styles.ts') {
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

## Security

- Never commit an API key. Fly.io token: stored in `~/.fly` by `fly auth login`.
- Model and Pinecone credentials stay in the Fly connectors; the gateway attaches
  them, so the sprite's env and filesystem only hold connection gateway URLs.
- The browser-facing `VITE_AGENT_URL` is not a secret. Do not put provider keys
  in any `VITE_*` variable — those are bundled into the client.
