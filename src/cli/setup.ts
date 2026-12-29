#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import {
  confirmTelnyxNumberVerification,
  requestTelnyxNumberVerification,
} from "../carriers/telnyx.js";
import { requestTwilioCallerIdVerification } from "../carriers/twilio.js";
import { normalizeE164, parseConfig } from "../config.js";
import { generateRandomToken, toBase64 } from "../security/auth.js";

function loadLocalEnv(): void {
  const envFile = path.resolve(process.cwd(), ".env");
  if (fs.existsSync(envFile) && typeof process.loadEnvFile === "function") {
    try {
      process.loadEnvFile(envFile);
    } catch {
      // Ignore malformed local .env during setup
    }
  }
}

function printHelp(): void {
  console.log(`Dialtone MCP CLI

Usage:
  dialtone setup                         Interactive setup wizard (writes .env and .dev.vars)
  dialtone verify-number [+1XXXXXXXXXX]  Verify your personal phone number as outbound Caller ID
  dialtone doctor                        Validate config, carrier Caller ID, Deepgram, and MCP endpoint
  dialtone snippets [BASE_URL] [TOKEN]   Print client connection snippets (Claude Code, Codex, Antigravity)
  dialtone --help                        Show this help message
`);
}

function printClientSnippets(mcpUrl: string, token: string): void {
  console.log("\n--- Connect your agent ---\n");

  console.log("Claude Code:");
  console.log(
    `  claude mcp add --transport http dialtone ${mcpUrl} --header "Authorization: Bearer ${token}"\n`
  );

  console.log("Codex CLI (~/.codex/config.toml):");
  console.log(`  [mcp_servers.dialtone]`);
  console.log(`  url = "${mcpUrl}"`);
  console.log(`  bearer_token_env_var = "DIALTONE_MCP_TOKEN"\n`);

  console.log("Antigravity / Cursor (mcp_config.json):");
  console.log(
    JSON.stringify(
      {
        mcpServers: {
          dialtone: {
            url: mcpUrl,
            headers: { Authorization: `Bearer ${token}` },
          },
        },
      },
      null,
      2
    )
  );
  console.log("");
}

async function runSetupWizard(): Promise<void> {
  const rl = readline.createInterface({ input, output });
  try {
    console.log("Dialtone MCP Setup\n");

    const devVarsPath = path.resolve(process.cwd(), ".dev.vars");
    const envPath = path.resolve(process.cwd(), ".env");
    if (fs.existsSync(envPath) || fs.existsSync(devVarsPath)) {
      const overwrite = (
        await rl.question("Existing .env or .dev.vars detected. Overwrite? [y/N]: ")
      )
        .trim()
        .toLowerCase();
      if (overwrite !== "y" && overwrite !== "yes") {
        console.log("Setup canceled without modifying existing files.");
        return;
      }
    }

    const carrierAns = (await rl.question("Carrier [twilio/telnyx] (default: twilio): "))
      .trim()
      .toLowerCase();
    const carrier = carrierAns === "telnyx" ? "telnyx" : "twilio";

    const callerIdRaw = await rl.question(
      "Your verified personal phone number (E.164, e.g. +14155551234): "
    );
    const callerId = normalizeE164(callerIdRaw);

    const userPhoneRaw = (
      await rl.question(`Cell phone for call handoff (Enter to use ${callerId}): `)
    ).trim();
    const userPhone = userPhoneRaw ? normalizeE164(userPhoneRaw) : callerId;

    const lines: string[] = [
      `CARRIER=${carrier}`,
      `CALLER_ID=${callerId}`,
      `USER_PHONE_NUMBER=${userPhone}`,
    ];

    if (carrier === "twilio") {
      const sid = (await rl.question("TWILIO_ACCOUNT_SID: ")).trim();
      const auth = (await rl.question("TWILIO_AUTH_TOKEN: ")).trim();
      lines.push(`TWILIO_ACCOUNT_SID=${sid}`);
      lines.push(`TWILIO_AUTH_TOKEN=${auth}`);
    } else {
      const apiKey = (await rl.question("TELNYX_API_KEY: ")).trim();
      const connId = (await rl.question("TELNYX_CONNECTION_ID: ")).trim();
      const pubKey = (
        await rl.question("TELNYX_PUBLIC_KEY (required Ed25519 webhook public key): ")
      ).trim();
      lines.push(`TELNYX_API_KEY=${apiKey}`);
      lines.push(`TELNYX_CONNECTION_ID=${connId}`);
      if (pubKey) lines.push(`TELNYX_PUBLIC_KEY=${pubKey}`);
    }

    const deepgramKey = (await rl.question("DEEPGRAM_API_KEY (Nova-3 STT + Aura-2 TTS): ")).trim();
    lines.push(`DEEPGRAM_API_KEY=${deepgramKey}`);

    const publicUrl = (
      await rl.question("Public URL once deployed (e.g. https://dialtone.<you>.workers.dev): ")
    )
      .trim()
      .replace(/\/+$/, "");
    if (publicUrl) {
      lines.push(`PUBLIC_BASE_URL=${publicUrl}`);
    }

    const token = generateRandomToken(32);
    lines.push(`MCP_AUTH_TOKEN=${token}`);
    lines.push("TTS_VOICE=aura-2-thalia-en");
    lines.push("ALLOWED_COUNTRIES=US,CA");
    lines.push("VERIFY_WEBHOOK_SIGNATURES=true");

    const envContent = `${lines.join("\n")}\n`;
    fs.writeFileSync(devVarsPath, envContent, { mode: 0o600 });
    fs.writeFileSync(envPath, envContent, { mode: 0o600 });

    console.log(`\nWrote local secrets to ${devVarsPath} and ${envPath} (gitignored).`);
    console.log("\nDeploy to Cloudflare Workers (free tier):");
    console.log("  npx wrangler secret bulk .dev.vars");
    console.log("  npm run deploy");

    const finalUrl = `${publicUrl || "https://dialtone.<your-subdomain>.workers.dev"}/mcp`;
    printClientSnippets(finalUrl, token);
  } finally {
    rl.close();
  }
}

async function runVerifyNumber(rawPhone?: string): Promise<void> {
  loadLocalEnv();
  const rl = readline.createInterface({ input, output });
  try {
    const carrier = (process.env.CARRIER ?? "twilio").toLowerCase();
    const phoneInput =
      rawPhone ?? (await rl.question("Phone number to verify as Caller ID (E.164): "));
    const phoneNumber = normalizeE164(phoneInput);

    if (carrier === "twilio") {
      const accountSid =
        process.env.TWILIO_ACCOUNT_SID ?? (await rl.question("TWILIO_ACCOUNT_SID: ")).trim();
      const authToken =
        process.env.TWILIO_AUTH_TOKEN ?? (await rl.question("TWILIO_AUTH_TOKEN: ")).trim();

      const res = await requestTwilioCallerIdVerification({
        accountSid,
        authToken,
        apiBaseUrl: process.env.TWILIO_API_BASE_URL?.trim() || undefined,
        phoneNumber,
        friendlyName: "Dialtone Verified Caller ID",
      });
      console.log(`\nTwilio is calling ${res.phoneNumber} right now.`);
      console.log(`Enter this 6-digit validation code on your keypad: ${res.validationCode}`);
      console.log(`Call SID: ${res.callSid}`);
    } else {
      const apiKey = process.env.TELNYX_API_KEY ?? (await rl.question("TELNYX_API_KEY: ")).trim();
      const res = await requestTelnyxNumberVerification({
        apiKey,
        apiBaseUrl: process.env.TELNYX_API_BASE_URL?.trim() || undefined,
        phoneNumber,
        method: "call",
      });
      console.log(`\nTelnyx verification initiated for ${res.phoneNumber} (${res.method}).`);
      console.log(`Status: ${res.status}`);
      const code = (
        await rl.question("Enter the verification code you received (or Enter to finish later): ")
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
    rl.close();
  }
}

async function runDoctor(): Promise<void> {
  loadLocalEnv();
  let failures = 0;
  const pass = (label: string, detail: string) => console.log(`[ok]   ${label}: ${detail}`);
  const warn = (label: string, detail: string) => console.log(`[warn] ${label}: ${detail}`);
  const fail = (label: string, detail: string) => {
    failures++;
    console.log(`[fail] ${label}: ${detail}`);
  };

  let config;
  try {
    config = parseConfig(process.env);
    pass("config", `carrier=${config.carrier}, caller_id=${config.callerId}`);
  } catch (err) {
    fail("config", err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
    return;
  }

  // 1. Carrier credentials + Verified Caller ID check
  if (config.carrier === "twilio" && config.twilio) {
    const auth = `Basic ${toBase64(new TextEncoder().encode(`${config.twilio.accountSid}:${config.twilio.authToken}`))}`;
    const apiBase = config.twilio.apiBaseUrl;
    try {
      const accRes = await fetch(
        `${apiBase}/2010-04-01/Accounts/${encodeURIComponent(config.twilio.accountSid)}.json`,
        { headers: { Authorization: auth } }
      );
      if (!accRes.ok) {
        fail("twilio", `Account check failed (HTTP ${accRes.status})`);
      } else {
        const acc = (await accRes.json()) as { type?: string; status?: string };
        if (acc.type?.toLowerCase() === "trial") {
          warn("twilio", "Account is on Trial (upgrade to pay-as-you-go to call unverified numbers)");
        } else {
          pass("twilio", `Account active (${acc.type ?? "Full"})`);
        }

        const cidRes = await fetch(
          `${apiBase}/2010-04-01/Accounts/${encodeURIComponent(config.twilio.accountSid)}/OutgoingCallerIds.json?PhoneNumber=${encodeURIComponent(config.callerId)}`,
          { headers: { Authorization: auth } }
        );
        if (cidRes.ok) {
          const cidJson = (await cidRes.json()) as { outgoing_caller_ids?: unknown[] };
          if ((cidJson.outgoing_caller_ids?.length ?? 0) > 0) {
            pass("caller_id", `${config.callerId} is verified on Twilio`);
          } else {
            fail(
              "caller_id",
              `${config.callerId} is not verified on Twilio. Run: npm run verify-number -- ${config.callerId}`
            );
          }
        }
      }
    } catch (err) {
      fail("twilio", err instanceof Error ? err.message : String(err));
    }
  } else if (config.carrier === "telnyx" && config.telnyx) {
    try {
      const vnRes = await fetch(
        `${config.telnyx.apiBaseUrl}/v2/verified_numbers/${encodeURIComponent(config.callerId)}`,
        { headers: { Authorization: `Bearer ${config.telnyx.apiKey}` } }
      );
      if (vnRes.ok) {
        pass("telnyx", `${config.callerId} is verified on Telnyx`);
      } else if (vnRes.status === 404) {
        fail(
          "telnyx",
          `${config.callerId} is not verified on Telnyx. Run: npm run verify-number -- ${config.callerId}`
        );
      } else {
        fail("telnyx", `API check failed (HTTP ${vnRes.status})`);
      }
    } catch (err) {
      fail("telnyx", err instanceof Error ? err.message : String(err));
    }
  }

  // 2. Deepgram API key check
  try {
    const dgOrigin = new URL(config.deepgramTtsUrl).origin;
    const dgRes = await fetch(`${dgOrigin}/v1/projects`, {
      headers: { Authorization: `Token ${config.deepgramApiKey}` },
    });
    if (dgRes.ok) {
      pass("deepgram", "API key valid (Nova-3 STT + Aura-2 TTS)");
    } else {
      fail("deepgram", `API key rejected (HTTP ${dgRes.status})`);
    }
  } catch (err) {
    fail("deepgram", err instanceof Error ? err.message : String(err));
  }

  // 3. Deployed endpoint + MCP handshake check
  try {
    const healthRes = await fetch(`${config.publicBaseUrl}/health`);
    if (!healthRes.ok) {
      warn("endpoint", `${config.publicBaseUrl}/health returned HTTP ${healthRes.status} (deploy first?)`);
    } else {
      pass("endpoint", `${config.publicBaseUrl}/health is reachable`);
      const mcpRes = await fetch(`${config.publicBaseUrl}/mcp`, {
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
            clientInfo: { name: "dialtone-doctor", version: "0.1.0" },
          },
        }),
      });
      if (mcpRes.ok) {
        pass("mcp", "Bearer auth + MCP initialize succeeded");
      } else {
        fail("mcp", `/mcp initialize failed (HTTP ${mcpRes.status})`);
      }
    }
  } catch (err) {
    warn(
      "endpoint",
      `Could not reach ${config.publicBaseUrl} (${err instanceof Error ? err.message : String(err)})`
    );
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? "setup";
  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printHelp();
    return;
  }
  if (cmd === "verify-number") {
    await runVerifyNumber(process.argv[3]);
    return;
  }
  if (cmd === "doctor") {
    await runDoctor();
    return;
  }
  if (cmd === "snippets") {
    loadLocalEnv();
    const base = (
      process.argv[3] ??
      process.env.PUBLIC_BASE_URL ??
      "https://dialtone.example.workers.dev"
    ).replace(/\/+$/, "");
    const token = process.argv[4] ?? process.env.MCP_AUTH_TOKEN ?? "<YOUR_MCP_AUTH_TOKEN>";
    printClientSnippets(`${base}/mcp`, token);
    return;
  }
  if (cmd === "setup") {
    await runSetupWizard();
    return;
  }
  console.error(`Unknown command: "${cmd}"\n`);
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
