# Security and Guardrails

- **Bearer auth on `/mcp`:** Constant-time comparison against `MCP_AUTH_TOKEN`. Query-string tokens (`?token=...`, `?access_token=...`) are rejected with HTTP 400. Cross-origin browser `Origin` headers are rejected with HTTP 403 for DNS rebinding protection.
- **Cryptographic webhook verification:** Validates `X-Twilio-Signature` (HMAC-SHA1) and Telnyx Ed25519 signatures with a 5-minute replay window before routing into a Durable Object.
- **Signed media sockets:** Every Media Stream WebSocket URL is signed with HMAC-SHA256 bound to `callId` and role (`agent` vs `monitor`) with expiry checks.
- **Emergency & toll-fraud guardrails:** Blocks emergency and crisis numbers (`911`, `112`, `999`, `988`, etc.), NANP premium-rate/Caribbean toll-fraud area codes under `US,CA`, `ALLOWED_COUNTRIES`, `BLOCKED_NUMBERS`, and both server-side and carrier-side `MAX_CALL_DURATION_S` (`3600` s default).
- **Zero secret leaks on `GET /`:** The status page displays only a masked caller ID (`+1******1234`) and never embeds tokens or carrier credentials.
