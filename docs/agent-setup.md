# Agent Setup Runbook

Follow these steps in order when a user asks you to set up Dialtone.

## Rules

- **Never ask the user to paste secrets into chat.** Have them edit `.env` directly (or use your client's secure secret prompt if available).
- **Never print `.env`, `.dev.vars`, or `MCP_AUTH_TOKEN` to chat.**
- **Never set `PUBLIC_BASE_URL` for Cloudflare Workers.** Leave it blank so the Worker auto-detects its own URL from every request.
- **Always use non-interactive CLI flags (`--init`, `--json`, `--non-interactive`).** Never run bare interactive prompts without a TTY.
- **Never place a phone call** (other than the carrier's own number-verification call after asking the user) without explicit confirmation.

---

## Step 1: Preflight

1. Check Node.js is `>= 22`:
   ```bash
   node -v
   ```
2. Install dependencies:
   ```bash
   npm ci
   ```
3. Check Cloudflare auth:
   ```bash
   npx --yes wrangler@4 whoami
   ```
   - If not signed in: **ASK USER** to run `npx --yes wrangler@4 login` in their terminal (or provide `CLOUDFLARE_API_TOKEN` in their environment for headless machines).
   - If the user has multiple Cloudflare accounts, ask which account ID to use and export `CLOUDFLARE_ACCOUNT_ID`.
   - If this is a brand-new Cloudflare account with no `workers.dev` subdomain yet, **ASK USER** to claim one once in the Cloudflare dashboard under *Workers & Pages*.

## Step 2: Scaffold `.env`

Ask the user for their personal phone number in E.164 format (for example `+14155551234`), and confirm whether they want the default carrier (`twilio`) or `telnyx`.

Run:
```bash
npm run setup -- --init --carrier twilio --caller-id +14155551234 --json
```

This generates a 256-bit `MCP_AUTH_TOKEN` (preserving any existing token and extra settings) and creates a gitignored `.env` file with blank slots for secrets.

**ASK USER** to open `.env` and fill in the blank keys listed in `missingSecrets`:
- `TWILIO_ACCOUNT_SID` and `TWILIO_AUTH_TOKEN` from [console.twilio.com](https://console.twilio.com) (must be an upgraded pay-as-you-go account; Twilio Trial accounts block Media Streams)
- `DEEPGRAM_API_KEY` from [console.deepgram.com](https://console.deepgram.com) ($200 free signup credit)

(For Telnyx: `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID`, and `TELNYX_PUBLIC_KEY` from [portal.telnyx.com](https://portal.telnyx.com).)

## Step 3: Validate local credentials

```bash
npm run doctor -- --stage local --json
```

- Check `checks`:
  - `config`, `twilio` (or `telnyx`), and `deepgram` must be `ok`. If `twilio` fails with `TWILIO_TRIAL`, **ASK USER** to upgrade their Twilio account to pay-as-you-go (Trial accounts block `<Stream>`).
  - If `caller_id` is `ok`, skip Step 4.
  - If `caller_id` has code `CALLER_ID_UNVERIFIED`, proceed to Step 4.

## Step 4: Verify Caller ID (if unverified)

1. **ASK USER** if their phone is in hand and ready to answer a verification call.
2. Run with a 20-second delay so you can give them the code before their phone rings:
   ```bash
   npm run verify-number -- +14155551234 --delay 20 --non-interactive --json
   ```
   - If `alreadyVerified: true`, continue to Step 5.
   - Otherwise, immediately show the user `validationCode` and tell them to answer the incoming call and enter it on their keypad.
   - For Telnyx: once the user receives the code, confirm it with:
     ```bash
     npm run verify-number -- +14155551234 --code <CODE> --non-interactive --json
     ```
3. Re-run `npm run doctor -- --stage local --json` and confirm `ok: true`.

## Step 5: Deploy to Cloudflare Workers

1. Deploy the Worker first (creates the Worker on first run):
   ```bash
   npm run deploy
   ```
   Capture the deployed `https://<name>.<subdomain>.workers.dev` URL from the Wrangler output.
2. Upload secrets from `.env`:
   ```bash
   npm run secrets:push
   ```

## Step 6: Verify the live deployment

```bash
npm run doctor -- --stage deployed --url https://<deployed-url> --json
```

This must exit `0` with `"ok": true`.

## Step 7: Connect the user's MCP client

Use `npm run snippets -- https://<deployed-url>` (or inspect the user's active client) to wire up the remote MCP server without echoing the token into chat:

- **Claude Code:** Add at user scope so it works in every repo (reading `MCP_AUTH_TOKEN` from `.env` without printing it):
  - macOS / Linux (bash/zsh):
    ```bash
    claude mcp add --scope user --transport http dialtone https://<deployed-url>/mcp \
      --header "Authorization: Bearer $(grep '^MCP_AUTH_TOKEN=' .env | cut -d= -f2-)"
    ```
  - Windows (PowerShell):
    ```powershell
    $t = ((Get-Content .env) -match '^MCP_AUTH_TOKEN=')[0] -replace '^MCP_AUTH_TOKEN=',''
    claude mcp add --scope user --transport http dialtone https://<deployed-url>/mcp --header "Authorization: Bearer $t"
    ```
- **Codex CLI:**
  ```bash
  codex mcp add dialtone --url https://<deployed-url>/mcp --bearer-token-env-var MCP_AUTH_TOKEN
  ```
  Ensure `MCP_AUTH_TOKEN` is exported in the user's shell profile.
- **Antigravity:** Add to `mcp_config.json` with `serverUrl: "https://<deployed-url>/mcp"` and `headers: { "Authorization": "Bearer <token>" }`.
- **Cursor:** Add to `mcp.json` with `url: "https://<deployed-url>/mcp"` and `headers: { "Authorization": "Bearer <token>" }`.
- **T3 Code:** Register the remote HTTP MCP server with URL `https://<deployed-url>/mcp` and header `Authorization: Bearer <token>`.

## Step 8: Finish

Tell the user:
1. Dialtone is live at `https://<deployed-url>` and passed all `doctor` checks.
2. **Start a new session / reload your client** so the 7 Dialtone MCP tools (`dial`, `speak`, `listen`, `press_keys`, `handoff_to_user`, `reclaim_call`, `hangup`) appear.
3. Ask if they would like to test it by calling a different phone number (or warn them that calling their own cell from its own caller ID can go straight to voicemail on some carriers).

---

## Troubleshooting by `doctor` code

| Code | Cause | Fix |
| :--- | :--- | :--- |
| `CONFIG_INVALID` | Missing or malformed `.env` values | Check the missing variable names in `message`, update `.env` |
| `TWILIO_AUTH_FAILED` | Wrong `TWILIO_ACCOUNT_SID` or `TWILIO_AUTH_TOKEN` | Re-check credentials at console.twilio.com |
| `TWILIO_TRIAL` | Twilio trial account | Trial accounts block Media Streams (`<Stream>`); upgrade to pay-as-you-go at console.twilio.com |
| `CALLER_ID_UNVERIFIED` | Personal number not verified with carrier | Run Step 4 (`verify-number --delay 20`) |
| `DEEPGRAM_AUTH_FAILED` | Invalid `DEEPGRAM_API_KEY` | Generate a new key at console.deepgram.com |
| `WORKER_MISCONFIGURED` | Worker deployed without secrets | Run `npm run secrets:push` |
| `TOKEN_MISMATCH` | Local `MCP_AUTH_TOKEN` differs from deployed secret | Run `npm run secrets:push` |
| `ENDPOINT_UNREACHABLE` | Worker not deployed or wrong `--url` | Run `npm run deploy` and pass its exact URL to `--url` |

### Handoff caller ID note

If your cell phone is your only verified number, `handoff_to_user` dials your cell from its own number, which some carriers send straight to voicemail. Dialtone requires pressing `1` before bridging the callee so voicemail cannot hijack the call. For maximum reliability, verify a second number (such as a Google Voice or office line) and set `HANDOFF_CALLER_ID` in `.env`, then run `npm run secrets:push`.
