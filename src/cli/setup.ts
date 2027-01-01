#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { parseArgs } from "node:util";
import {
  confirmTelnyxNumberVerification,
  requestTelnyxNumberVerification,
} from "../carriers/telnyx.js";
import { requestTwilioCallerIdVerification } from "../carriers/twilio.js";
import { normalizeE164, parseConfig } from "../config.js";
import { generateRandomToken, toBase64 } from "../security/auth.js";

const FETCH_TIMEOUT_MS = 10_000;

function loadLocalEnv(): void {
  for (const filename of [".env", ".dev.vars"]) {
    const envFile = path.resolve(process.cwd(), filename);
    if (fs.existsSync(envFile) && typeof process.loadEnvFile === "function") {
      try {
        process.loadEnvFile(envFile);
      } catch {
        // Ignore malformed local env file during setup
      }
    }
  }
}

function readExistingEnvMap(filePath: string): Record<string, string> {
  if (!fs.existsSync(filePath)) return {};
  const out: Record<string, string> = {};
  const content = fs.readFileSync(filePath, "utf8");
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return out;
}

function isPlaceholder(val: string | undefined): boolean {
  if (!val || !val.trim()) return true;
  const lower = val.trim().toLowerCase();
  return (
    lower.startsWith("replace-with-") ||
    lower.startsWith("<") ||
    lower === "acxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx" ||
    lower === "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
  );
}

function createSafePrompter() {
  const rl = readline.createInterface({ input, output });
  let closed = false;
  rl.on("close", () => {
    closed = true;
  });

  async function ask(prompt: string): Promise<string> {
    if (closed || input.readableEnded) {
      throw new Error(
        "Stdin closed before setup completed. Use `operator setup --init` or `--from-env` for non-interactive setup."
      );
    }
    const ac = new AbortController();
    const onClose = (): void => {
      ac.abort();
    };
    rl.once("close", onClose);
    try {
      const answer = await rl.question(prompt, { signal: ac.signal });
      return answer;
    } catch {
      throw new Error(
        "Stdin closed before setup completed. Use `operator setup --init` or `--from-env` for non-interactive setup."
      );
    } finally {
      rl.off("close", onClose);
    }
  }

  return {
    ask,
    close: () => rl.close(),
  };
}

function printHelp(): void {
  console.log(`Operator MCP CLI

Usage:
  operator setup [options]               Interactive or non-interactive setup (writes .env and .dev.vars)
  operator verify-number [phone] [opts]  Verify your personal phone number as outbound Caller ID
  operator doctor [options]              Validate config, carrier Caller ID, Deepgram, and MCP endpoint
  operator snippets [BASE_URL] [TOKEN]   Print client connection snippets (Claude Code, Codex, Antigravity, Cursor, T3)
  operator <command> --help              Show help for a specific command
`);
}

function printSetupHelp(): void {
  console.log(`Usage: operator setup [options]

Options:
  --init                 Scaffold .env and .dev.vars with a generated MCP_AUTH_TOKEN and blank secret slots
  --from-env             Build .env and .dev.vars non-interactively from environment variables
  --non-interactive      Never prompt (alias for --from-env unless --init is set)
  --carrier <name>       Carrier: twilio (default) or telnyx
  --caller-id <e164>     Your verified personal phone number in E.164 format
  --user-phone <e164>    Your cell phone for call handoff (defaults to caller ID)
  --public-url <url>     Optional PUBLIC_BASE_URL (leave blank for Cloudflare Workers auto-detect)
  --force                Overwrite existing .env / .dev.vars without prompting
  --rotate-token         Generate a new MCP_AUTH_TOKEN even if one already exists
  --json                 Output machine-readable JSON (never prints secrets)
  -h, --help             Show this help message
`);
}

function printVerifyHelp(): void {
  console.log(`Usage: operator verify-number [+1XXXXXXXXXX] [options]

Options:
  --delay <0-60>         Seconds to delay Twilio's verification call (lets an agent show the code first)
  --code <digits>        Confirm a Telnyx verification code without starting a new call
  --non-interactive      Never prompt for missing inputs
  --json                 Output machine-readable JSON
  -h, --help             Show this help message
`);
}

function printDoctorHelp(): void {
  console.log(`Usage: operator doctor [options]

Options:
  --stage <mode>         Check scope: local, deployed, or all (default: all)
  --url <https://...>    Deployed Operator base URL (overrides PUBLIC_BASE_URL / OPERATOR_URL)
  --json                 Output structured JSON checks
  -h, --help             Show this help message
`);
}

function printSnippetsHelp(): void {
  console.log(`Usage: operator snippets [BASE_URL] [TOKEN] [options]

Options:
  --show-token           Include MCP_AUTH_TOKEN from .env instead of masking it
  --json                 Output structured JSON snippets
  -h, --help             Show this help message
`);
}

function buildClientSnippets(mcpUrl: string, token: string) {
  return {
    claude: `claude mcp add --scope user --transport http operator ${mcpUrl} --header "Authorization: Bearer ${token}"`,
    codex: `codex mcp add operator --url ${mcpUrl} --bearer-token-env-var MCP_AUTH_TOKEN`,
    antigravity: JSON.stringify(
      {
        mcpServers: {
          operator: {
            serverUrl: mcpUrl,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2
    ),
    cursor: JSON.stringify(
      {
        mcpServers: {
          operator: {
            url: mcpUrl,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2
    ),
    t3: `URL: ${mcpUrl}\nHeader: Authorization: Bearer ${token}`,
  };
}

function printClientSnippets(mcpUrl: string, token: string, asJson = false): void {
  const snippets = buildClientSnippets(mcpUrl, token);
  if (asJson) {
    console.log(JSON.stringify({ mcpUrl, snippets }, null, 2));
    return;
  }

  console.log("\n--- Connect your agent ---\n");
  console.log("Claude Code:");
  console.log(`  ${snippets.claude}\n`);

  console.log("Codex CLI:");
  console.log(`  ${snippets.codex}\n`);

  console.log("Antigravity (mcp_config.json):");
  console.log(snippets.antigravity);
  console.log("");

  console.log("Cursor (mcp.json):");
  console.log(snippets.cursor);
  console.log("");

  console.log("T3 Code:");
  console.log(`  ${snippets.t3.replace("\n", "\n  ")}\n`);
}

async function runSetup(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      init: { type: "boolean", default: false },
      "from-env": { type: "boolean", default: false },
      "non-interactive": { type: "boolean", default: false },
      carrier: { type: "string" },
      "caller-id": { type: "string" },
      "user-phone": { type: "string" },
      "public-url": { type: "string" },
      force: { type: "boolean", default: false },
      "rotate-token": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    printSetupHelp();
    return;
  }

  const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
  const envPath = path.resolve(process.cwd(), ".env");
  const existing = {
    ...readExistingEnvMap(devVarsPath),
    ...readExistingEnvMap(envPath),
  };

  const existingToken = !isPlaceholder(existing.MCP_AUTH_TOKEN)
    ? existing.MCP_AUTH_TOKEN
    : !isPlaceholder(process.env.MCP_AUTH_TOKEN)
      ? process.env.MCP_AUTH_TOKEN
      : undefined;

  const token = values["rotate-token"] || !existingToken ? generateRandomToken(32) : existingToken;
  const tokenPreserved = Boolean(existingToken && !values["rotate-token"]);

  // Non-interactive scaffolding mode: writes template with generated token + blank secret slots
  if (values.init) {
    const carrier = (values.carrier ?? existing.CARRIER ?? "twilio").toLowerCase() === "telnyx"
      ? "telnyx"
      : "twilio";
    const callerId = values["caller-id"]
      ? normalizeE164(values["caller-id"])
      : existing.CALLER_ID && !isPlaceholder(existing.CALLER_ID)
        ? normalizeE164(existing.CALLER_ID)
        : "";
    const userPhone = values["user-phone"]
      ? normalizeE164(values["user-phone"])
      : existing.USER_PHONE_NUMBER && !isPlaceholder(existing.USER_PHONE_NUMBER)
        ? normalizeE164(existing.USER_PHONE_NUMBER)
        : callerId;

    const lines: string[] = [
      `CARRIER=${carrier}`,
      `CALLER_ID=${callerId}`,
      `USER_PHONE_NUMBER=${userPhone}`,
    ];
    const missingSecrets: string[] = [];
    if (!callerId) missingSecrets.push("CALLER_ID");

    if (carrier === "twilio") {
      const sid = existing.TWILIO_ACCOUNT_SID ?? "";
      const auth = existing.TWILIO_AUTH_TOKEN ?? "";
      lines.push(`TWILIO_ACCOUNT_SID=${sid}`);
      lines.push(`TWILIO_AUTH_TOKEN=${auth}`);
      if (!sid) missingSecrets.push("TWILIO_ACCOUNT_SID");
      if (!auth) missingSecrets.push("TWILIO_AUTH_TOKEN");
    } else {
      const apiKey = existing.TELNYX_API_KEY ?? "";
      const connId = existing.TELNYX_CONNECTION_ID ?? "";
      const pubKey = existing.TELNYX_PUBLIC_KEY ?? "";
      lines.push(`TELNYX_API_KEY=${apiKey}`);
      lines.push(`TELNYX_CONNECTION_ID=${connId}`);
      lines.push(`TELNYX_PUBLIC_KEY=${pubKey}`);
      if (!apiKey) missingSecrets.push("TELNYX_API_KEY");
      if (!connId) missingSecrets.push("TELNYX_CONNECTION_ID");
      if (!pubKey) missingSecrets.push("TELNYX_PUBLIC_KEY");
    }

    const dgKey = existing.DEEPGRAM_API_KEY ?? "";
    lines.push(`DEEPGRAM_API_KEY=${dgKey}`);
    if (!dgKey) missingSecrets.push("DEEPGRAM_API_KEY");

    if (values["public-url"]?.trim()) {
      lines.push(`PUBLIC_BASE_URL=${values["public-url"].trim().replace(/\/+$/, "")}`);
    }
    lines.push(`MCP_AUTH_TOKEN=${token}`);
    lines.push(`TTS_VOICE=${existing.TTS_VOICE || "aura-2-thalia-en"}`);
    lines.push(`ALLOWED_COUNTRIES=${existing.ALLOWED_COUNTRIES || "US,CA"}`);
    lines.push(`VERIFY_WEBHOOK_SIGNATURES=${existing.VERIFY_WEBHOOK_SIGNATURES || "true"}`);

    const initWrittenKeys = new Set(lines.map((l) => l.slice(0, l.indexOf("="))));
    for (const [k, v] of Object.entries(existing)) {
      if (!initWrittenKeys.has(k) && v !== "") {
        lines.push(`${k}=${v}`);
      }
    }

    const envContent = `${lines.join("\n")}\n`;
    fs.writeFileSync(devVarsPath, envContent, { mode: 0o600 });
    fs.writeFileSync(envPath, envContent, { mode: 0o600 });

    if (values.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "init",
            carrier,
            callerId: callerId || null,
            tokenPreserved,
            files: [envPath, devVarsPath],
            missingSecrets,
          },
          null,
          2
        )
      );
      return;
    }

    console.log(`Initialized ${envPath} and ${devVarsPath} (gitignored).`);
    if (missingSecrets.length > 0) {
      console.log(`Fill in these blank values in .env (and .dev.vars): ${missingSecrets.join(", ")}`);
    }
    return;
  }

  // Non-interactive env-driven mode
  if (values["from-env"] || values["non-interactive"]) {
    loadLocalEnv();
    const envSource = { ...existing, ...process.env } as Record<string, string | undefined>;
    const carrierRaw = (values.carrier ?? envSource.CARRIER ?? "twilio").trim().toLowerCase();
    const carrier = carrierRaw === "telnyx" ? "telnyx" : "twilio";

    const missing: string[] = [];
    const callerIdRaw = (values["caller-id"] ?? envSource.CALLER_ID ?? "").trim();
    if (!callerIdRaw) missing.push("CALLER_ID");

    if (carrier === "twilio") {
      if (!envSource.TWILIO_ACCOUNT_SID?.trim()) missing.push("TWILIO_ACCOUNT_SID");
      if (!envSource.TWILIO_AUTH_TOKEN?.trim()) missing.push("TWILIO_AUTH_TOKEN");
    } else {
      if (!envSource.TELNYX_API_KEY?.trim()) missing.push("TELNYX_API_KEY");
      if (!envSource.TELNYX_CONNECTION_ID?.trim()) missing.push("TELNYX_CONNECTION_ID");
      if (!envSource.TELNYX_PUBLIC_KEY?.trim()) missing.push("TELNYX_PUBLIC_KEY");
    }
    if (!envSource.DEEPGRAM_API_KEY?.trim()) missing.push("DEEPGRAM_API_KEY");

    if (missing.length > 0) {
      if (values.json) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: `Missing required environment variables: ${missing.join(", ")}`,
              missing,
            },
            null,
            2
          )
        );
      } else {
        console.error(
          `Missing required values for non-interactive setup: ${missing.join(", ")}. Run \`operator setup --init\` to scaffold .env first.`
        );
      }
      process.exitCode = 2;
      return;
    }

    const callerId = normalizeE164(callerIdRaw);
    const userPhoneRaw = (values["user-phone"] ?? envSource.USER_PHONE_NUMBER ?? "").trim();
    const userPhone = userPhoneRaw ? normalizeE164(userPhoneRaw) : callerId;
    const publicUrl = (values["public-url"] ?? envSource.PUBLIC_BASE_URL ?? "")
      .trim()
      .replace(/\/+$/, "");

    const lines: string[] = [
      `CARRIER=${carrier}`,
      `CALLER_ID=${callerId}`,
      `USER_PHONE_NUMBER=${userPhone}`,
    ];
    if (carrier === "twilio") {
      lines.push(`TWILIO_ACCOUNT_SID=${envSource.TWILIO_ACCOUNT_SID!.trim()}`);
      lines.push(`TWILIO_AUTH_TOKEN=${envSource.TWILIO_AUTH_TOKEN!.trim()}`);
    } else {
      lines.push(`TELNYX_API_KEY=${envSource.TELNYX_API_KEY!.trim()}`);
      lines.push(`TELNYX_CONNECTION_ID=${envSource.TELNYX_CONNECTION_ID!.trim()}`);
      lines.push(`TELNYX_PUBLIC_KEY=${envSource.TELNYX_PUBLIC_KEY!.trim()}`);
    }
    lines.push(`DEEPGRAM_API_KEY=${envSource.DEEPGRAM_API_KEY!.trim()}`);
    if (publicUrl) lines.push(`PUBLIC_BASE_URL=${publicUrl}`);
    lines.push(`MCP_AUTH_TOKEN=${token}`);
    lines.push(`TTS_VOICE=${envSource.TTS_VOICE?.trim() || "aura-2-thalia-en"}`);
    lines.push(`ALLOWED_COUNTRIES=${envSource.ALLOWED_COUNTRIES?.trim() || "US,CA"}`);
    lines.push(`VERIFY_WEBHOOK_SIGNATURES=${envSource.VERIFY_WEBHOOK_SIGNATURES?.trim() || "true"}`);

    const envWrittenKeys = new Set(lines.map((l) => l.slice(0, l.indexOf("="))));
    for (const [k, v] of Object.entries(existing)) {
      if (!envWrittenKeys.has(k) && v !== "") {
        lines.push(`${k}=${v}`);
      }
    }

    const envContent = `${lines.join("\n")}\n`;
    fs.writeFileSync(devVarsPath, envContent, { mode: 0o600 });
    fs.writeFileSync(envPath, envContent, { mode: 0o600 });

    if (values.json) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            mode: "from-env",
            carrier,
            callerId,
            tokenPreserved,
            files: [envPath, devVarsPath],
          },
          null,
          2
        )
      );
      return;
    }

    console.log(`Wrote local secrets to ${devVarsPath} and ${envPath} (gitignored).`);
    return;
  }

  // Interactive wizard
  const prompter = createSafePrompter();
  try {
    console.log("Operator MCP Setup\n");

    if (!values.force && (fs.existsSync(envPath) || fs.existsSync(devVarsPath))) {
      const overwrite = (
        await prompter.ask("Existing .env or .dev.vars detected. Overwrite? [y/N]: ")
      )
        .trim()
        .toLowerCase();
      if (overwrite !== "y" && overwrite !== "yes") {
        console.log("Setup canceled without modifying existing files.");
        return;
      }
    }

    const carrierAns = (
      await prompter.ask("Carrier [twilio/telnyx] (default: twilio): ")
    )
      .trim()
      .toLowerCase();
    const carrier = carrierAns === "telnyx" ? "telnyx" : "twilio";

    const callerIdRaw = await prompter.ask(
      "Your verified personal phone number (E.164, e.g. +14155551234): "
    );
    const callerId = normalizeE164(callerIdRaw);

    const userPhoneRaw = (
      await prompter.ask(`Cell phone for call handoff (Enter to use ${callerId}): `)
    ).trim();
    const userPhone = userPhoneRaw ? normalizeE164(userPhoneRaw) : callerId;

    const lines: string[] = [
      `CARRIER=${carrier}`,
      `CALLER_ID=${callerId}`,
      `USER_PHONE_NUMBER=${userPhone}`,
    ];

    if (carrier === "twilio") {
      const sid = (await prompter.ask("TWILIO_ACCOUNT_SID: ")).trim();
      const auth = (await prompter.ask("TWILIO_AUTH_TOKEN: ")).trim();
      lines.push(`TWILIO_ACCOUNT_SID=${sid}`);
      lines.push(`TWILIO_AUTH_TOKEN=${auth}`);
    } else {
      const apiKey = (await prompter.ask("TELNYX_API_KEY: ")).trim();
      const connId = (await prompter.ask("TELNYX_CONNECTION_ID: ")).trim();
      const pubKey = (
        await prompter.ask("TELNYX_PUBLIC_KEY (required Ed25519 webhook public key): ")
      ).trim();
      lines.push(`TELNYX_API_KEY=${apiKey}`);
      lines.push(`TELNYX_CONNECTION_ID=${connId}`);
      if (pubKey) lines.push(`TELNYX_PUBLIC_KEY=${pubKey}`);
    }

    const deepgramKey = (
      await prompter.ask("DEEPGRAM_API_KEY (Nova-3 STT + Aura-2 TTS): ")
    ).trim();
    lines.push(`DEEPGRAM_API_KEY=${deepgramKey}`);

    const publicUrl = (
      await prompter.ask(
        "Public URL once deployed (Enter to auto-detect on Cloudflare Workers): "
      )
    )
      .trim()
      .replace(/\/+$/, "");
    if (publicUrl) {
      lines.push(`PUBLIC_BASE_URL=${publicUrl}`);
    }

    lines.push(`MCP_AUTH_TOKEN=${token}`);
    lines.push("TTS_VOICE=aura-2-thalia-en");
    lines.push("ALLOWED_COUNTRIES=US,CA");
    lines.push("VERIFY_WEBHOOK_SIGNATURES=true");

    const envContent = `${lines.join("\n")}\n`;
    fs.writeFileSync(devVarsPath, envContent, { mode: 0o600 });
    fs.writeFileSync(envPath, envContent, { mode: 0o600 });

    console.log(`\nWrote local secrets to ${devVarsPath} and ${envPath} (gitignored).`);
    console.log("\nDeploy to Cloudflare Workers (free tier):");
    console.log("  npm run deploy");
    console.log("  npm run secrets:push");
    console.log("  npm run doctor");

    const finalUrl = `${publicUrl || "https://operator.<your-subdomain>.workers.dev"}/mcp`;
    printClientSnippets(finalUrl, "<MCP_AUTH_TOKEN>");
  } finally {
    prompter.close();
  }
}

async function runVerifyNumber(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      delay: { type: "string" },
      code: { type: "string" },
      "non-interactive": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    printVerifyHelp();
    return;
  }

  loadLocalEnv();
  const carrier = (process.env.CARRIER ?? "twilio").toLowerCase();
  const nonInteractive = Boolean(values["non-interactive"]);
  const rawPhone = positionals[0] ?? process.env.CALLER_ID?.trim();

  let phoneInput = rawPhone;
  const prompterBox: { current: ReturnType<typeof createSafePrompter> | null } = { current: null };
  const ask = async (prompt: string): Promise<string> => {
    if (nonInteractive) {
      throw new Error(`Missing required input in --non-interactive mode (${prompt.trim()}).`);
    }
    prompterBox.current ??= createSafePrompter();
    return prompterBox.current.ask(prompt);
  };

  try {
    if (!phoneInput) {
      phoneInput = await ask("Phone number to verify as Caller ID (E.164): ");
    }
    const phoneNumber = normalizeE164(phoneInput);

    if (carrier === "twilio") {
      const accountSid =
        process.env.TWILIO_ACCOUNT_SID?.trim() || (await ask("TWILIO_ACCOUNT_SID: ")).trim();
      const authToken =
        process.env.TWILIO_AUTH_TOKEN?.trim() || (await ask("TWILIO_AUTH_TOKEN: ")).trim();
      const callDelay =
        values.delay !== undefined ? Number.parseInt(values.delay, 10) : undefined;

      const res = await requestTwilioCallerIdVerification({
        accountSid,
        authToken,
        apiBaseUrl: process.env.TWILIO_API_BASE_URL?.trim() || undefined,
        phoneNumber,
        friendlyName: "Operator Verified Caller ID",
        ...(callDelay !== undefined && Number.isFinite(callDelay) ? { callDelay } : {}),
      });

      if (values.json) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              carrier: "twilio",
              phoneNumber: res.phoneNumber,
              alreadyVerified: Boolean(res.alreadyVerified),
              ...(res.validationCode ? { validationCode: res.validationCode } : {}),
              ...(res.callSid ? { callSid: res.callSid } : {}),
            },
            null,
            2
          )
        );
        return;
      }

      if (res.alreadyVerified) {
        console.log(`${res.phoneNumber} is already verified on Twilio.`);
        return;
      }

      console.log(`\nTwilio is calling ${res.phoneNumber} right now.`);
      console.log(`Enter this 6-digit validation code on your keypad: ${res.validationCode}`);
      console.log(`Call SID: ${res.callSid}`);
    } else {
      const apiKey =
        process.env.TELNYX_API_KEY?.trim() || (await ask("TELNYX_API_KEY: ")).trim();

      // Non-interactive confirmation of an already-received code
      if (values.code?.trim()) {
        await confirmTelnyxNumberVerification({
          apiKey,
          apiBaseUrl: process.env.TELNYX_API_BASE_URL?.trim() || undefined,
          phoneNumber,
          verificationCode: values.code.trim(),
        });
        if (values.json) {
          console.log(
            JSON.stringify({ ok: true, carrier: "telnyx", phoneNumber, verified: true }, null, 2)
          );
        } else {
          console.log(`Verified ${phoneNumber} on Telnyx.`);
        }
        return;
      }

      const res = await requestTelnyxNumberVerification({
        apiKey,
        apiBaseUrl: process.env.TELNYX_API_BASE_URL?.trim() || undefined,
        phoneNumber,
        method: "call",
      });

      if (nonInteractive) {
        if (values.json) {
          console.log(
            JSON.stringify(
              {
                ok: true,
                carrier: "telnyx",
                phoneNumber: res.phoneNumber,
                status: res.status,
                next: `operator verify-number ${phoneNumber} --code <CODE>`,
              },
              null,
              2
            )
          );
        } else {
          console.log(`Telnyx verification initiated for ${res.phoneNumber} (${res.status}).`);
          console.log(`Confirm with: npm run verify-number -- ${phoneNumber} --code <CODE>`);
        }
        return;
      }

      console.log(`\nTelnyx verification initiated for ${res.phoneNumber} (${res.method}).`);
      console.log(`Status: ${res.status}`);
      const code = (
        await ask("Enter the verification code you received (or Enter to finish later): ")
      ).trim();
      if (code) {
        await confirmTelnyxNumberVerification({
          apiKey,
          apiBaseUrl: process.env.TELNYX_API_BASE_URL?.trim() || undefined,
          phoneNumber,
          verificationCode: code,
        });
        console.log(`Verified ${phoneNumber} on Telnyx.`);
      }
    }
  } finally {
    prompterBox.current?.close();
  }
}

interface DoctorCheck {
  id: string;
  status: "ok" | "warn" | "fail";
  code?: string;
  message: string;
  fix?: string;
}

async function runDoctor(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      stage: { type: "string", default: "all" },
      url: { type: "string" },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    printDoctorHelp();
    return;
  }

  const stage = (values.stage ?? "all").toLowerCase();
  if (stage !== "local" && stage !== "deployed" && stage !== "all") {
    console.error(`Invalid --stage "${stage}". Use local, deployed, or all.`);
    process.exitCode = 2;
    return;
  }

  loadLocalEnv();
  const checks: DoctorCheck[] = [];
  let failures = 0;

  const record = (check: DoctorCheck): void => {
    checks.push(check);
    if (check.status === "fail") failures++;
    if (!values.json) {
      const tag = check.status === "ok" ? "[ok]  " : check.status === "warn" ? "[warn]" : "[fail]";
      console.log(`${tag} ${check.id}: ${check.message}`);
      if (check.fix && check.status !== "ok") {
        console.log(`       fix: ${check.fix}`);
      }
    }
  };

  const finish = (): void => {
    if (values.json) {
      console.log(JSON.stringify({ ok: failures === 0, stage, checks }, null, 2));
    }
    if (failures > 0) {
      process.exitCode = 1;
    }
  };

  let config;
  try {
    config = parseConfig(process.env);
    record({
      id: "config",
      status: "ok",
      message: `carrier=${config.carrier}, caller_id=${config.callerId}`,
    });
  } catch (err) {
    record({
      id: "config",
      status: "fail",
      code: "CONFIG_INVALID",
      message: err instanceof Error ? err.message : String(err),
      fix: "npm run setup",
    });
    finish();
    return;
  }

  // 1. Carrier credentials + Verified Caller ID check
  if (config.carrier === "twilio" && config.twilio) {
    const auth = `Basic ${toBase64(new TextEncoder().encode(`${config.twilio.accountSid}:${config.twilio.authToken}`))}`;
    const apiBase = config.twilio.apiBaseUrl;
    try {
      const accRes = await fetch(
        `${apiBase}/2010-04-01/Accounts/${encodeURIComponent(config.twilio.accountSid)}.json`,
        { headers: { Authorization: auth }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
      );
      if (!accRes.ok) {
        record({
          id: "twilio",
          status: "fail",
          code: "TWILIO_AUTH_FAILED",
          message: `Account check failed (HTTP ${accRes.status})`,
          fix: "Check TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env",
        });
      } else {
        const acc = (await accRes.json()) as { type?: string; status?: string };
        if (acc.type?.toLowerCase() === "trial") {
          record({
            id: "twilio",
            status: "fail",
            code: "TWILIO_TRIAL",
            message:
              "Twilio Trial accounts block Media Streams (<Stream>); upgrade to pay-as-you-go to use Operator",
            fix: "Upgrade your Twilio account to pay-as-you-go at https://console.twilio.com",
          });
        } else {
          record({
            id: "twilio",
            status: "ok",
            message: `Account active (${acc.type ?? "Full"})`,
          });
        }

        const [cidRes, numRes] = await Promise.all([
          fetch(
            `${apiBase}/2010-04-01/Accounts/${encodeURIComponent(config.twilio.accountSid)}/OutgoingCallerIds.json?PhoneNumber=${encodeURIComponent(config.callerId)}`,
            { headers: { Authorization: auth }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
          ),
          fetch(
            `${apiBase}/2010-04-01/Accounts/${encodeURIComponent(config.twilio.accountSid)}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(config.callerId)}`,
            { headers: { Authorization: auth }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) }
          ).catch(() => null),
        ]);

        if (!cidRes.ok) {
          record({
            id: "caller_id",
            status: "fail",
            code: "CALLER_ID_CHECK_FAILED",
            message: `Could not query Twilio OutgoingCallerIds (HTTP ${cidRes.status})`,
          });
        } else {
          const cidJson = (await cidRes.json()) as { outgoing_caller_ids?: unknown[] };
          const numJson =
            numRes && numRes.ok
              ? ((await numRes.json()) as { incoming_phone_numbers?: unknown[] })
              : { incoming_phone_numbers: [] };
          const verified =
            (cidJson.outgoing_caller_ids?.length ?? 0) > 0 ||
            (numJson.incoming_phone_numbers?.length ?? 0) > 0;
          if (verified) {
            record({
              id: "caller_id",
              status: "ok",
              message: `${config.callerId} is verified on Twilio`,
            });
          } else {
            record({
              id: "caller_id",
              status: "fail",
              code: "CALLER_ID_UNVERIFIED",
              message: `${config.callerId} is not verified on Twilio`,
              fix: `npm run verify-number -- ${config.callerId} --delay 20`,
            });
          }
        }
      }
    } catch (err) {
      record({
        id: "twilio",
        status: "fail",
        code: "TWILIO_NETWORK_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  } else if (config.carrier === "telnyx" && config.telnyx) {
    try {
      const vnRes = await fetch(
        `${config.telnyx.apiBaseUrl}/v2/verified_numbers/${encodeURIComponent(config.callerId)}`,
        {
          headers: { Authorization: `Bearer ${config.telnyx.apiKey}` },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        }
      );
      if (vnRes.ok) {
        record({
          id: "telnyx",
          status: "ok",
          message: "API key valid",
        });
        record({
          id: "caller_id",
          status: "ok",
          message: `${config.callerId} is verified on Telnyx`,
        });
      } else if (vnRes.status === 404) {
        record({
          id: "telnyx",
          status: "ok",
          message: "API key valid",
        });
        record({
          id: "caller_id",
          status: "fail",
          code: "CALLER_ID_UNVERIFIED",
          message: `${config.callerId} is not verified on Telnyx`,
          fix: `npm run verify-number -- ${config.callerId}`,
        });
      } else {
        record({
          id: "telnyx",
          status: "fail",
          code: "TELNYX_AUTH_FAILED",
          message: `API check failed (HTTP ${vnRes.status})`,
          fix: "Check TELNYX_API_KEY in .env",
        });
      }
    } catch (err) {
      record({
        id: "telnyx",
        status: "fail",
        code: "TELNYX_NETWORK_ERROR",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // 2. Deepgram API key check
  try {
    const dgOrigin = new URL(config.deepgramTtsUrl).origin;
    const dgRes = await fetch(`${dgOrigin}/v1/projects`, {
      headers: { Authorization: `Token ${config.deepgramApiKey}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (dgRes.ok) {
      record({
        id: "deepgram",
        status: "ok",
        message: "API key valid (Nova-3 STT + Aura-2 TTS)",
      });
    } else {
      record({
        id: "deepgram",
        status: "fail",
        code: "DEEPGRAM_AUTH_FAILED",
        message: `API key rejected (HTTP ${dgRes.status})`,
        fix: "Check DEEPGRAM_API_KEY in .env",
      });
    }
  } catch (err) {
    record({
      id: "deepgram",
      status: "fail",
      code: "DEEPGRAM_NETWORK_ERROR",
      message: err instanceof Error ? err.message : String(err),
    });
  }

  if (stage === "local") {
    finish();
    return;
  }

  // 3. Deployed endpoint + MCP handshake check
  const targetUrl = (
    values.url?.trim() ||
    process.env.OPERATOR_URL?.trim() ||
    process.env.PUBLIC_BASE_URL?.trim() ||
    config.publicBaseUrl
  ).replace(/\/+$/, "");

  const requireDeployed = stage === "deployed";
  try {
    const healthRes = await fetch(`${targetUrl}/health`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!healthRes.ok) {
      const bodyPreview = (await healthRes.text().catch(() => "")).slice(0, 200).trim();
      record({
        id: "endpoint",
        status: requireDeployed || healthRes.status >= 500 ? "fail" : "warn",
        code: healthRes.status >= 500 ? "WORKER_MISCONFIGURED" : "ENDPOINT_NOT_READY",
        message: `${targetUrl}/health returned HTTP ${healthRes.status}${bodyPreview ? ` (${bodyPreview})` : ""}`,
        fix:
          healthRes.status >= 500
            ? "npm run secrets:push"
            : "npm run deploy && npm run secrets:push",
      });
    } else {
      record({
        id: "endpoint",
        status: "ok",
        message: `${targetUrl}/health is reachable`,
      });
      const mcpRes = await fetch(`${targetUrl}/mcp`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${config.mcpAuthToken}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "operator-doctor", version: "0.1.0" },
          },
        }),
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (mcpRes.ok) {
        record({
          id: "mcp",
          status: "ok",
          message: "Bearer auth + MCP initialize succeeded",
        });
      } else {
        const isAuth = mcpRes.status === 401;
        record({
          id: "mcp",
          status: "fail",
          code: isAuth ? "TOKEN_MISMATCH" : "MCP_INIT_FAILED",
          message: `/mcp initialize failed (HTTP ${mcpRes.status})`,
          fix: isAuth
            ? "Local MCP_AUTH_TOKEN differs from deployed secret. Run: npm run secrets:push"
            : "Check Worker logs in Cloudflare dashboard",
        });
      }
    }
  } catch (err) {
    record({
      id: "endpoint",
      status: requireDeployed ? "fail" : "warn",
      code: "ENDPOINT_UNREACHABLE",
      message: `Could not reach ${targetUrl} (${err instanceof Error ? err.message : String(err)})`,
      fix: "npm run deploy && npm run doctor -- --stage deployed --url <YOUR_WORKER_URL>",
    });
  }

  finish();
}

function runSnippets(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      "show-token": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });

  if (values.help) {
    printSnippetsHelp();
    return;
  }

  loadLocalEnv();
  const base = (
    positionals[0] ??
    process.env.OPERATOR_URL ??
    process.env.PUBLIC_BASE_URL ??
    "https://operator.<your-subdomain>.workers.dev"
  ).replace(/\/+$/, "");

  const token =
    positionals[1] ??
    (values["show-token"] ? process.env.MCP_AUTH_TOKEN : undefined) ??
    "<MCP_AUTH_TOKEN>";

  printClientSnippets(`${base}/mcp`, token, Boolean(values.json));
}

async function main(): Promise<void> {
  const rawCmd = process.argv[2];
  if (rawCmd === "--help" || rawCmd === "-h" || rawCmd === "help") {
    printHelp();
    return;
  }
  const cmd = !rawCmd || rawCmd.startsWith("-") ? "setup" : rawCmd;
  const rest = !rawCmd || rawCmd.startsWith("-") ? process.argv.slice(2) : process.argv.slice(3);

  if (cmd === "verify-number") {
    await runVerifyNumber(rest);
    return;
  }
  if (cmd === "doctor") {
    await runDoctor(rest);
    return;
  }
  if (cmd === "snippets") {
    runSnippets(rest);
    return;
  }
  if (cmd === "setup") {
    await runSetup(rest);
    return;
  }
  console.error(`Unknown command: "${cmd}"\n`);
  printHelp();
  process.exitCode = 1;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
