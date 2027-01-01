import { beforeEach, describe, expect, it, vi } from "vitest";
import { mulawToWavBase64 } from "../../src/audio/mulaw.js";
import { parseConfig } from "../../src/config.js";
import { routeHttpRequest, type HttpRouterContext } from "../../src/http/router.js";
import { SUPPORTED_PROTOCOL_VERSIONS, handleMcpHttpRequest } from "../../src/mcp/protocol.js";
import {
  MCP_SERVER_INSTRUCTIONS,
  type OperatorBackend,
  type ListenToolInput,
} from "../../src/mcp/tools.js";
import type { CallSummary, ListenResult, ProgressCallback } from "../../src/types.js";

const TOKEN = "integration-secret-token-42";
const ORIGIN = "https://operator.test";
const CALL_ID = "call_known";

const config = parseConfig({
  MCP_AUTH_TOKEN: TOKEN,
  PUBLIC_BASE_URL: ORIGIN,
  CALLER_ID: "+14155550100",
  DEEPGRAM_API_KEY: "deepgram-secret-key",
  TWILIO_ACCOUNT_SID: "AC123",
  TWILIO_AUTH_TOKEN: "twilio-secret-token",
});

const summary: CallSummary = {
  call_id: CALL_ID,
  to: "+14155550123",
  from: "+14155550100",
  purpose: "Book a table",
  carrier: "twilio",
  phase: "connected",
  audio_state: "speech",
  started_at_ms: 1000,
  duration_s: 12.5,
  transcript: [{ speaker: "callee", text: "Hello?", timestamp_ms: 2000 }],
};

function listenResult(overrides: Partial<ListenResult> = {}): ListenResult {
  return {
    call_id: CALL_ID,
    phase: "connected",
    status: "speech",
    audio_state: "speech",
    transcript: "Hello?",
    entries: [{ speaker: "callee", text: "Hello?", timestamp_ms: 2000 }],
    events: [],
    elapsed_s: 1.2,
    ...overrides,
  };
}

function createBackend() {
  return {
    dial: vi.fn<OperatorBackend["dial"]>(async () => listenResult()),
    speak: vi.fn<OperatorBackend["speak"]>(async () => listenResult()),
    listen: vi.fn<OperatorBackend["listen"]>(async (input: ListenToolInput) =>
      listenResult(
        input.include_audio
          ? {
              audio_clip: {
                mimeType: "audio/wav",
                base64: mulawToWavBase64(new Uint8Array(160).fill(0x20)),
                durationMs: 20,
                sampleRate: 8000,
              },
            }
          : {}
      )
    ),
    pressKeys: vi.fn<OperatorBackend["pressKeys"]>(async () => listenResult()),
    handoffToUser: vi.fn<OperatorBackend["handoffToUser"]>(async () => ({
      call_id: CALL_ID,
      status: "handed_off" as const,
      message: "User joined.",
      elapsed_s: 4,
    })),
    reclaimCall: vi.fn<OperatorBackend["reclaimCall"]>(async () =>
      listenResult({ status: "reclaimed" })
    ),
    hangup: vi.fn<OperatorBackend["hangup"]>(async () => ({ ...summary, phase: "ended" as const })),
    getCallSummary: vi.fn<OperatorBackend["getCallSummary"]>(async (id: string) =>
      id === CALL_ID ? summary : null
    ),
    listCalls: vi.fn<OperatorBackend["listCalls"]>(async () => [summary]),
  };
}

let backend: ReturnType<typeof createBackend>;
let context: HttpRouterContext;

beforeEach(() => {
  backend = createBackend();
  context = {
    config,
    backend,
    handleWebhook: vi.fn(async () => new Response("webhook handled")),
  };
});

function route(path: string, init: RequestInit = {}): Promise<Response> {
  return routeHttpRequest(new Request(`${ORIGIN}${path}`, init), context);
}

const authorized = { Authorization: `Bearer ${TOKEN}` };

function postMcp(body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return route("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authorized, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

interface RpcMessage {
  jsonrpc: string;
  id?: number | string | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string };
}

async function rpc(method: string, params?: Record<string, unknown>): Promise<RpcMessage> {
  const response = await postMcp({ jsonrpc: "2.0", id: 7, method, params });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("application/json");
  const message = (await response.json()) as RpcMessage;
  expect(message).toMatchObject({ jsonrpc: "2.0", id: 7 });
  return message;
}

describe("MCP endpoint authentication", () => {
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

  it("rejects a missing Authorization header with 401 and a challenge", async () => {
    const response = await route("/mcp", { method: "POST", body: ping });
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("Bearer");
    expect(await response.text()).not.toContain(TOKEN);
  });

  it.each([
    ["a wrong token", "Bearer not-the-token"],
    ["a prefix of the token", `Bearer ${TOKEN.slice(0, -1)}`],
    ["a non-Bearer scheme", `Basic ${TOKEN}`],
    ["a bare token", TOKEN],
  ])("rejects %s with 401", async (_label, authorization) => {
    const response = await route("/mcp", {
      method: "POST",
      headers: { Authorization: authorization },
      body: ping,
    });
    expect(response.status).toBe(401);
  });

  it.each(["token", "access_token"])(
    "rejects a ?%s= query parameter with 400, even beside a valid header",
    async (parameter) => {
      const response = await route(`/mcp?${parameter}=${TOKEN}`, {
        method: "POST",
        headers: authorized,
        body: ping,
      });
      expect(response.status).toBe(400);
      expect(((await response.json()) as { error: string }).error).toContain("forbidden");
    }
  );

  it("accepts the right Bearer token", async () => {
    const response = await postMcp(ping);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });
});

describe("HTTP routes", () => {
  it("serves a status page that leaks no secret or full caller ID", async () => {
    const response = await route("/");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    const html = await response.text();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain(`${ORIGIN}/mcp`);
    for (const secret of [
      TOKEN,
      config.deepgramApiKey,
      config.twilio!.authToken,
      config.twilio!.accountSid,
      config.callerId,
    ]) {
      expect(html).not.toContain(secret);
    }
  });

  it("reports health without authentication", async () => {
    const response = await route("/health");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, carrier: "twilio", speech: "deepgram" });
  });

  it("answers GET 405, DELETE 204 and OPTIONS 204 on /mcp", async () => {
    const get = await route("/mcp", { headers: authorized });
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toContain("POST");
    expect((await route("/mcp", { method: "DELETE", headers: authorized })).status).toBe(204);
    // Browsers send preflight requests without credentials.
    const preflight = await route("/mcp", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Authorization");
  });

  it("passes carrier webhooks through with a decoded call ID, and 404s other paths", async () => {
    const response = await route("/webhooks/twilio/status/call%5F1?leg=user", { method: "POST" });
    expect(await response.text()).toBe("webhook handled");
    expect(context.handleWebhook).toHaveBeenCalledWith(
      "twilio",
      "status",
      "call_1",
      expect.any(Request)
    );
    expect((await route("/webhooks/other/status/call_1", { method: "POST" })).status).toBe(404);
    expect((await route("/nope")).status).toBe(404);
  });
});

describe("MCP lifecycle and discovery", () => {
  it.each(SUPPORTED_PROTOCOL_VERSIONS)("negotiates supported version %s", async (version) => {
    const { result } = await rpc("initialize", { protocolVersion: version });
    expect(result.protocolVersion).toBe(version);
  });

  it("offers its newest version for an unknown one, with instructions and capabilities", async () => {
    const { result } = await rpc("initialize", { protocolVersion: "1999-01-01" });
    expect(result).toEqual({
      protocolVersion: SUPPORTED_PROTOCOL_VERSIONS[0],
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
      },
      serverInfo: { name: "operator", version: expect.any(String) },
      instructions: MCP_SERVER_INSTRUCTIONS,
    });
  });

  it("acknowledges notifications with 202 and no body", async () => {
    const response = await postMcp({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(response.status).toBe(202);
    expect(await response.text()).toBe("");
  });

  it("lists exactly the seven call tools with object schemas", async () => {
    const { result } = await rpc("tools/list");
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "dial",
      "speak",
      "listen",
      "press_keys",
      "handoff_to_user",
      "reclaim_call",
      "hangup",
    ]);
    for (const tool of result.tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema.type).toBe("object");
      for (const field of tool.inputSchema.required) {
        expect(tool.inputSchema.properties).toHaveProperty(field);
      }
    }
  });

  it("lists and reads calls as resources", async () => {
    const list = await rpc("resources/list");
    expect(list.result.resources).toEqual([
      expect.objectContaining({
        uri: `operator://calls/${CALL_ID}`,
        mimeType: "application/json",
      }),
    ]);
    const read = await rpc("resources/read", { uri: `operator://calls/${CALL_ID}` });
    expect(read.result.contents).toHaveLength(1);
    expect(read.result.contents[0]).toMatchObject({
      uri: `operator://calls/${CALL_ID}`,
      mimeType: "application/json",
    });
    expect(JSON.parse(read.result.contents[0].text)).toEqual(summary);
  });

  it("returns errors for unknown calls and foreign resource URIs", async () => {
    expect((await rpc("resources/read", { uri: "operator://calls/call_x" })).error).toEqual({
      code: -32002,
      message: "Call not found: call_x",
    });
    expect((await rpc("resources/read", { uri: "file:///etc/passwd" })).error?.code).toBe(-32602);
  });

  it("lists and renders the phone_call prompt", async () => {
    const list = await rpc("prompts/list");
    expect(list.result.prompts.map((p: { name: string }) => p.name)).toEqual(["phone_call"]);
    const prompt = await rpc("prompts/get", {
      name: "phone_call",
      arguments: { to: "+14155550123", goal: "book a table for two" },
    });
    const { role, content } = prompt.result.messages[0];
    expect(role).toBe("user");
    expect(content.text).toContain("+14155550123");
    expect(content.text).toContain("book a table for two");
    expect((await rpc("prompts/get", { name: "other" })).error?.code).toBe(-32602);
  });
});

describe("tools/call", () => {
  it("returns a JSON response and applies input defaults", async () => {
    const { result } = await rpc("tools/call", {
      name: "listen",
      arguments: { call_id: CALL_ID },
    });
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(JSON.parse(result.content[0].text)).toEqual(listenResult());
    expect(backend.listen).toHaveBeenCalledWith(
      {
        call_id: CALL_ID,
        wait_mode: "turn",
        timeout_s: 28,
        silence_ms: 900,
        include_audio: false,
      },
      undefined,
      expect.any(AbortSignal)
    );
  });

  it.each([
    ["dial", { to: "+14155550123", purpose: "Book a table" }, "dial"],
    ["speak", { call_id: CALL_ID, text: "Hello" }, "speak"],
    ["listen", { call_id: CALL_ID }, "listen"],
    ["press_keys", { call_id: CALL_ID, digits: "1w2#" }, "pressKeys"],
    ["handoff_to_user", { call_id: CALL_ID, summary: "Verify identity" }, "handoffToUser"],
    ["reclaim_call", { call_id: CALL_ID }, "reclaimCall"],
    ["hangup", { call_id: CALL_ID }, "hangup"],
  ] as const)("routes %s to its backend method", async (name, args, method) => {
    const { result } = await rpc("tools/call", { name, arguments: args });
    expect(result.isError).toBeUndefined();
    expect(backend[method]).toHaveBeenCalledTimes(1);
    expect(backend[method].mock.calls[0]![0]).toMatchObject(args);
  });

  it("adds a WAV audio block when include_audio is set", async () => {
    const { result } = await rpc("tools/call", {
      name: "listen",
      arguments: { call_id: CALL_ID, include_audio: true },
    });
    expect(result.content.map((block: { type: string }) => block.type)).toEqual(["text", "audio"]);
    // The clip must not be repeated as base64 inside the text block.
    expect(JSON.parse(result.content[0].text)).toEqual(listenResult());
    expect(result.content[1].mimeType).toBe("audio/wav");
    const wav = Buffer.from(result.content[1].data, "base64");
    expect(wav.toString("latin1", 0, 4)).toBe("RIFF");
    expect(wav.toString("latin1", 8, 12)).toBe("WAVE");
  });

  it("streams progress over SSE while the tool is still running, then the result", async () => {
    let finish!: () => void;
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    backend.listen.mockImplementation(async (_input, onProgress?: ProgressCallback) => {
      await onProgress?.(8, 40, "on_hold");
      await onProgress?.(16, 40, "on_hold");
      await running;
      return listenResult();
    });

    const response = await postMcp(
      {
        jsonrpc: "2.0",
        id: 9,
        method: "tools/call",
        params: {
          name: "listen",
          arguments: { call_id: CALL_ID },
          _meta: { progressToken: "tok-1" },
        },
      },
      { Accept: "application/json, text/event-stream" }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const messages: RpcMessage[] = [];
    let buffer = "";
    const readUntil = async (count: number): Promise<void> => {
      while (messages.length < count) {
        const { done, value } = await reader.read();
        if (done) return;
        buffer += value;
        const events = buffer.split("\n\n");
        buffer = events.pop()!;
        for (const event of events) {
          const [name, data] = event.split("\n");
          expect(name).toBe("event: message");
          messages.push(JSON.parse(data!.slice("data: ".length)) as RpcMessage);
        }
      }
    };

    // Both notifications are readable before the tool has finished.
    await readUntil(2);
    expect(messages).toEqual(
      [8, 16].map((progress) => ({
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: { progressToken: "tok-1", progress, total: 40, message: "on_hold" },
      }))
    );
    finish();
    await readUntil(3);
    expect(messages[2]).toMatchObject({ jsonrpc: "2.0", id: 9 });
    expect(JSON.parse(messages[2]!.result.content[0].text)).toEqual(listenResult());
    expect((await reader.read()).done).toBe(true);
  });

  it("stays on JSON when the client asks for progress but does not accept SSE", async () => {
    const message = await rpc("tools/call", {
      name: "listen",
      arguments: { call_id: CALL_ID },
      _meta: { progressToken: 1 },
    });
    expect(message.result.content).toHaveLength(1);
    expect(backend.listen.mock.calls[0]![1]).toBeUndefined();
  });

  it("reports unknown tools, bad arguments and backend failures as tool errors", async () => {
    const unknown = await rpc("tools/call", { name: "self_destruct", arguments: {} });
    expect(unknown.result).toEqual({
      isError: true,
      content: [{ type: "text", text: "Unknown tool: self_destruct" }],
    });

    const invalid = await rpc("tools/call", {
      name: "listen",
      arguments: { call_id: CALL_ID, timeout_s: 600 },
    });
    expect(invalid.result.isError).toBe(true);
    expect(invalid.result.content[0].text).toContain("timeout_s");
    expect(backend.listen).not.toHaveBeenCalled();

    backend.speak.mockRejectedValue(new Error("Call is handed off."));
    const failed = await rpc("tools/call", {
      name: "speak",
      arguments: { call_id: CALL_ID, text: "Hi" },
    });
    expect(failed.result).toEqual({
      isError: true,
      content: [{ type: "text", text: "Call is handed off." }],
    });
  });
});

describe("JSON-RPC errors and batches", () => {
  it("answers invalid JSON with -32700", async () => {
    const response = await postMcp("{not json");
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ id: null, error: { code: -32700 } });
  });

  it("answers an unknown method with -32601 and a bad version with -32600", async () => {
    expect((await rpc("tools/destroy")).error).toEqual({
      code: -32601,
      message: "Method not found: tools/destroy",
    });
    const response = await postMcp({ jsonrpc: "1.0", id: 1, method: "ping" });
    expect(await response.json()).toMatchObject({ id: 1, error: { code: -32600 } });
  });

  it("answers a batch in order and leaves notifications out", async () => {
    const response = await postMcp([
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "nope" },
    ]);
    const messages = (await response.json()) as RpcMessage[];
    expect(messages.map((m) => m.id)).toEqual([1, 2]);
    expect(messages[1]!.error?.code).toBe(-32601);
    expect((await postMcp([])).status).toBe(400);
  });

  it("works without the router, as a plain request handler", async () => {
    const response = await handleMcpHttpRequest(
      new Request(`${ORIGIN}/mcp`, {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: "abc", method: "ping" }),
      }),
      backend
    );
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: "abc", result: {} });
  });
});
