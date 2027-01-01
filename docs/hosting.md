# Hosting and Costs

## Hosting Options

| Option | Monthly Hosting Cost | Cold Starts | Deploy Command | Best For |
| :--- | :--- | :--- | :--- | :--- |
| **Cloudflare Workers + Durable Objects (Default)** | **$0/mo** (SQLite Durable Objects included on Free plan: 100k req/day, 13k GB-s/day, 20:1 WebSocket billing) | Zero | `npm run deploy && npm run secrets:push` | Almost everyone. Global HTTPS + WSS, zero servers to manage. |
| **Fly.io (Docker)** | ~$2.19/mo always-on 256 MB machine (covered by Fly's $5 personal credit) | Zero with `min_machines_running = 1` | `fly deploy --ha=false` | Standard Node.js container without Cloudflare's 10 ms Free-plan CPU cap or 15-min outbound WS rotation. |
| **Raspberry Pi / Homelab + Cloudflare Tunnel** | $0/mo cloud cost | Zero | `docker compose --profile tunnel up -d` | Self-hosters who already run a home box. |

Operator's Worker bundle is under 60 KiB gzipped, per-frame audio DSP runs in ~15 microseconds, and Deepgram STT sockets rotate automatically every 11 minutes to handle 45+ minute holds cleanly.

### Fly.io deploy

```bash
fly launch --no-deploy
fly secrets import < .env
fly deploy --ha=false
```

### Docker + Cloudflare Tunnel deploy

Set `CLOUDFLARE_TUNNEL_TOKEN` and `PUBLIC_BASE_URL` in `.env`, then run:

```bash
docker compose --profile tunnel up -d
```

## Carrier & Voice Stack Costs (US)

| Layer | Default | Alternative | Approximate Cost |
| :--- | :--- | :--- | :--- |
| **Telephony** | **Twilio** (`CARRIER=twilio`) | **Telnyx** Call Control v2 (`CARRIER=telnyx`) | Twilio: ~$0.018/min, $0/mo rental. Telnyx: ~$0.011/min, $0/mo rental (note: Telnyx Paid tier prepends a fraud notice until KYC verification). |
| **STT + TTS** | **Deepgram** Nova-3 + Aura-2 (native 8 kHz mu-law, one API key, $200 free credit) | Pluggable `SttProvider` / `TtsProvider` | ~$0.013/min combined |

Total typical US call cost on Twilio + Deepgram: **~$0.03/min** with **$0/mo fixed cost**.
