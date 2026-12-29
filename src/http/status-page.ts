import type { CarrierName } from "../types.js";
import { SERVER_VERSION } from "../mcp/protocol.js";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderStatusPage(opts: {
  baseUrl: string;
  carrier: CarrierName;
  callerIdMasked: string;
}): string {
  const baseClean = opts.baseUrl.replace(/\/+$/, "");
  const rawMcpUrl = `${baseClean}/mcp`;
  const mcpUrl = escapeHtml(rawMcpUrl);
  const carrier = escapeHtml(opts.carrier);
  const callerId = escapeHtml(opts.callerIdMasked);
  const version = escapeHtml(SERVER_VERSION);

  const clientSnippets = {
    claude: `claude mcp add --scope user --transport http dialtone ${rawMcpUrl} \\\n  --header "Authorization: Bearer \${MCP_AUTH_TOKEN}"`,
    codex: `codex mcp add dialtone --url ${rawMcpUrl} --bearer-token-env-var MCP_AUTH_TOKEN`,
    antigravity: JSON.stringify(
      {
        mcpServers: {
          dialtone: {
            serverUrl: rawMcpUrl,
            headers: { Authorization: "Bearer <MCP_AUTH_TOKEN>" },
          },
        },
      },
      null,
      2
    ),
    t3: `URL:    ${rawMcpUrl}\nHeader: Authorization: Bearer <MCP_AUTH_TOKEN>`,
  };
  const safeSnippetsJson = JSON.stringify(clientSnippets).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Dialtone</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #fafafa;
      --surface: #ffffff;
      --surface-subtle: #f4f4f5;
      --border: #e4e4e7;
      --border-strong: #d4d4d8;
      --text: #09090b;
      --muted: #52525b;
      --subtle: #71717a;
      --ok: #16a34a;
      --ok-bg: rgba(22, 163, 74, 0.1);
      --accent: #18181b;
      --accent-fg: #fafafa;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #09090b;
        --surface: #111113;
        --surface-subtle: #18181b;
        --border: #27272a;
        --border-strong: #3f3f46;
        --text: #fafafa;
        --muted: #a1a1aa;
        --subtle: #71717a;
        --ok: #22c55e;
        --ok-bg: rgba(34, 197, 94, 0.12);
        --accent: #fafafa;
        --accent-fg: #09090b;
      }
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
      -webkit-font-smoothing: antialiased;
    }
    main {
      max-width: 720px;
      margin: 0 auto;
      padding: 3.5rem 1.25rem 4.5rem;
    }
    header {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 1rem;
      margin-bottom: 2rem;
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      letter-spacing: -0.03em;
      margin: 0 0 0.25rem;
    }
    .subtitle {
      margin: 0;
      font-size: 0.94rem;
      color: var(--muted);
    }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
      font-size: 0.8rem;
      font-weight: 500;
      color: var(--ok);
      background: var(--ok-bg);
      padding: 0.3rem 0.7rem;
      border-radius: 999px;
      white-space: nowrap;
      margin-top: 0.15rem;
    }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 999px;
      background: var(--ok);
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.15rem 1.25rem;
      margin-bottom: 1.25rem;
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1rem 1.5rem;
    }
    @media (max-width: 560px) {
      .grid { grid-template-columns: 1fr; }
      header { flex-direction: column; gap: 0.65rem; }
    }
    .field-label {
      font-size: 0.75rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--subtle);
      margin-bottom: 0.2rem;
    }
    .field-val {
      font-family: var(--mono);
      font-size: 0.86rem;
      word-break: break-all;
    }
    .section-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin: 1.75rem 0 0.65rem;
    }
    h2 {
      font-size: 0.95rem;
      font-weight: 600;
      letter-spacing: -0.01em;
      margin: 0;
    }
    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 0.35rem;
      margin-bottom: 0.75rem;
    }
    .tab {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--muted);
      font-family: var(--sans);
      font-size: 0.82rem;
      font-weight: 500;
      padding: 0.38rem 0.75rem;
      border-radius: 8px;
      cursor: pointer;
      transition: background 120ms ease, color 120ms ease, border-color 120ms ease;
    }
    .tab:hover {
      border-color: var(--border-strong);
      color: var(--text);
    }
    .tab[aria-selected="true"] {
      background: var(--accent);
      color: var(--accent-fg);
      border-color: var(--accent);
    }
    .code-wrap {
      position: relative;
    }
    pre {
      margin: 0;
      padding: 1rem 4.75rem 1rem 1rem;
      background: var(--surface-subtle);
      border: 1px solid var(--border);
      border-radius: 10px;
      font-family: var(--mono);
      font-size: 0.8rem;
      line-height: 1.55;
      overflow-x: auto;
      white-space: pre;
    }
    .copy-btn {
      position: absolute;
      top: 0.6rem;
      right: 0.6rem;
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-family: var(--sans);
      font-size: 0.76rem;
      font-weight: 500;
      padding: 0.28rem 0.62rem;
      border-radius: 6px;
      cursor: pointer;
    }
    .copy-btn:hover { border-color: var(--border-strong); }
    .tools {
      display: grid;
      grid-template-columns: 1fr;
      gap: 0.6rem;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .tools li {
      display: grid;
      grid-template-columns: 152px 1fr;
      align-items: baseline;
      gap: 0.75rem;
      font-size: 0.86rem;
      color: var(--muted);
    }
    @media (max-width: 520px) {
      .tools li {
        grid-template-columns: 1fr;
        gap: 0.2rem;
      }
    }
    .tools code {
      font-family: var(--mono);
      font-size: 0.82rem;
      color: var(--text);
      background: var(--surface-subtle);
      padding: 0.16rem 0.45rem;
      border-radius: 5px;
      justify-self: start;
    }
    footer {
      margin-top: 2rem;
      font-size: 0.8rem;
      color: var(--subtle);
      display: flex;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 0.5rem;
    }
    a { color: var(--muted); text-decoration: none; }
    a:hover { color: var(--text); text-decoration: underline; }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <h1>Dialtone</h1>
        <p class="subtitle">Remote Phone Calling MCP. Your own agent stays on the line.</p>
      </div>
      <div class="pill" role="status"><span class="dot"></span>Online &middot; v${version}</div>
    </header>

    <section class="card" aria-label="Server status">
      <div class="grid">
        <div>
          <div class="field-label">MCP Endpoint</div>
          <div class="field-val" id="mcp-url">${mcpUrl}</div>
        </div>
        <div>
          <div class="field-label">Carrier</div>
          <div class="field-val">${carrier}</div>
        </div>
        <div>
          <div class="field-label">Verified Caller ID</div>
          <div class="field-val">${callerId}</div>
        </div>
        <div>
          <div class="field-label">Authentication</div>
          <div class="field-val">Authorization: Bearer &lt;token&gt;</div>
        </div>
      </div>
    </section>

    <div class="section-head">
      <h2>Connect your agent</h2>
    </div>
    <div class="tabs" role="tablist" aria-label="MCP client">
      <button class="tab" role="tab" aria-selected="true" data-client="claude">Claude Code</button>
      <button class="tab" role="tab" aria-selected="false" data-client="codex">Codex CLI</button>
      <button class="tab" role="tab" aria-selected="false" data-client="antigravity">Antigravity</button>
      <button class="tab" role="tab" aria-selected="false" data-client="t3">T3 Code</button>
    </div>
    <div class="code-wrap">
      <pre id="snippet"></pre>
      <button class="copy-btn" id="copy-btn" type="button">Copy</button>
    </div>

    <div class="section-head">
      <h2>Exposed tools (7)</h2>
    </div>
    <section class="card" aria-label="MCP tools">
      <ul class="tools">
        <li><code>dial</code><span>Place outbound call with optional pickup greeting</span></li>
        <li><code>speak</code><span>Fast TTS with instant barge-in and reply wait</span></li>
        <li><code>listen</code><span>Turn capture or silent hold-music wait</span></li>
        <li><code>press_keys</code><span>DTMF tones for IVR phone trees</span></li>
        <li><code>handoff_to_user</code><span>Bridge your cell into a conference room</span></li>
        <li><code>reclaim_call</code><span>Take direct voice and DTMF control back</span></li>
        <li><code>hangup</code><span>Optional farewell and clean disconnect</span></li>
      </ul>
    </section>

    <footer>
      <span>Stateless Streamable HTTP MCP</span>
      <a href="/health">/health</a>
    </footer>
  </main>

  <script>
    (function () {
      var snippets = ${safeSnippetsJson};

      var pre = document.getElementById("snippet");
      var copyBtn = document.getElementById("copy-btn");
      var tabs = document.querySelectorAll(".tab");
      var current = "claude";

      function render() {
        pre.textContent = snippets[current];
      }

      tabs.forEach(function (tab) {
        tab.addEventListener("click", function () {
          current = tab.getAttribute("data-client");
          tabs.forEach(function (t) {
            t.setAttribute("aria-selected", t === tab ? "true" : "false");
          });
          render();
        });
      });

      copyBtn.addEventListener("click", function () {
        var text = pre.textContent || "";
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(
            function () {
              copyBtn.textContent = "Copied";
              setTimeout(function () { copyBtn.textContent = "Copy"; }, 1400);
            },
            function () {
              copyBtn.textContent = "Select & copy";
              setTimeout(function () { copyBtn.textContent = "Copy"; }, 1800);
            }
          );
        }
      });

      render();
    })();
  </script>
</body>
</html>`;
}

export function renderSetupRequiredPage(errorMessage: string): string {
  const safeError = escapeHtml(errorMessage);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Dialtone Setup Required</title>
  <style>
    :root { color-scheme: light dark; }
    body { font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; max-width: 640px; margin: 3.5rem auto; padding: 0 1.25rem; line-height: 1.6; }
    h1 { font-size: 1.4rem; margin: 0 0 0.5rem; }
    p { opacity: 0.82; }
    pre { padding: 0.9rem 1rem; border-radius: 10px; border: 1px solid rgba(127,127,127,0.3); overflow-x: auto; font-size: 0.84rem; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  </style>
</head>
<body>
  <h1>Dialtone is deployed, but secrets are not configured yet</h1>
  <p>${safeError}</p>
  <p>Run setup locally and upload your secrets to Cloudflare Workers:</p>
  <pre><code>npm run setup
npx --yes wrangler@4 secret bulk .env
npm run doctor</code></pre>
</body>
</html>`;
}

export function maskPhoneNumber(e164: string): string {
  if (e164.length <= 5) return "****";
  return `${e164.slice(0, 2)}${"*".repeat(Math.max(4, e164.length - 6))}${e164.slice(-4)}`;
}
