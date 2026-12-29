# Manual Setup Guide

If you prefer to set up Dialtone yourself instead of handing it to an AI agent:

## 1. Prerequisites

- Node.js 22+
- An upgraded (pay-as-you-go) [Twilio](https://www.twilio.com) account (default; Trial accounts block Media Streams) or a [Telnyx](https://telnyx.com) account
- A [Deepgram](https://deepgram.com) API key ($200 free signup credit covers both Nova-3 STT and Aura-2 TTS)
- A [Cloudflare](https://cloudflare.com) account (free plan includes Workers + SQLite Durable Objects)

## 2. Clone and configure

```bash
git clone https://github.com/ariobarin/dialtone-mcp.git
cd dialtone-mcp
npm install
npm run setup
```

`npm run setup` prompts for your carrier keys and personal phone number, generates a 256-bit `MCP_AUTH_TOKEN`, and writes `.env` and `.dev.vars` (both gitignored). Leave `PUBLIC_BASE_URL` blank on Cloudflare Workers so it auto-detects from incoming requests.

## 3. Verify your personal number as Caller ID

```bash
npm run verify-number -- +14155551234
```

Twilio calls your phone right away and prints the 6-digit validation code to enter on your keypad.

## 4. Deploy to Cloudflare Workers

```bash
npx --yes wrangler@4 login
npm run deploy
npm run secrets:push
npm run doctor -- --stage deployed --url https://dialtone.<your-subdomain>.workers.dev
```

## 5. Connect your MCP client

Print ready-to-paste snippets for Claude Code, Codex CLI, Antigravity, Cursor, and T3 Code:

```bash
npm run snippets -- https://dialtone.<your-subdomain>.workers.dev
```

## Exposed MCP Tools (7)

| Tool | Purpose |
| :--- | :--- |
| `dial` | Call an E.164 number using your verified caller ID. Optional `greeting` speaks immediately on pickup. |
| `speak` | Stream natural speech with instant barge-in. Defaults to `wait_for_reply: true`. |
| `listen` | Wait for the next spoken turn, or pass `wait_mode: "hold"` to sit quietly through hold music until a human speaks. Pass `timeout_s: 0` for an instant status check. |
| `press_keys` | Send DTMF keypad digits (`0-9`, `*`, `#`, `w` for 0.5 s pause, `W` for 1 s pause). |
| `handoff_to_user` | Ring your cell with a 1-sentence brief ("Press 1 to join") and bridge you into a conference room while the agent monitors silently. |
| `reclaim_call` | Take direct voice and DTMF control back (also triggered automatically when you hang up or press `*`). |
| `hangup` | Optionally say a brief farewell, disconnect all legs, and return the full transcript and duration. |

Transcripts are also readable as MCP resources at `dialtone://calls/<call_id>`.

## Development & Testing

```bash
npm run typecheck
npm run build
npm test
```
