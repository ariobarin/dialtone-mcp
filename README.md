# Dialtone

**Let your AI agent make phone calls, from your own number.**

> "Call the dentist and move my Thursday cleaning to next week."

Your agent dials, speaks, navigates phone menus, and waits on hold. If the other side needs you, it rings your cell with a 1-sentence brief and bridges you in, then takes back over when you hang up or press `*`.

## Set it up

Paste this into Claude Code, Codex, Antigravity, or T3 Code:

```text
Set up https://github.com/ariobarin/dialtone-mcp for me.
Clone it and follow docs/agent-setup.md. Never ask me to paste secrets
into chat. Stop only when you need me to sign in, fill in a key in .env,
or answer the phone verification call. Do not place any other call without asking.
```

You need an upgraded (pay-as-you-go) [Twilio](https://www.twilio.com) account, a [Deepgram](https://deepgram.com) account, a [Cloudflare](https://cloudflare.com) account, and your phone nearby.

## What you get

- **Your agent stays on the line.** Zero extra LLM keys and zero local daemon. Your agent keeps full access to your files, calendar, and tools mid-call.
- **Your own caller ID.** Calls go out from your verified personal number with $0/mo number rental.
- **Your own server.** Runs on Cloudflare Workers' free plan. Calls cost about $0.03/min in the US (Twilio + Deepgram).

Emergency and premium-rate numbers are blocked by default, and calls auto-hangup after 60 minutes.

## Docs

[Agent setup](docs/agent-setup.md) · [Manual setup](docs/manual-setup.md) · [Hosting and costs](docs/hosting.md) · [Security](docs/security.md) · [Architecture](docs/architecture.md)

MIT
