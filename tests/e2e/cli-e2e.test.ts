import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "cli", "setup.ts");
const TSX_CLI = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");

interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

interface PromptStep {
  match: string;
  answer: string;
}

function runCli(
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    prompts?: PromptStep[];
    timeoutMs?: number;
  } = {}
): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TSX_CLI, CLI_ENTRY, ...args], {
      cwd: options.cwd ?? REPO_ROOT,
      env: {
        ...process.env,
        ...options.env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    const prompts = options.prompts ?? [];
    let promptIdx = 0;
    let searchFrom = 0;

    const feedMatchingPrompts = (): void => {
      while (promptIdx < prompts.length) {
        const step = prompts[promptIdx]!;
        const foundAt = stdout.indexOf(step.match, searchFrom);
        if (foundAt < 0) break;
        searchFrom = foundAt + step.match.length;
        promptIdx++;
        child.stdin.write(`${step.answer}\n`);
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      feedMatchingPrompts();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    const timer = setTimeout(() => {
      child.kill();
      reject(
        new Error(
          `CLI timed out after ${options.timeoutMs ?? 45_000}ms.\nstdout: ${stdout}\nstderr: ${stderr}`
        )
      );
    }, options.timeoutMs ?? 45_000);

    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });

    if (prompts.length === 0) {
      child.stdin.end();
    }
  });
}

function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq > 0) {
      out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
    }
  }
  return out;
}

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dialtone-cli-e2e-"));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: {
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }) => { status: number; body: unknown }
): Promise<{ baseUrl: string; server: http.Server }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const result = handler({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(result.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const { port } = server.address() as AddressInfo;
  return { baseUrl: `http://127.0.0.1:${port}`, server };
}

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Real CLI end-to-end process tests", () => {
  it("--help exits 0 and prints usage", async () => {
    const res = await runCli(["--help"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Dialtone MCP CLI");
    expect(res.stdout).toContain("Usage:");
    expect(res.stdout).toContain("dialtone setup");
    expect(res.stdout).toContain("dialtone verify-number");
    expect(res.stdout).toContain("dialtone snippets");
  }, 60_000);

  it("unknown-cmd exits 1 with a helpful error message", async () => {
    const res = await runCli(["unknown-cmd"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain('Unknown command: "unknown-cmd"');
    expect(res.stdout).toContain("Usage:");
  }, 60_000);

  it("snippets prints Claude Code, Codex, and Antigravity configs with exact URL and token", async () => {
    const res = await runCli(["snippets", "https://my.workers.dev", "tok123"]);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("Claude Code:");
    expect(res.stdout).toContain(
      'claude mcp add --transport http dialtone https://my.workers.dev/mcp --header "Authorization: Bearer tok123"'
    );
    expect(res.stdout).toContain("Codex CLI");
    expect(res.stdout).toContain('url = "https://my.workers.dev/mcp"');
    expect(res.stdout).toContain("Antigravity / Cursor");
    expect(res.stdout).toContain('"url": "https://my.workers.dev/mcp"');
    expect(res.stdout).toContain('"Authorization": "Bearer tok123"');
  }, 60_000);

  it("setup writes .env and .dev.vars and preserves original MCP_AUTH_TOKEN when overwrite is declined", async () => {
    const tmpDir = makeTempDir();
    const firstRun = await runCli(["setup"], {
      cwd: tmpDir,
      prompts: [
        { match: "Carrier [twilio/telnyx]", answer: "twilio" },
        { match: "Your verified personal phone number", answer: "+14155551234" },
        { match: "Cell phone for call handoff", answer: "" },
        { match: "TWILIO_ACCOUNT_SID:", answer: "ACcli000000000000000000000000000" },
        { match: "TWILIO_AUTH_TOKEN:", answer: "twilio-cli-secret" },
        { match: "DEEPGRAM_API_KEY", answer: "deepgram-cli-secret" },
        { match: "Public URL once deployed", answer: "https://dialtone-cli.workers.dev" },
      ],
    });
    expect(firstRun.code, firstRun.stderr).toBe(0);
    expect(firstRun.stdout).toContain("Wrote local secrets");

    const envPath = path.join(tmpDir, ".env");
    const devVarsPath = path.join(tmpDir, ".dev.vars");
    expect(fs.existsSync(envPath)).toBe(true);
    expect(fs.existsSync(devVarsPath)).toBe(true);

    const envText = fs.readFileSync(envPath, "utf8");
    const devVarsText = fs.readFileSync(devVarsPath, "utf8");
    expect(devVarsText).toBe(envText);

    const parsed = parseEnvFile(envText);
    expect(parsed.CARRIER).toBe("twilio");
    expect(parsed.CALLER_ID).toBe("+14155551234");
    expect(parsed.USER_PHONE_NUMBER).toBe("+14155551234");
    expect(parsed.TWILIO_ACCOUNT_SID).toBe("ACcli000000000000000000000000000");
    expect(parsed.TWILIO_AUTH_TOKEN).toBe("twilio-cli-secret");
    expect(parsed.DEEPGRAM_API_KEY).toBe("deepgram-cli-secret");
    expect(parsed.PUBLIC_BASE_URL).toBe("https://dialtone-cli.workers.dev");
    expect(parsed.MCP_AUTH_TOKEN).toBeTruthy();
    expect(parsed.MCP_AUTH_TOKEN!.length).toBeGreaterThanOrEqual(32);

    const originalToken = parsed.MCP_AUTH_TOKEN!;

    // Re-running setup and answering 'n' to the overwrite prompt leaves .env and .dev.vars untouched
    const secondRun = await runCli(["setup"], {
      cwd: tmpDir,
      prompts: [{ match: "Overwrite? [y/N]:", answer: "n" }],
    });
    expect(secondRun.code, secondRun.stderr).toBe(0);
    expect(secondRun.stdout).toContain("Setup canceled without modifying existing files.");

    const afterEnv = parseEnvFile(fs.readFileSync(envPath, "utf8"));
    const afterDevVars = parseEnvFile(fs.readFileSync(devVarsPath, "utf8"));
    expect(afterEnv.MCP_AUTH_TOKEN).toBe(originalToken);
    expect(afterDevVars.MCP_AUTH_TOKEN).toBe(originalToken);
  }, 90_000);

  it("verify-number against local fake Twilio HTTP server prints validation code and Call SID", async () => {
    const tmpDir = makeTempDir();
    const seenRequests: Array<{ method: string; url: string; body: string; auth?: string }> = [];

    const mockTwilio = await startMockServer((req) => {
      seenRequests.push({
        method: req.method,
        url: req.url,
        body: req.body,
        auth: req.headers.authorization,
      });
      return {
        status: 200,
        body: {
          phone_number: "+14155551234",
          validation_code: "482913",
          call_sid: "CAverify000000000000000000000001",
        },
      };
    });

    const res = await runCli(["verify-number", "+14155551234"], {
      cwd: tmpDir,
      env: {
        CARRIER: "twilio",
        TWILIO_ACCOUNT_SID: "ACverify123",
        TWILIO_AUTH_TOKEN: "auth-verify-secret",
        TWILIO_API_BASE_URL: mockTwilio.baseUrl,
      },
    });

    expect(res.code, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    expect(res.stdout).toContain("482913");
    expect(res.stdout).toContain("CAverify000000000000000000000001");
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]!.method).toBe("POST");
    expect(seenRequests[0]!.url).toBe("/2010-04-01/Accounts/ACverify123/OutgoingCallerIds.json");
    const form = new URLSearchParams(seenRequests[0]!.body);
    expect(form.get("PhoneNumber")).toBe("+14155551234");
  }, 60_000);

  it("verify-number against local fake Telnyx HTTP server completes request and confirmation POSTs", async () => {
    const tmpDir = makeTempDir();
    const seenRequests: Array<{ method: string; url: string; body: Record<string, unknown>; auth?: string }> = [];

    const mockTelnyx = await startMockServer((req) => {
      const parsedBody = req.body ? (JSON.parse(req.body) as Record<string, unknown>) : {};
      seenRequests.push({
        method: req.method,
        url: req.url,
        body: parsedBody,
        auth: req.headers.authorization,
      });

      if (req.url === "/v2/verified_numbers") {
        return {
          status: 200,
          body: {
            data: {
              phone_number: "+14155551234",
              verification_method: "call",
              status: "verification_sent",
            },
          },
        };
      }

      if (req.url === `/v2/verified_numbers/${encodeURIComponent("+14155551234")}/actions/verify`) {
        return {
          status: 200,
          body: {
            data: {
              phone_number: "+14155551234",
              verified: true,
            },
          },
        };
      }

      return { status: 404, body: { errors: [{ detail: `Unexpected route ${req.url}` }] } };
    });

    const res = await runCli(["verify-number", "+14155551234"], {
      cwd: tmpDir,
      prompts: [{ match: "Enter the verification code you received", answer: "654321" }],
      env: {
        CARRIER: "telnyx",
        TELNYX_API_KEY: "KEY-telnyx-verify-secret",
        TELNYX_API_BASE_URL: mockTelnyx.baseUrl,
      },
    });

    expect(res.code, `stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
    expect(res.stdout).toContain("Verified +14155551234 on Telnyx.");
    expect(seenRequests).toHaveLength(2);
    expect(seenRequests[0]!.method).toBe("POST");
    expect(seenRequests[0]!.url).toBe("/v2/verified_numbers");
    expect(seenRequests[0]!.auth).toBe("Bearer KEY-telnyx-verify-secret");
    expect(seenRequests[0]!.body).toEqual({
      phone_number: "+14155551234",
      verification_method: "call",
    });

    expect(seenRequests[1]!.method).toBe("POST");
    expect(seenRequests[1]!.url).toBe(
      `/v2/verified_numbers/${encodeURIComponent("+14155551234")}/actions/verify`
    );
    expect(seenRequests[1]!.auth).toBe("Bearer KEY-telnyx-verify-secret");
    expect(seenRequests[1]!.body).toEqual({
      verification_code: "654321",
    });
  }, 60_000);

  it("doctor validates config, Twilio caller ID, Deepgram key, and MCP endpoint", async () => {
    const tmpDir = makeTempDir();
    const mcpToken = "doctor-test-token-0123456789abcdef";

    const mockTwilio = await startMockServer((req) => {
      if (req.url === "/2010-04-01/Accounts/ACdoc123.json") {
        return { status: 200, body: { type: "Full", status: "active" } };
      }
      if (req.url.startsWith("/2010-04-01/Accounts/ACdoc123/OutgoingCallerIds.json")) {
        return {
          status: 200,
          body: { outgoing_caller_ids: [{ phone_number: "+14155551234" }] },
        };
      }
      return { status: 404, body: { error: "not found" } };
    });

    const mockDeepgram = await startMockServer((req) => {
      if (req.url === "/v1/projects" && req.headers.authorization === "Token dg-doc-key") {
        return { status: 200, body: { projects: [{ project_id: "proj_1" }] } };
      }
      return { status: 401, body: { error: "unauthorized" } };
    });

    const mockEndpoint = await startMockServer((req) => {
      if (req.url === "/health") {
        return { status: 200, body: { ok: true, name: "dialtone" } };
      }
      if (req.url === "/mcp" && req.headers.authorization === `Bearer ${mcpToken}`) {
        return { status: 200, body: { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } } };
      }
      return { status: 401, body: { error: "unauthorized" } };
    });

    const okRes = await runCli(["doctor"], {
      cwd: tmpDir,
      env: {
        CARRIER: "twilio",
        CALLER_ID: "+14155551234",
        USER_PHONE_NUMBER: "+14155551234",
        TWILIO_ACCOUNT_SID: "ACdoc123",
        TWILIO_AUTH_TOKEN: "twilio-doc-secret",
        TWILIO_API_BASE_URL: mockTwilio.baseUrl,
        DEEPGRAM_API_KEY: "dg-doc-key",
        DEEPGRAM_TTS_URL: `${mockDeepgram.baseUrl}/v1/speak`,
        PUBLIC_BASE_URL: mockEndpoint.baseUrl,
        MCP_AUTH_TOKEN: mcpToken,
      },
    });
    expect(okRes.code, `stderr: ${okRes.stderr}\nstdout: ${okRes.stdout}`).toBe(0);
    expect(okRes.stdout).toContain("[ok]   config:");
    expect(okRes.stdout).toContain("[ok]   twilio:");
    expect(okRes.stdout).toContain("[ok]   caller_id: +14155551234 is verified on Twilio");
    expect(okRes.stdout).toContain("[ok]   deepgram:");
    expect(okRes.stdout).toContain("[ok]   mcp:");

    // Unverified caller ID should fail doctor with exit code 1
    const mockUnverifiedTwilio = await startMockServer((req) => {
      if (req.url === "/2010-04-01/Accounts/ACdoc123.json") {
        return { status: 200, body: { type: "Full", status: "active" } };
      }
      if (req.url.startsWith("/2010-04-01/Accounts/ACdoc123/OutgoingCallerIds.json")) {
        return { status: 200, body: { outgoing_caller_ids: [] } };
      }
      return { status: 404, body: { error: "not found" } };
    });

    const failRes = await runCli(["doctor"], {
      cwd: tmpDir,
      env: {
        CARRIER: "twilio",
        CALLER_ID: "+14155551234",
        USER_PHONE_NUMBER: "+14155551234",
        TWILIO_ACCOUNT_SID: "ACdoc123",
        TWILIO_AUTH_TOKEN: "twilio-doc-secret",
        TWILIO_API_BASE_URL: mockUnverifiedTwilio.baseUrl,
        DEEPGRAM_API_KEY: "dg-doc-key",
        DEEPGRAM_TTS_URL: `${mockDeepgram.baseUrl}/v1/speak`,
        PUBLIC_BASE_URL: mockEndpoint.baseUrl,
        MCP_AUTH_TOKEN: mcpToken,
      },
    });
    expect(failRes.code).toBe(1);
    expect(failRes.stdout).toContain("[fail] caller_id: +14155551234 is not verified on Twilio");
  }, 60_000);
});
