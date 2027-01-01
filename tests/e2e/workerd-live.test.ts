import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { signStreamToken } from "../../src/security/auth.js";
import type { CallSummary, ListenResult } from "../../src/types.js";
import { FakeTwilio, sleep, waitFor, xmlAttribute } from "./helpers/fake-carriers.js";
import { FakeDeepgram } from "./helpers/fake-deepgram.js";
import { generateSilenceMulaw } from "./helpers/synthetic-audio.js";
import { WorkerdServer } from "./helpers/workerd.js";

/**
 * The deployable Cloudflare Worker running in the real workerd runtime: real SQLite Durable
 * Objects, WebSocketPair, crypto.subtle, fetch and outbound WebSockets. Only the two vendors
 * are fake, and they are reached over real loopback connections.
 */

const MCP_TOKEN = "workerd-mcp-token-0123456789abcdef";
const CALLEE = "+14155550123";
const CALLER_ID = "+14155550100";
const USER_PHONE = "+14155550199";

/** Bundling and booting takes seconds on an idle machine, and minutes on a saturated one. */
const STARTUP_MS = 240_000;
const TEARDOWN_MS = 120_000;
const TEST_MS = 45_000;

interface JsonRpcMessage {
  id?: number;
  method?: string;
  params?: { progressToken: string; progress: number; total?: number; message: string };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  result?: any;
  error?: { code: number; message: string };
}

const twilio = new FakeTwilio();
const deepgram = new FakeDeepgram();
let worker: WorkerdServer;
let nextId = 1;

function postMcp(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {}
): Promise<Response> {
  return fetch(`${worker.baseUrl}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${MCP_TOKEN}`,
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
}

async function rpc(method: string, params?: Record<string, unknown>): Promise<JsonRpcMessage> {
  const response = await postMcp(method, params);
  expect(response.status).toBe(200);
  return (await response.json()) as JsonRpcMessage;
}

async function callTool(
  name: string,
  args: Record<string, unknown>
): Promise<{ isError: boolean; text: string }> {
  const { result } = await rpc("tools/call", { name, arguments: args });
  return { isError: result.isError === true, text: result.content[0].text };
}

function ok<T = ListenResult>(name: string, args: Record<string, unknown>): Promise<T> {
  const parsed = callTool(name, args).then(({ isError, text }) => {
    expect(isError, text).toBe(false);
    return JSON.parse(text) as T;
  });
  // Tests often await this later. If they fail first, that failure is the one to report.
  parsed.catch(() => undefined);
  return parsed;
}

async function readSummary(callId: string): Promise<CallSummary> {
  const { result } = await rpc("resources/read", { uri: `operator://calls/${callId}` });
  return JSON.parse(result.contents[0].text) as CallSummary;
}

/** Call a tool over SSE. Messages appear in `messages` as they arrive on the wire. */
async function callToolSse(name: string, args: Record<string, unknown>, progressToken: string) {
  const response = await postMcp(
    "tools/call",
    { name, arguments: args, _meta: { progressToken } },
    { Accept: "application/json, text/event-stream" }
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const messages: JsonRpcMessage[] = [];
  const done = (async () => {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of response.body!) {
      buffer += decoder.decode(chunk as Uint8Array, { stream: true });
      const events = buffer.split("\n\n");
      buffer = events.pop()!;
      for (const event of events) {
        messages.push(JSON.parse(/^data: (.*)$/m.exec(event)![1]!) as JsonRpcMessage);
      }
    }
  })();
  done.catch(() => undefined);
  return { messages, done };
}

/** Attempt a WebSocket upgrade and return the HTTP status of the answer. */
function upgradeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("open", () => {
      ws.terminate();
      resolve(101);
    });
    ws.on("unexpected-response", (request, response) => {
      resolve(response.statusCode ?? 0);
      request.destroy();
    });
    ws.on("error", reject);
  });
}

/** Dial and have the callee say hello, for tests that start from an active call. */
async function startConnectedCall() {
  const socketsBefore = deepgram.sockets.length;
  const dialing = ok("dial", { to: CALLEE, purpose: "Reschedule a delivery" });
  const stream = await twilio.stream("agent");
  await stream.sendAudio(deepgram.stt.utterance("Hello, Harbor Freight Depot."));
  const dialed = await dialing;
  expect(dialed).toMatchObject({ status: "speech", transcript: "Hello, Harbor Freight Depot." });
  return { stream, callId: dialed.call_id, sttSocket: deepgram.sockets[socketsBefore]! };
}

beforeAll(async () => {
  await Promise.all([twilio.start(), deepgram.start()]);
  worker = await WorkerdServer.create({
    MCP_AUTH_TOKEN: MCP_TOKEN,
    CARRIER: "twilio",
    CALLER_ID,
    USER_PHONE_NUMBER: USER_PHONE,
    TWILIO_ACCOUNT_SID: twilio.accountSid,
    TWILIO_AUTH_TOKEN: twilio.authToken,
    TWILIO_API_BASE_URL: twilio.baseUrl,
    DEEPGRAM_API_KEY: deepgram.apiKey,
    DEEPGRAM_STT_URL: deepgram.sttUrl,
    DEEPGRAM_TTS_URL: deepgram.ttsUrl,
  });
  await worker.start(STARTUP_MS - 5_000);
}, STARTUP_MS);

afterAll(async () => {
  await worker?.dispose();
  await Promise.all([twilio.stop(), deepgram.stop()]);
}, TEARDOWN_MS);

beforeEach(() => {
  twilio.reset();
});

afterEach((ctx) => {
  if (ctx.task.result?.state === "fail") console.error(`wrangler dev output:\n${worker.logs}`);
  expect(twilio.errors.splice(0)).toEqual([]);
  expect(deepgram.errors.splice(0)).toEqual([]);
  // Exceptions in the Worker, a Durable Object or a response stream may only show up here.
  expect(worker.logs).not.toMatch(/wrangler:error|uncaught/i);
});

describe("HTTP surface in workerd", () => {
  it("serves health and a status page that leaks no secrets", async () => {
    const health = await fetch(`${worker.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      ok: true,
      name: "operator",
      carrier: "twilio",
      speech: "deepgram",
    });

    const page = await fetch(`${worker.baseUrl}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).toContain("<html");
    expect(html).toContain(worker.baseUrl);
    for (const secret of [
      MCP_TOKEN,
      twilio.accountSid,
      twilio.authToken,
      deepgram.apiKey,
      CALLER_ID,
      USER_PHONE,
    ]) {
      expect(html).not.toContain(secret);
    }
  });

  it("authenticates MCP requests by header only", async () => {
    expect((await postMcp("ping", {}, { Authorization: "" })).status).toBe(401);
    expect((await postMcp("ping", {}, { Authorization: "Bearer wrong" })).status).toBe(401);
    const inQuery = await fetch(`${worker.baseUrl}/mcp?token=${MCP_TOKEN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(inQuery.status).toBe(400);
  });

  it("initializes and lists all seven tools", async () => {
    const { result: init } = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "workerd-live-test", version: "1.0.0" },
    });
    expect(init.protocolVersion).toBe("2025-06-18");
    expect(init.serverInfo.name).toBe("operator");

    const { result: list } = await rpc("tools/list");
    expect(list.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "dial",
      "speak",
      "listen",
      "press_keys",
      "handoff_to_user",
      "reclaim_call",
      "hangup",
    ]);
  });
});

describe("security boundary in workerd", () => {
  it("rejects forged webhooks and stream tokens before any Durable Object starts", async () => {
    const params = { CallSid: "CA1", CallStatus: "completed" };
    const callId = "call_neverPlaced";
    const webhookUrl = `${worker.baseUrl}/webhooks/twilio/status/${callId}?leg=callee`;
    const mediaUrl = `${worker.baseUrl.replace("http", "ws")}/ws/media/${callId}`;
    const before = await worker.durableObjectDatabases();

    const forged = await twilio.postSigned(webhookUrl, params, "Zm9yZ2VkLXNpZ25hdHVyZQ==");
    expect(forged.status).toBe(403);
    const unsigned = await fetch(webhookUrl, {
      method: "POST",
      body: new URLSearchParams(params),
    });
    expect(unsigned.status).toBe(403);

    const agentToken = await signStreamToken(callId, MCP_TOKEN, "agent");
    const otherSecret = await signStreamToken(callId, "not-the-secret", "agent");
    const otherCall = await signStreamToken("call_other", MCP_TOKEN, "agent");
    expect(await upgradeStatus(`${mediaUrl}/agent/not-a-token`)).toBe(403);
    expect(await upgradeStatus(`${mediaUrl}/agent/${otherSecret}`)).toBe(403);
    expect(await upgradeStatus(`${mediaUrl}/agent/${otherCall}`)).toBe(403);
    expect(await upgradeStatus(`${mediaUrl}/monitor/${agentToken}`)).toBe(403);

    // workerd creates a database for every object it starts, and none has appeared.
    expect(await worker.durableObjectDatabases()).toEqual(before);
    // The same webhook with a valid signature does get through, and does create one.
    expect((await twilio.postSigned(webhookUrl, params)).status).toBe(200);
    expect((await worker.durableObjectDatabases()).length).toBe(before.length + 1);
  });
});

describe("live calls in workerd", () => {
  it(
    "runs a full call: dial, greet, listen, press keys, hand off, reclaim and hang up",
    async () => {
      const { stt, tts } = deepgram;

      // 1. Dial over SSE. The call_id must arrive while the call is still in progress.
      const greeting = "Hi, this is an AI assistant calling for Sam.";
      const ivrMenu = "Welcome to Northwind Air. For existing bookings, press 1.";
      const dial = await callToolSse(
        "dial",
        { to: CALLEE, purpose: "Move a flight", greeting, timeout_s: 30 },
        "dial-progress"
      );
      const progress = await waitFor("the dialing notification", () => dial.messages[0]);
      expect(progress).toMatchObject({
        method: "notifications/progress",
        params: { progressToken: "dial-progress", progress: 0, total: 30 },
      });
      const callId = /^dialing:(call_[\w-]+)$/.exec(progress.params!.message)![1]!;

      const stream = await twilio.stream("agent");
      await waitFor("the greeting to finish playing", () => stream.marks[0]);
      expect(dial.messages.some((message) => message.result)).toBe(false);
      await stream.sendAudio(stt.utterance(ivrMenu));
      await dial.done;
      const response = dial.messages.at(-1)!;
      expect(response.result.isError).toBeFalsy();
      const dialed = JSON.parse(response.result.content[0].text) as ListenResult;
      expect(dialed).toMatchObject({
        call_id: callId,
        status: "speech",
        phase: "connected",
        transcript: ivrMenu,
        interrupted: false,
      });

      // workerd authenticated to Twilio, which called back on signed webhooks and a stream.
      const calleeLeg = twilio.legs[0]!;
      expect(calleeLeg.form.get("To")).toBe(CALLEE);
      expect(calleeLeg.form.get("From")).toBe(CALLER_ID);
      expect(dialed.events.map((e) => e.type)).toEqual(
        expect.arrayContaining(["dialing", "ringing", "answered"])
      );

      // workerd fetched the greeting from Deepgram and played exactly those bytes.
      const speak = deepgram.speakRequests.find((r) => r.text === greeting)!;
      expect(speak.contentType).toBe("application/json");
      expect(Object.fromEntries(speak.url.searchParams)).toEqual({
        model: "aura-2-thalia-en",
        encoding: "mulaw",
        sample_rate: "8000",
        container: "none",
      });
      expect(stream.playedAudio.length).toBeGreaterThan(0);
      expect(Buffer.from(stream.playedAudio)).toEqual(Buffer.from(tts.record(greeting).audio));

      // It authenticated the recognizer by subprotocol, the only way Workers can.
      const calleeStt = deepgram.sockets.at(-1)!;
      expect(calleeStt.protocols).toEqual(["token", deepgram.apiKey]);
      expect(Object.fromEntries(calleeStt.url.searchParams)).toMatchObject({
        encoding: "mulaw",
        sample_rate: "8000",
        interim_results: "true",
      });
      expect(calleeStt.audioBytes).toBeGreaterThanOrEqual(1200 * 8);

      // 2. Keypad tones, followed by what the callee says next.
      const connecting = "Got it. You are speaking with Maya.";
      const pressing = ok("press_keys", { call_id: callId, digits: "1w2#" });
      const dtmf = await waitFor("DTMF", () => stream.received.find((m) => m.event === "dtmf"));
      expect(dtmf).toEqual({
        event: "dtmf",
        streamSid: stream.streamId,
        dtmf: { digits: "1w2#" },
      });
      await stream.sendAudio(stt.utterance(connecting));
      expect(await pressing).toMatchObject({ status: "speech", transcript: connecting });

      // 3. Hand off. The user is screened, presses 1, and both sides are monitored.
      const summaryText = "Northwind Air needs you to verify your identity";
      const holdMessage = "One moment, I am bringing Sam onto the line.";
      const handingOff = ok<{ status: string }>("handoff_to_user", {
        call_id: callId,
        summary: summaryText,
        hold_message: holdMessage,
      });
      const { leg: userLeg, twiml: screenTwiml } = await twilio.userAnswers();
      expect(userLeg.form.get("To")).toBe(USER_PHONE);
      expect(screenTwiml).toContain(`${summaryText}. Press 1 to join the call.`);
      const conferenceTwiml = await twilio.userPressesDigit(userLeg, screenTwiml, "1");
      expect(xmlAttribute(conferenceTwiml, "Dial", "hangupOnStar")).toBe("true");
      expect(conferenceTwiml).toContain(`>operator-${callId}</Conference>`);
      expect((await handingOff).status).toBe("handed_off");

      const monitor = await twilio.stream("monitor");
      expect(stream.closed).toBe(true);
      const bridgeTwiml = twilio.updatesFor(calleeLeg)[0]!.get("Twiml")!;
      expect(bridgeTwiml).toContain(`>operator-${callId}</Conference>`);

      const socketsBefore = deepgram.sockets.length;
      const calleeLine = "Can you confirm your date of birth?";
      const userLine = "Sure, it is the fourth of May.";
      await monitor.sendAudio(generateSilenceMulaw(100), { track: "outbound" });
      const userStt = await waitFor("the user recognizer", () => deepgram.sockets[socketsBefore]);
      await monitor.sendAudio(stt.utterance(calleeLine));
      await waitFor("the callee line", () => stt.finals.includes(calleeLine));
      await monitor.sendAudio(stt.utterance(userLine), { track: "outbound" });
      await waitFor("the user line", () => stt.finals.includes(userLine));
      const overheard = await ok("listen", { call_id: callId, silence_ms: 300 });
      expect(overheard.status).toBe("in_handoff");
      expect(overheard.transcript).toBe(`[callee]: ${calleeLine}\n[user]: ${userLine}`);

      const blocked = await callTool("speak", { call_id: callId, text: "Hello?" });
      expect(blocked.isError).toBe(true);
      expect(blocked.text).toContain("reclaim_call()");

      // 4. The user presses *, and a waiting listen() learns that the call is back.
      const waiting = ok("listen", { call_id: callId, timeout_s: 20 });
      await sleep(100);
      twilio.streamConnectDelayMs = 200;
      await twilio.userPressesStar(userLeg, conferenceTwiml);
      const reclaimed = await waiting;
      expect(reclaimed).toMatchObject({ status: "reclaimed", phase: "connected" });
      expect(reclaimed.events).toContainEqual(
        expect.objectContaining({ type: "reclaimed", detail: "star_key" })
      );
      await waitFor("the user recognizer to close", () => userStt.closed);

      // reclaim_call after an automatic reclaim is harmless, and the agent can talk again.
      const announcement = "Hi, I am back on the line.";
      const announcing = ok("reclaim_call", {
        call_id: callId,
        announcement,
        wait_for_reply: false,
      });
      const newStream = await twilio.stream("agent", 1);
      expect((await announcing).phase).toBe("connected");
      expect(Buffer.from(newStream.playedAudio)).toEqual(
        Buffer.from(tts.record(announcement).audio)
      );
      const question = "Is there anything else you need?";
      const speaking = ok("speak", { call_id: callId, text: question });
      await waitFor("the agent to finish speaking", () => newStream.marks[1]);
      await newStream.sendAudio(stt.utterance("No, you are all set."));
      expect(await speaking).toMatchObject({
        status: "speech",
        transcript: "No, you are all set.",
      });
      expect(monitor.received).toEqual([]);

      // 5. Hang up, and read the summary back.
      const farewell = "Thank you Maya, goodbye.";
      const ended = await ok<CallSummary>("hangup", { call_id: callId, farewell });
      expect(ended).toMatchObject({ phase: "ended", end_reason: "agent_hangup" });
      expect(twilio.updatesFor(calleeLeg).at(-1)!.get("Status")).toBe("completed");
      await waitFor("the media stream to close", () => newStream.closed);
      await waitFor("the recognizer to close", () => calleeStt.closed);
      expect(calleeStt.controls).toContain("CloseStream");

      const summary = await readSummary(callId);
      expect(summary).toMatchObject({
        call_id: callId,
        to: CALLEE,
        from: CALLER_ID,
        carrier: "twilio",
        purpose: "Move a flight",
        phase: "ended",
        end_reason: "agent_hangup",
      });
      expect(summary.transcript.map((t) => [t.speaker, t.text])).toEqual([
        ["agent", greeting],
        ["callee", ivrMenu],
        ["callee", connecting],
        ["agent", holdMessage],
        ["callee", calleeLine],
        ["user", userLine],
        ["agent", announcement],
        ["agent", question],
        ["callee", "No, you are all set."],
        ["agent", farewell],
      ]);

      // 6. That read could have come from memory. After a restart, only SQLite has it.
      await worker.kill();
      await worker.start(STARTUP_MS);
      expect(await readSummary(callId)).toEqual(summary);
    },
    TEST_MS + TEARDOWN_MS + STARTUP_MS
  );

  it(
    "cancels the speech download when the callee interrupts",
    async () => {
      const { stream, callId } = await startConnectedCall();
      const request = "I would like to move the Friday delivery to Monday, if that is possible.";
      const interruption = "Sorry, who is calling please?";
      const playedBefore = stream.mediaCount;
      deepgram.tts.paceNext(300, 10);
      const speaking = ok("speak", { call_id: callId, text: request });
      await waitFor("speech to start streaming", () => stream.mediaCount >= playedBefore + 5);
      await stream.sendAudio(deepgram.stt.utterance(interruption, 1600), { paceMs: 10 });
      const interrupted = await speaking;

      expect(interrupted).toMatchObject({
        status: "speech",
        interrupted: true,
        transcript: interruption,
      });
      const clearIndex = stream.received.findIndex((m) => m.event === "clear");
      expect(clearIndex).toBeGreaterThan(0);
      expect(stream.received.slice(clearIndex).filter((m) => m.event === "media")).toEqual([]);
      const download = deepgram.speakRequests.find((r) => r.text === request)!;
      await waitFor("workerd to drop the download", () => download.aborted);
      const synthesis = deepgram.tts.record(request);
      expect(synthesis.audio.length).toBeLessThan(synthesis.plannedBytes);
      await ok("hangup", { call_id: callId });
    },
    TEST_MS
  );

  it(
    "keeps transcribing after the recognizer connection drops",
    async () => {
      const { stream, callId, sttSocket } = await startConnectedCall();
      const socketsBefore = deepgram.sockets.length;
      sttSocket.drop();
      const listening = ok("listen", { call_id: callId, timeout_s: 15 });
      await waitFor("the recognizer to reconnect", () => deepgram.sockets[socketsBefore]);
      await stream.sendAudio(deepgram.stt.utterance("Are you still there?"));
      expect(await listening).toMatchObject({
        status: "speech",
        transcript: "Are you still there?",
      });
      await ok("hangup", { call_id: callId });
    },
    TEST_MS
  );

  it(
    "ends the call when the callee's stream drops and Twilio reports it completed",
    async () => {
      const { stream, callId } = await startConnectedCall();
      const listening = ok("listen", { call_id: callId, timeout_s: 15 });
      stream.terminate();
      await twilio.postStatus(twilio.legs[0]!, "completed");
      expect(await listening).toMatchObject({ status: "ended", end_reason: "completed" });
      expect((await readSummary(callId)).phase).toBe("ended");
    },
    TEST_MS
  );

  it(
    "can still hang up the carrier leg of a call that was live when workerd died",
    async () => {
      const { callId } = await startConnectedCall();
      await worker.kill();
      await worker.start(STARTUP_MS);

      const speak = await callTool("speak", { call_id: callId, text: "Hello?" });
      expect(speak.isError).toBe(true);
      expect(speak.text).toContain("no longer live");

      const calleeLeg = twilio.legs[0]!;
      const ended = await ok<CallSummary>("hangup", { call_id: callId });
      expect(ended).toMatchObject({
        call_id: callId,
        to: CALLEE,
        phase: "ended",
        end_reason: "agent_hangup_after_restart",
      });
      expect(twilio.updatesFor(calleeLeg).map((form) => form.get("Status"))).toEqual(["completed"]);
      expect(await readSummary(callId)).toEqual(ended);
    },
    TEST_MS + TEARDOWN_MS + STARTUP_MS
  );

  it(
    "does not lose speech when a client disconnects mid-listen",
    async () => {
      const { stream, callId } = await startConnectedCall();

      const ac = new AbortController();
      const abandoned = fetch(`${worker.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${MCP_TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: nextId++,
          method: "tools/call",
          params: {
            name: "listen",
            arguments: { call_id: callId, timeout_s: 15 },
            _meta: { progressToken: "disconnect-probe" },
          },
        }),
        signal: ac.signal,
      }).catch(() => undefined);

      await sleep(150);
      ac.abort();
      await abandoned;
      await sleep(150);

      // Callee speaks after the client disconnected and before the next listen() call.
      const line = "Your confirmation code is 7492.";
      await stream.sendAudio(deepgram.stt.utterance(line));
      await sleep(200);

      const heard = await ok("listen", { call_id: callId, timeout_s: 5 });
      expect(heard).toMatchObject({ status: "speech", transcript: line });
      await ok("hangup", { call_id: callId });
    },
    TEST_MS
  );
});
