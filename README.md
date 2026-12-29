# Dialtone

A remote Phone Calling MCP where **your own AI agent is the brain on the call**.

Most phone MCPs spin up a second OpenAI Realtime bot inside the server and hand it a static prompt. Dialtone flips that around: your existing agent (Claude Code, T3 Code, Codex, or Antigravity) stays on the line directly, keeps full access to your files, calendar, web search, and chat mid-call, and requires zero extra LLM subscriptions and zero local daemon.

## Why Dialtone

- **Your agent, your context:** Drive calls with a fast subagent on the subscription you already pay for. Look up an account number in your repo, check your calendar, or ask you a question in chat without hanging up.
- **Verified Caller ID ($0/mo rental):** Place outbound calls from your own verified personal phone number on Twilio (default) or Telnyx. No monthly rented number required.
- **Bidirectional call handoff:** Bridge your real cell phone into a conference room when a rep needs your voice or PIN. Your agent stays quietly on the line reading speaker-separated transcripts, and automatically reclaims control the moment you hang up or press `*`.
- **Hold-music killer + IVR navigation:** Pure-TypeScript 8 kHz VAD, ringback/beep detection, hold-music classifier, and boilerplate queue-phrase filtering keep your agent dormant through 45-minute holds. First-class DTMF keypad tones (`press_keys`), fast Deepgram Aura-2 TTS with instant barge-in, and opt-in WAV audio clips (`include_audio: true`) for native-audio models.
- **Zero local daemon:** Stateless Streamable HTTP MCP (`/mcp`) with Bearer token auth. One URL works across Claude Code, T3 Code, Codex, and Antigravity.

## The 7 Tools

| Tool | Purpose |
| :--- | :--- |
| `dial` | Call an E.164 number using your verified caller ID. Optional `greeting` speaks immediately on pickup to avoid dead-air spam flags. |
| `speak` | Stream natural speech with instant barge-in. Defaults to `wait_for_reply: true` so every conversational turn takes one round-trip. |
| `listen` | Wait for the next spoken turn, or pass `wait_mode: "hold"` to sit quietly through hold music until a live human speaks. Pass `timeout_s: 0` for an instant status check. |
| `press_keys` | Send DTMF keypad digits (`0-9`, `*`, `#`, `w` for 0.5 s pause, `W` for 1 s pause) to navigate IVR menus. |
| `handoff_to_user` | Ring your real cell phone with a spoken 1-sentence brief ("Press 1 to join"), bridge you and the callee into a conference room, and keep the agent silently monitoring. |
| `reclaim_call` | Take direct voice and DTMF control back from a handoff (also triggered automatically when you hang up or press `*`). |
| `hangup` | Optionally say a brief farewell, disconnect all legs, and return the full call transcript and duration. |

Transcripts are also readable via MCP resources at `dialtone://calls/<call_id>`.

## Hosting Comparison

| Option | Monthly Hosting Cost | Webhook Cold Starts | Deploy Command | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Cloudflare Workers + Durable Objects (Default)** | **$0/mo** (SQLite Durable Objects are included on the Free plan: 100k req/day, 13k GB-s/day, 20:1 WebSocket billing) | Zero | `npm run deploy` | Almost everyone. One command, global HTTPS + WSS, zero servers to manage. |
| **Fly.io (Docker)** | ~$2.19/mo always-on 256 MB machine (covered by Fly's $5 personal credit) | Zero with `min_machines_running = 1` or `auto_stop = "suspend"` | `fly deploy --ha=false` | Standard Node.js container without Cloudflare's 10 ms Free-plan CPU cap or 15-min outbound WS rotation. |
| **Raspberry Pi / Homelab + Cloudflare Tunnel** | $0/mo cloud cost | Zero | `docker compose --profile tunnel up -d` | Self-hosters who already run a home box. |

**Recommendation:** Start on **Cloudflare Workers + Durable Objects**. Dialtone's entire Worker bundle is under 60 KiB gzipped, per-frame audio DSP runs in ~15 microseconds (well under the 10 ms Free-plan cap), and Deepgram STT sockets automatically rotate every 11 minutes to handle 45+ minute holds cleanly.

## Carrier & Voice Stack

| Layer | Default | Alternative | Cost (US) |
| :--- | :--- | :--- | :--- |
| **Telephony** | **Twilio** (direct `<Connect><Stream>` + native WebSocket DTMF + conference handoff) | **Telnyx** Call Control v2 (`CARRIER=telnyx`) | Twilio: ~$0.018/min agent-only, $0/mo rental. Telnyx: ~$0.011/min, $0/mo rental (note: Telnyx Paid tier prepends a fraud notice until KYC verification). |
| **STT + TTS** | **Deepgram** Nova-3 + Aura-2 (native 8 kHz mu-law, zero transcoding, one API key, $200 free signup credit) | Pluggable `SttProvider` / `TtsProvider` | ~$0.013/min combined |

## Quickstart (5 Minutes)

### 1. Install and configure

```bash
git clone https://github.com/ariobarin/dialtone-mcp.git
cd dialtone-mcp
npm install
npm run setup
```

`npm run setup` prompts for your carrier keys, your verified personal phone number, and your Deepgram API key, generates a 256-bit `MCP_AUTH_TOKEN`, and writes `.dev.vars` and `.env` (both gitignored).

Need to verify your personal phone number with Twilio or Telnyx first? Run:

```bash
npm run verify-number -- +14155551234
```

Twilio will call your phone right away and display the 6-digit validation code in your terminal.

> **Note on handoff caller ID:** If your cell phone is your only verified number, a handoff call dials your cell from its own number, which some carriers send straight to voicemail. Dialtone mitigates this by requiring "Press 1 to join" before bridging the callee. For maximum reliability, you can optionally verify a second number (like a Google Voice or office line) and set `HANDOFF_CALLER_ID`.

### 2. Deploy (1 command)

**Cloudflare Workers + Durable Objects (recommended default):**

```bash
npx wrangler login
npx wrangler secret bulk .dev.vars
npm run deploy
```

**Fly.io (single machine so in-memory call state stays pinned):**

```bash
fly launch --no-deploy
fly secrets import < .env
fly deploy --ha=false
```

**Raspberry Pi / Docker + Cloudflare Tunnel (set `CLOUDFLARE_TUNNEL_TOKEN` in `.env` first):**

```bash
docker compose --profile tunnel up -d
```

### 3. Connect your agent

Replace `https://dialtone.<you>.workers.dev` and `<MCP_AUTH_TOKEN>` with your deployed URL and token.

**Claude Code:**

```bash
claude mcp add --transport http dialtone https://dialtone.<you>.workers.dev/mcp \
  --header 'Authorization: Bearer <MCP_AUTH_TOKEN>'
```

**Codex CLI (`~/.codex/config.toml`):**

```toml
[mcp_servers.dialtone]
url = "https://dialtone.<you>.workers.dev/mcp"
bearer_token_env_var = "DIALTONE_MCP_TOKEN"
```

**Antigravity / Cursor (`mcp_config.json`):**

```json
{
  "mcpServers": {
    "dialtone": {
      "url": "https://dialtone.<you>.workers.dev/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_AUTH_TOKEN>"
      }
    }
  }
}
```

**T3 Code:**

Add a remote HTTP MCP server with URL `https://dialtone.<you>.workers.dev/mcp` and header `Authorization: Bearer <MCP_AUTH_TOKEN>`.

## Safety & Security

- **Bearer auth on `/mcp`:** Constant-time comparison. Query string tokens (`?token=...`) are explicitly rejected.
- **Cryptographic webhook verification:** Validates `X-Twilio-Signature` (HMAC-SHA1) and Telnyx Ed25519 signatures + 5-minute replay window.
- **Signed media sockets:** Every WebSocket media URL is signed with HMAC-SHA256 bound to `callId` and role (`agent` vs `monitor`).
- **Emergency & toll-fraud guardrails:** Blocks common emergency/crisis numbers (`911`, `112`, `999`, `988`, etc.), NANP premium-rate/Caribbean toll-fraud area codes under `US,CA`, `ALLOWED_COUNTRIES`, `BLOCKED_NUMBERS`, and both server-side and carrier-side `MAX_CALL_DURATION_S` (`3600` s default).

## Development & Testing

```bash
npm run typecheck
npm test
npm run build
npx wrangler deploy --dry-run
```

See [docs/architecture.md](docs/architecture.md) for the call state machine, conference handoff flow, and audio pipeline details.

## License

MIT
