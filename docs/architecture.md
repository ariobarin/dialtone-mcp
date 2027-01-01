# Architecture

Operator keeps the MCP transport completely stateless while isolating each active phone call inside a single stateful `CallRoom` (one Cloudflare Durable Object per `call_id`, or an in-memory map entry in the Node.js runtime).

## System Overview

```mermaid
flowchart LR
    Agent["User's Agent\n(Claude Code / T3 / Codex / Antigravity)"]
    Edge["Operator HTTP Router\nStateless POST /mcp"]
    Room["CallRoom / CallSessionDO\nState Machine + VAD + Hold Killer"]
    Carrier["Twilio or Telnyx\nPSTN + Bidirectional WS"]
    DG["Deepgram\nNova-3 STT + Aura-2 TTS\n(Native 8 kHz mu-law)"]
    Callee["Callee Phone / IVR"]
    User["User Cell Phone\n(Handoff Leg)"]

    Agent <-->|"JSON-RPC + SSE progress"| Edge
    Edge <-->|"NDJSON RPC / direct"| Room
    Room <-->|"REST + Webhooks + WSS"| Carrier
    Room <-->|"8 kHz mu-law WS + HTTP"| DG
    Carrier <-->|"PSTN"| Callee
    Carrier <-->|"Conference on handoff"| User
```

## Call Lifecycle & Bidirectional Handoff

Normal agent and IVR interaction runs on a direct bidirectional media stream (`<Connect><Stream>` on Twilio, RTP PCMU `streaming_start` on Telnyx) for minimum latency, instant barge-in (`clear`), and direct DTMF. On `handoff_to_user`, Operator screens the user's cell first so voicemail cannot steal the call, then moves both legs into a low-jitter conference room while keeping the agent quietly attached on a dual-track monitor stream.

```mermaid
sequenceDiagram
    participant A as Agent (MCP)
    participant D as Operator CallRoom
    participant T as Carrier (Twilio)
    participant C as Callee
    participant U as User Cell

    A->>D: dial(to, purpose, greeting)
    D->>T: POST /Calls (Connect Stream)
    T-->>C: PSTN ring + answer
    T<<->>D: Bidirectional WSS (8 kHz mu-law)
    D-->>A: Callee greeting transcript

    A->>D: handoff_to_user(summary, hold_message)
    D->>T: Dial user -> /handoff-screen
    T-->>U: "Summary... Press 1 to join"
    U->>T: Presses 1
    T->>D: Webhook /handoff-gather (Digits=1)
    T-->>U: Join Conference (hangupOnStar=true)
    D->>T: Update callee -> Start monitor Stream + Join Conference
    D-->>A: status: handed_off

    Note over C,U: User and callee talk directly.<br/>Agent monitors speaker-separated tracks.

    U->>T: Hangs up or presses *
    T->>D: Webhook /user-left
    D->>T: Update callee -> Stop monitor + Connect Stream
    T<<->>D: Bidirectional WSS restored
    D-->>A: listen() wakes with status: reclaimed
```

## Audio Pipeline & Hold-Music Killer

All audio stays in native 8 kHz G.711 mu-law end-to-end (no resampling, no container headers):

1. **Pre-roll & clip ring buffers (`src/audio/ring-buffer.ts`):** Zero-allocation circular buffers keep 1.5 s of pre-roll audio (flushed into STT when speech breaks through hold music so first syllables are never clipped) and up to 45 s for opt-in `include_audio: true` WAV clips.
2. **Pure-TypeScript frame analyzer (`src/audio/vad.ts`):** Processes 20 ms (160-byte) frames in ~15 microseconds:
   - Adaptive noise floor energy VAD
   - Goertzel detectors for US/UK/EU ringback tones and voicemail beeps (800-1050 Hz)
   - 3.2 s sliding-window hold-music classifier (low-energy frame ratio, 3-6 Hz syllabic modulation depth, 3-band spectral flux variance, continuous duration)
   - Hold announcement filter (`isHoldAnnouncementText`) that suppresses recorded queue boilerplate while waking immediately on live human introductions or questions
3. **STT gating & auto-rotation (`src/speech/deepgram.ts`):**
   - Gates audio during confirmed hold music (sending Deepgram `KeepAlive` frames) and replays the 1.5 s pre-roll buffer on speech onset.
   - Rotates the outbound Deepgram WebSocket every 11 minutes by opening a replacement connection before closing the old one, keeping 45+ minute calls cleanly inside Cloudflare Durable Objects' 15-minute outbound WebSocket eviction window.
4. **Barge-in & DTMF (`src/audio/dtmf.ts`):**
   - Voice activity (>= 200 ms) or live non-hold transcript aborts Aura-2 TTS mid-stream and sends `clear` to flush carrier playback buffers immediately.
   - `press_keys` sends native Twilio WebSocket DTMF events (or Telnyx REST `send_dtmf`), with a built-in pure-TS ITU-T Q.23 mu-law dual-tone fallback (`TWILIO_DTMF_MODE=inband`).

## Runtime Parity

Everything in `src/audio/`, `src/carriers/`, `src/core/`, `src/http/`, `src/mcp/`, `src/security/`, and `src/speech/` uses only Web Standard APIs (`fetch`, `Request`, `Response`, `ReadableStream`, `WebSocket`, `crypto.subtle`, `Uint8Array`).

- `src/runtimes/cloudflare/worker.ts` + `call-do.ts`: Thin Cloudflare Workers + SQLite Durable Object adapter (NDJSON streaming for live MCP `notifications/progress` across Worker/DO boundaries).
- `src/runtimes/node/server.ts`: Thin Node.js HTTP + `ws` server adapter for Fly.io, Docker, Raspberry Pi, and hermetic local E2E testing.
