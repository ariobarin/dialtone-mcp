import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CallSessionDO,
  type CloudflareEnv,
  type DurableObjectNamespaceLike,
  type DurableObjectStubLike,
} from "../../src/runtimes/cloudflare/call-do.js";
import worker from "../../src/runtimes/cloudflare/worker.js";
import { fromBase64, signStreamToken } from "../../src/security/auth.js";
import { computeTwilioSignature } from "../../src/security/twilio-sig.js";
import type { CallSummary, ListenResult } from "../../src/types.js";

const ORIGIN = "https://dialtone.test";
const TOKEN = "worker-secret-token-42";
const TWILIO_SID = "ACworker";
const TWILIO_TOKEN = "twilio-worker-token";
const CALLEE = "+14155550123";

/** Captured before any test installs fake timers. */
const realSetTimeout = globalThis.setTimeout;

async function waitFor<T>(label: string, probe: () => T | undefined | null | false): Promise<T> {
  for (let attempt = 0; attempt < 600; attempt++) {
    const value = probe();
    if (value) return value;
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

/** Durable Object namespace that keeps instances and their storage in memory. */
class InMemoryNamespace implements DurableObjectNamespaceLike {
  env!: CloudflareEnv;
  private readonly instances = new Map<string, CallSessionDO>();
  private readonly storage = new Map<string, Map<string, unknown>>();

  idFromName(name: string): unknown {
    return name;
  }

  get(id: unknown): DurableObjectStubLike {
    const name = id as string;
    return {
      fetch: (input, init) => {
        const request = input instanceof Request ? input : new Request(input, init);
        return this.instance(name).fetch(request);
      },
    };
  }

  private instance(name: string): CallSessionDO {
    let instance = this.instances.get(name);
    if (!instance) {
      const stored = this.storage.get(name) ?? new Map<string, unknown>();
      this.storage.set(name, stored);
      const state = {
        storage: {
          get: async <T>(key: string) => structuredClone(stored.get(key)) as T | undefined,
          put: async (key: string, value: unknown) => {
            stored.set(key, structuredClone(value));
          },
        },
      };
      instance = new CallSessionDO(state, this.env);
      this.instances.set(name, instance);
    }
    return instance;
  }

  /** Cloudflare may drop an idle object from memory. Its storage survives. */
  evict(name: string): void {
    this.instances.delete(name);
  }
}

type Listener = (event: { data?: unknown }) => void;

class MockWebSocket {
  peer!: MockWebSocket;
  accepted = false;
  closed = false;
  private readonly listeners: Record<string, Listener[]> = {};

  accept(): void {
    this.accepted = true;
  }

  send(data: string): void {
    this.peer.dispatch("message", { data });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.peer.closed = true;
    this.peer.dispatch("close", {});
  }

  addEventListener(type: string, listener: Listener): void {
    (this.listeners[type] ??= []).push(listener);
  }

  dispatch(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

class MockWebSocketPair {
  readonly 0 = new MockWebSocket();
  readonly 1 = new MockWebSocket();

  constructor() {
    this[0].peer = this[1];
    this[1].peer = this[0];
  }
}

/** Workers allow status 101 with a `webSocket`. Node refuses to construct that response. */
class WorkersResponse extends Response {
  readonly webSocket?: MockWebSocket;

  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: MockWebSocket }) {
    super(body, init?.status === 101 ? { ...init, status: 200 } : init);
    if (init?.status === 101) {
      Object.defineProperty(this, "status", { value: 101 });
      this.webSocket = init.webSocket;
    }
  }
}

/** Stands in for the outbound WebSocket to Deepgram. */
class FakeDeepgramSocket {
  static instances: FakeDeepgramSocket[] = [];
  readyState = 0;
  readonly sent: unknown[] = [];
  private readonly listeners: Record<string, Array<(event: unknown) => void>> = {};

  constructor(readonly url: string) {
    FakeDeepgramSocket.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatch("open", {});
    });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  send(data: unknown): void {
    this.sent.push(data);
    if (data === JSON.stringify({ type: "CloseStream" })) this.close();
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatch("close", { code: 1000 });
  }

  hear(transcript: string): void {
    this.dispatch("message", {
      data: JSON.stringify({
        type: "Results",
        is_final: true,
        speech_final: true,
        channel: { alternatives: [{ transcript, confidence: 0.99 }] },
      }),
    });
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners[type] ?? []) listener(event);
  }
}

const TTS_AUDIO = new Uint8Array(480).map((_, i) => 0x20 + (i % 64));

let namespace: InMemoryNamespace;
let env: CloudflareEnv;
let restCalls: Array<{ url: string; form: URLSearchParams }>;

/** Outbound fetch for Twilio REST and Deepgram speech synthesis. */
async function fakeFetch(this: unknown, input: unknown, init?: RequestInit): Promise<Response> {
  // The Workers runtime rejects fetch when it is called as a method of another object.
  if (this !== undefined && this !== globalThis) {
    throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
  }
  const url = String(input);
  if (url.startsWith("https://api.deepgram.com/v1/speak")) return new Response(TTS_AUDIO);
  if (url.startsWith(`https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/`)) {
    restCalls.push({ url, form: new URLSearchParams(String(init?.body)) });
    return Response.json({ sid: "CAcallee" }, { status: 201 });
  }
  throw new Error(`Unexpected outbound request to ${url}`);
}

beforeEach(() => {
  restCalls = [];
  FakeDeepgramSocket.instances = [];
  namespace = new InMemoryNamespace();
  env = {
    CALL_SESSIONS: namespace,
    MCP_AUTH_TOKEN: TOKEN,
    CARRIER: "twilio",
    CALLER_ID: "+14155550100",
    DEEPGRAM_API_KEY: "deepgram-worker-key",
    TWILIO_ACCOUNT_SID: TWILIO_SID,
    TWILIO_AUTH_TOKEN: TWILIO_TOKEN,
  };
  namespace.env = env;
  vi.stubGlobal("WebSocketPair", MockWebSocketPair);
  vi.stubGlobal("Response", WorkersResponse);
  vi.stubGlobal("WebSocket", FakeDeepgramSocket);
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  for (const socket of FakeDeepgramSocket.instances) socket.close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function workerFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return worker.fetch(new Request(`${ORIGIN}${path}`, init), env);
}

function postMcp(
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = {}
): Promise<Response> {
  return workerFetch("/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${TOKEN}`, ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}

interface RpcMessage {
  method?: string;
  params?: Record<string, unknown>;
  result?: any;
  error?: { code: number; message: string };
}

function callTool<T = ListenResult>(name: string, args: Record<string, unknown>): Promise<T> {
  const call = async (): Promise<T> => {
    const response = await postMcp("tools/call", { name, arguments: args });
    const { result } = (await response.json()) as RpcMessage;
    expect(result.isError, result.content[0].text).toBeFalsy();
    return JSON.parse(result.content[0].text) as T;
  };
  const parsed = call();
  // Tests often await this later. If they fail first, that failure is the one to report.
  parsed.catch(() => undefined);
  return parsed;
}

async function readCall(callId: string): Promise<RpcMessage> {
  const response = await postMcp("resources/read", { uri: `dialtone://calls/${callId}` });
  return (await response.json()) as RpcMessage;
}

async function readSummary(callId: string): Promise<CallSummary> {
  const message = await readCall(callId);
  return JSON.parse(message.result.contents[0].text) as CallSummary;
}

async function postWebhook(
  callId: string,
  status: string,
  signature?: string
): Promise<Response> {
  const path = `/webhooks/twilio/status/${callId}?leg=callee`;
  const params = { CallSid: "CAcallee", CallStatus: status };
  return workerFetch(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "X-Twilio-Signature":
        signature ?? (await computeTwilioSignature(TWILIO_TOKEN, `${ORIGIN}${path}`, params)),
    },
    body: new URLSearchParams(params).toString(),
  });
}

/** Path of the media stream URL that the Worker gave to Twilio when dialing. */
function dialedStreamPath(): string {
  const twiml = restCalls[0]!.form.get("Twiml")!;
  const url = new URL(/<Stream url="([^"]+)"/.exec(twiml)![1]!);
  expect(url.protocol).toBe("wss:");
  return url.pathname;
}

async function openMedia(path: string): Promise<{ response: Response; socket: MockWebSocket }> {
  const response = await workerFetch(path, { headers: { Upgrade: "websocket" } });
  return { response, socket: (response as WorkersResponse).webSocket! };
}

/** Open the agent media stream the way Twilio does, echoing marks as they arrive. */
async function connectAgentStream(): Promise<{ socket: MockWebSocket; received: any[] }> {
  const { response, socket } = await openMedia(dialedStreamPath());
  expect(response.status).toBe(101);
  const received: any[] = [];
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    received.push(message);
    if (message.event === "mark") socket.send(JSON.stringify(message));
  });
  socket.send(JSON.stringify({ event: "connected" }));
  socket.send(
    JSON.stringify({ event: "start", streamSid: "MZ1", start: { callSid: "CAcallee" } })
  );
  return { socket, received };
}

async function startConnectedCall(): Promise<{
  callId: string;
  deepgram: FakeDeepgramSocket;
  received: any[];
}> {
  const dialing = callTool("dial", { to: CALLEE, purpose: "Order a pizza" });
  await waitFor("the Twilio REST call", () => restCalls[0]);
  const { received } = await connectAgentStream();
  const deepgram = await waitFor("Deepgram", () => {
    const socket = FakeDeepgramSocket.instances[0];
    return socket?.readyState === 1 && socket;
  });
  deepgram.hear("Tony's Pizza, hello?");
  const dialed = await dialing;
  expect(dialed).toMatchObject({ status: "speech", transcript: "Tony's Pizza, hello?" });
  return { callId: dialed.call_id, deepgram, received };
}

describe("Worker HTTP routes", () => {
  it("serves health and a status page that leaks no secrets", async () => {
    const health = await workerFetch("/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, carrier: "twilio", speech: "deepgram" });

    const page = await workerFetch("/");
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    // With no PUBLIC_BASE_URL, the Worker uses the origin it was reached on.
    expect(html).toContain(`${ORIGIN}/mcp`);
    for (const secret of [TOKEN, TWILIO_TOKEN, "deepgram-worker-key"]) {
      expect(html).not.toContain(secret);
    }
  });

  it("guards /mcp with the Bearer token", async () => {
    const init = { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) };
    expect((await workerFetch("/mcp", init)).status).toBe(401);
    expect(
      (await workerFetch("/mcp", { ...init, headers: { Authorization: "Bearer wrong" } })).status
    ).toBe(401);
    expect((await workerFetch(`/mcp?token=${TOKEN}`, init)).status).toBe(400);
    expect((await postMcp("ping", {})).status).toBe(200);
  });

  it("names the missing setting when it is misconfigured", async () => {
    delete env.DEEPGRAM_API_KEY;
    const response = await workerFetch("/health");
    expect(response.status).toBe(500);
    expect(await response.text()).toContain("DEEPGRAM_API_KEY");
  });
});

describe("Worker to Durable Object calls", () => {
  it("forwards live progress from the call room while dial is still running", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const response = await postMcp(
      "tools/call",
      {
        name: "dial",
        arguments: { to: CALLEE, purpose: "Order a pizza" },
        _meta: { progressToken: "dial-1" },
      },
      { Accept: "application/json, text/event-stream" }
    );
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const messages: RpcMessage[] = [];
    let ended = false;
    const reading = (async () => {
      let buffer = "";
      const decoder = new TextDecoder();
      const reader = response.body!.getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        buffer += decoder.decode(chunk.value, { stream: true });
        const events = buffer.split("\n\n");
        buffer = events.pop()!;
        for (const event of events) {
          messages.push(JSON.parse(event.slice(event.indexOf("data: ") + 6)) as RpcMessage);
        }
      }
      ended = true;
    })();

    await waitFor("the Twilio REST call", () => restCalls[0]);
    // The room reports progress every 8 seconds of waiting. Let it start waiting first.
    await waitFor("the room to wait for an answer", () => vi.getTimerCount() >= 2);
    await vi.advanceTimersByTimeAsync(8_000);
    await waitFor("the progress messages", () => messages.length >= 2);
    expect(messages).toEqual([
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken: "dial-1",
          progress: 0,
          total: 30,
          message: expect.stringMatching(/^dialing:call_/),
        },
      },
      {
        jsonrpc: "2.0",
        method: "notifications/progress",
        params: {
          progressToken: "dial-1",
          progress: 8,
          total: 30,
          message: expect.stringMatching(/^dialing:call_/),
        },
      },
    ]);
    expect(ended).toBe(false);

    await connectAgentStream();
    const deepgram = await waitFor("Deepgram", () => {
      const socket = FakeDeepgramSocket.instances[0];
      return socket?.readyState === 1 && socket;
    });
    // Let the room finish attaching the recognizer before anyone speaks.
    await vi.advanceTimersByTimeAsync(0);
    deepgram.hear("Hello?");
    await reading;
    const final = messages.at(-1)!;
    const dialed = JSON.parse(final.result.content[0].text) as ListenResult;
    expect(dialed).toMatchObject({ status: "speech", transcript: "Hello?" });

    await callTool("hangup", { call_id: dialed.call_id });
  });

  it("carries a conversation through the media stream and hangs up", async () => {
    const { callId, deepgram, received } = await startConnectedCall();
    expect(restCalls[0]!.form.get("To")).toBe(CALLEE);
    expect(restCalls[0]!.form.get("StatusCallback")).toBe(
      `${ORIGIN}/webhooks/twilio/status/${callId}?leg=callee`
    );

    const speaking = callTool("speak", { call_id: callId, text: "One large margherita, please." });
    await waitFor("the end of speech mark", () => received.some((m) => m.event === "mark"));
    deepgram.hear("Twenty minutes.");
    expect(await speaking).toMatchObject({ transcript: "Twenty minutes.", interrupted: false });
    const played = received
      .filter((m) => m.event === "media")
      .map((m) => Buffer.from(fromBase64(m.media.payload)));
    expect(Buffer.concat(played)).toEqual(Buffer.from(TTS_AUDIO));

    const ended = await callTool<CallSummary>("hangup", { call_id: callId });
    expect(ended).toMatchObject({ phase: "ended", end_reason: "agent_hangup" });
    expect(restCalls.at(-1)!.url).toMatch(/\/Calls\/CAcallee\.json$/);
    expect(restCalls.at(-1)!.form.get("Status")).toBe("completed");
  });

  it("turns room errors into tool errors", async () => {
    const response = await postMcp("tools/call", {
      name: "dial",
      arguments: { to: "911", purpose: "Emergency test" },
    });
    const { result } = (await response.json()) as RpcMessage;
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/emergency/i);
    expect(restCalls).toEqual([]);
  });
});

describe("Media stream upgrades", () => {
  it("rejects a wrong role, a tampered token or a bad path before reaching the object", async () => {
    const { callId } = await startConnectedCall();
    const path = dialedStreamPath();
    const upgrade = async (target: string) => (await openMedia(target)).response.status;

    expect(await upgrade(path.replace("/agent/", "/monitor/"))).toBe(403);
    // Change the first signature character, since the last one has unused bits.
    const signatureStart = path.lastIndexOf(".") + 1;
    const replacement = path[signatureStart] === "A" ? "B" : "A";
    expect(
      await upgrade(path.slice(0, signatureStart) + replacement + path.slice(signatureStart + 1))
    ).toBe(403);
    expect(await upgrade(path.replace(callId, "call_other"))).toBe(403);
    expect(await upgrade(`/ws/media/${callId}`)).toBe(400);
    await callTool("hangup", { call_id: callId });
  });

  it("accepts a valid monitor token, in path or query form", async () => {
    const { callId } = await startConnectedCall();
    const token = await signStreamToken(callId, TOKEN, "monitor");
    for (const path of [
      `/ws/media/${callId}/monitor/${token}`,
      `/ws/media/${callId}?role=monitor&token=${token}`,
    ]) {
      const { response, socket } = await openMedia(path);
      expect(response.status).toBe(101);
      expect(socket.peer.accepted).toBe(true);
    }
    await callTool("hangup", { call_id: callId });
  });
});

describe("Webhooks and stored summaries", () => {
  it("forwards signed webhooks to the call's object and rejects forged ones", async () => {
    const { callId } = await startConnectedCall();
    expect((await postWebhook(callId, "completed", "Zm9yZ2Vk")).status).toBe(403);
    expect((await readSummary(callId)).phase).toBe("connected");

    const response = await postWebhook(callId, "completed");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/xml");
    expect(await readSummary(callId)).toMatchObject({ phase: "ended", end_reason: "completed" });
  });

  it("reads a call summary from storage after the object is evicted", async () => {
    const { callId } = await startConnectedCall();
    const ended = await callTool<CallSummary>("hangup", { call_id: callId });
    namespace.evict(callId);
    expect(await readSummary(callId)).toEqual(ended);
  });

  it("keeps the stored summary when a late webhook or tool call wakes an evicted object", async () => {
    const { callId } = await startConnectedCall();
    const ended = await callTool<CallSummary>("hangup", { call_id: callId });

    namespace.evict(callId);
    expect((await postWebhook(callId, "completed")).status).toBe(200);
    expect(await readSummary(callId)).toEqual(ended);

    namespace.evict(callId);
    await postMcp("tools/call", { name: "listen", arguments: { call_id: callId, timeout_s: 0 } });
    expect(await readSummary(callId)).toEqual(ended);
    namespace.evict(callId);
    expect(await readSummary(callId)).toEqual(ended);
  });

  it("reports an unknown call as not found", async () => {
    expect((await readCall("call_missing")).error).toEqual({
      code: -32002,
      message: "Call not found: call_missing",
    });
  });
});
