import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { parseConfig, type EnvRecord } from "../../src/config.js";
import { startNodeServer, type RunningNodeServer } from "../../src/runtimes/node/server.js";
import { signStreamToken } from "../../src/security/auth.js";
import { computeTwilioSignature } from "../../src/security/twilio-sig.js";
import type { CallSummary, ListenResult } from "../../src/types.js";
import {
  FakeMediaStream,
  FakeTwilio,
  sleep,
  waitFor,
  xmlAttribute,
} from "./helpers/fake-carriers.js";
import { FakeSttProvider, FakeTtsProvider } from "./helpers/fake-speech.js";

const MCP_TOKEN = "chaos-mcp-token-0123456789abcdef";
const CALLER_ID = "+14155550100";
const USER_PHONE = "+14155550199";

interface ToolResponse {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
}

class McpClient {
  private nextId = 1;

  constructor(private readonly baseUrl: string) {}

  async call(tool: string, args: Record<string, unknown>): Promise<ToolResponse> {
    const response = await fetch(`${this.baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${MCP_TOKEN}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method: "tools/call",
        params: { name: tool, arguments: args },
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { result: ToolResponse };
    return body.result;
  }

  ok<T = ListenResult>(tool: string, args: Record<string, unknown>): Promise<T> {
    const parsed = this.call(tool, args).then((result) => {
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      return JSON.parse(result.content[0]!.text!) as T;
    });
    parsed.catch(() => undefined);
    return parsed;
  }
}

interface MultiLeg {
  sid: string;
  to: string;
  form: URLSearchParams;
  stream?: FakeMediaStream;
}

/**
 * Multi-call-aware Fake Twilio server: tracks streams per leg so 10+ calls can run
 * simultaneously on one Dialtone Node server without closing each other's streams.
 */
class MultiCallFakeTwilio {
  readonly accountSid = "ACmulti0000000000000000000000000";
  readonly authToken = "multi-twilio-auth-token-tests";
  readonly legs = new Map<string, MultiLeg>();
  readonly legsByTo = new Map<string, MultiLeg>();
  readonly errors: unknown[] = [];
  baseUrl = "";
  private readonly pendingWork = new Set<Promise<void>>();
  private legCounter = 0;
  private streamCounter = 0;
  private readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const { status, payload } = this.handleRest(req.url ?? "/", req.headers.authorization, body);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
  });

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const leg of this.legs.values()) {
      leg.stream?.terminate();
    }
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handleRest(
    reqPath: string,
    auth: string | undefined,
    body: string
  ): { status: number; payload: unknown } {
    const expectedAuth = `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString("base64")}`;
    if (auth !== expectedAuth) {
      return { status: 401, payload: { message: "Authenticate" } };
    }
    const form = new URLSearchParams(body);
    const base = `/2010-04-01/Accounts/${this.accountSid}/Calls`;

    if (reqPath === `${base}.json`) {
      const sid = `CA${String(++this.legCounter).padStart(32, "0")}`;
      const to = form.get("To") ?? "";
      const leg: MultiLeg = { sid, to, form };
      this.legs.set(sid, leg);
      this.legsByTo.set(to, leg);

      const twiml = form.get("Twiml");
      if (twiml) {
        this.runAsync(async () => {
          await this.postStatus(leg, "ringing");
          await this.postStatus(leg, "in-progress");
          const streamUrl = xmlAttribute(twiml, "Stream", "url");
          if (!streamUrl) throw new Error(`Missing Stream url in TwiML: ${twiml}`);
          const streamSid = `MZ${String(++this.streamCounter).padStart(32, "0")}`;
          leg.stream = await FakeMediaStream.connect(streamUrl, streamSid, leg.sid, "twilio");
        });
      }
      return { status: 201, payload: { sid, status: "queued" } };
    }

    const match = new RegExp(`^${base}/(CA[0-9]+)\\.json$`).exec(reqPath);
    if (!match) return { status: 404, payload: { message: "Not found" } };
    const leg = this.legs.get(match[1]!);
    if (!leg) return { status: 404, payload: { message: "Call not found" } };

    if (form.get("Status") === "completed") {
      this.runAsync(async () => {
        if (leg.stream && !leg.stream.closed) {
          await leg.stream.close();
        }
        await this.postStatus(leg, "completed");
      });
    }
    return { status: 200, payload: { sid: leg.sid } };
  }

  private runAsync(work: () => Promise<void>): void {
    const p = work()
      .catch((err: unknown) => {
        this.errors.push(err);
      })
      .finally(() => {
        this.pendingWork.delete(p);
      });
    this.pendingWork.add(p);
  }

  async drain(): Promise<void> {
    while (this.pendingWork.size > 0) {
      await Promise.all(Array.from(this.pendingWork));
    }
  }

  async postStatus(leg: MultiLeg, status: string): Promise<Response> {
    const url = leg.form.get("StatusCallback")!;
    const params = { CallSid: leg.sid, CallStatus: status };
    const signature = await computeTwilioSignature(this.authToken, url, params);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature": signature,
      },
      body: new URLSearchParams(params).toString(),
    });
    if (res.status !== 200) {
      throw new Error(`Status ${status} for ${leg.sid} returned HTTP ${res.status}`);
    }
    return res;
  }

  async waitForStream(to: string): Promise<FakeMediaStream> {
    return waitFor(`stream for ${to}`, () => this.legsByTo.get(to)?.stream, 10_000);
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startDialtone(env: EnvRecord): Promise<{
  server: RunningNodeServer;
  mcp: McpClient;
  stt: FakeSttProvider;
  tts: FakeTtsProvider;
}> {
  const stt = new FakeSttProvider();
  const tts = new FakeTtsProvider();
  const config = parseConfig({
    MCP_AUTH_TOKEN: MCP_TOKEN,
    CALLER_ID,
    USER_PHONE_NUMBER: USER_PHONE,
    DEEPGRAM_API_KEY: "unused-in-tests",
    ...env,
  });
  const server = await startNodeServer({
    config,
    host: "127.0.0.1",
    port: 0,
    sttProvider: stt,
    ttsProvider: tts,
  });
  config.publicBaseUrl = server.baseUrl;
  cleanups.push(async () => {
    for (const call of await server.manager.listCalls()) {
      if (call.phase !== "ended") {
        await server.manager.hangup({ call_id: call.call_id }).catch(() => undefined);
      }
    }
    server.server.closeAllConnections();
    await server.close();
  });
  return { server, mcp: new McpClient(server.baseUrl), stt, tts };
}

async function startSingleTwilioHarness() {
  const twilio = await new FakeTwilio().start();
  const dialtone = await startDialtone({
    CARRIER: "twilio",
    TWILIO_ACCOUNT_SID: twilio.accountSid,
    TWILIO_AUTH_TOKEN: twilio.authToken,
    TWILIO_API_BASE_URL: twilio.baseUrl,
  });
  // Push AFTER startDialtone so reverse cleanup stops twilio before closing Dialtone HTTP server.
  cleanups.push(async () => {
    await sleep(30);
    await twilio.stop();
    expect(twilio.errors).toEqual([]);
  });
  return { twilio, ...dialtone };
}

function upgradeStatus(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.on("open", () => {
      ws.terminate();
      resolve(101);
    });
    ws.on("unexpected-response", (req, res) => {
      resolve(res.statusCode ?? 0);
      req.destroy();
    });
    ws.on("error", reject);
  });
}

describe("Chaos, concurrency, duplicate webhook, and failure-injection suite", () => {
  it("runs 10 concurrent live calls in parallel with zero cross-talk and clean summaries", async () => {
    const twilio = await new MultiCallFakeTwilio().start();
    const { mcp, stt } = await startDialtone({
      CARRIER: "twilio",
      TWILIO_ACCOUNT_SID: twilio.accountSid,
      TWILIO_AUTH_TOKEN: twilio.authToken,
      TWILIO_API_BASE_URL: twilio.baseUrl,
    });
    cleanups.push(async () => {
      await twilio.drain();
      await twilio.stop();
      expect(twilio.errors).toEqual([]);
    });

    const CALL_COUNT = 10;
    const indices = Array.from({ length: CALL_COUNT }, (_, i) => i);

    const summaries = await Promise.all(
      indices.map(async (i) => {
        const to = `+141555502${String(i).padStart(2, "0")}`;
        const greetLine = `Desk ${i} answering for order ${2000 + i}.`;
        const agentLine = `Hello desk ${i}, checking ticket CODE-${i}.`;
        const replyLine = `Ticket CODE-${i} is confirmed on desk ${i}.`;
        const dtmfDigits = `${i}#`;
        const dtmfReply = `Option ${i} recorded for desk ${i}.`;

        const dialing = mcp.ok("dial", { to, purpose: `Concurrent call ${i}`, timeout_s: 15 });
        const stream = await twilio.waitForStream(to);
        await stream.sendAudio(stt.utterance(greetLine, 600));
        const dialed = await dialing;
        expect(dialed.status).toBe("speech");
        expect(dialed.transcript).toBe(greetLine);

        const callId = dialed.call_id;

        const speaking = mcp.ok("speak", { call_id: callId, text: agentLine, timeout_s: 15 });
        await waitFor(`mark on call ${i}`, () => stream.marks.length >= 1, 10_000);
        await stream.sendAudio(stt.utterance(replyLine, 600));
        const spoke = await speaking;
        expect(spoke.status).toBe("speech");
        expect(spoke.transcript).toBe(replyLine);

        const pressing = mcp.ok("press_keys", { call_id: callId, digits: dtmfDigits, timeout_s: 15 });
        const dtmfMsg = await waitFor(
          `dtmf on call ${i}`,
          () => stream.received.find((m) => m.event === "dtmf"),
          10_000
        );
        expect(dtmfMsg.dtmf?.digits).toBe(dtmfDigits);
        await stream.sendAudio(stt.utterance(dtmfReply, 600));
        const pressed = await pressing;
        expect(pressed.status).toBe("speech");
        expect(pressed.transcript).toBe(dtmfReply);

        const summary = await mcp.ok<CallSummary>("hangup", { call_id: callId });
        await waitFor(`stream close on call ${i}`, () => stream.closed, 10_000);

        return { i, to, callId, greetLine, agentLine, replyLine, dtmfReply, summary };
      })
    );

    // 10 distinct call IDs, zero dropped calls, zero transcript cross-talk
    const callIds = new Set(summaries.map((s) => s.callId));
    expect(callIds.size).toBe(CALL_COUNT);

    for (const item of summaries) {
      expect(item.summary.phase).toBe("ended");
      expect(item.summary.end_reason).toBe("agent_hangup");
      expect(item.summary.to).toBe(item.to);
      expect(item.summary.transcript.map((t) => [t.speaker, t.text])).toEqual([
        ["callee", item.greetLine],
        ["agent", item.agentLine],
        ["callee", item.replyLine],
        ["callee", item.dtmfReply],
      ]);

      // Confirm no phrase from any other call leaked into this call's transcript
      const joined = item.summary.transcript.map((t) => t.text).join(" ");
      for (const other of summaries) {
        if (other.i === item.i) continue;
        expect(joined).not.toContain(`CODE-${other.i}`);
        expect(joined).not.toContain(`Desk ${other.i}`);
      }
    }
  }, 25_000);

  it("handles duplicate status webhooks, duplicate handoff-gather webhooks, and out-of-order completed after hangup", async () => {
    const { twilio, server, mcp, stt } = await startSingleTwilioHarness();
    const dialing = mcp.ok("dial", { to: "+14155550123", purpose: "Webhook idempotency check" });
    const stream = await twilio.stream("agent");
    await stream.sendAudio(stt.utterance("Hello, support desk."));
    const dialed = await dialing;
    const callId = dialed.call_id;
    const calleeLeg = twilio.legs[0]!;
    const statusUrl = calleeLeg.form.get("StatusCallback")!;

    // Duplicate ringing x3 and in-progress x3 must return 200 and leave call connected
    for (let i = 0; i < 3; i++) {
      const r1 = await twilio.postSigned(statusUrl, { CallSid: calleeLeg.sid, CallStatus: "ringing" });
      expect(r1.status).toBe(200);
    }
    for (let i = 0; i < 3; i++) {
      const r2 = await twilio.postSigned(statusUrl, {
        CallSid: calleeLeg.sid,
        CallStatus: "in-progress",
      });
      expect(r2.status).toBe(200);
    }
    expect((await server.manager.getCallSummary(callId))!.phase).toBe("connected");

    // Duplicate handoff-gather webhooks (user declines with "2", delivered 3 times)
    const handingOff = mcp.ok<{ status: string }>("handoff_to_user", {
      call_id: callId,
      summary: "Confirm account details",
    });
    const { leg: userLeg, twiml: screenTwiml } = await twilio.userAnswers();
    const gatherUrl = xmlAttribute(screenTwiml, "Gather", "action")!;
    const gatherResponses = await Promise.all([
      twilio.postSigned(gatherUrl, { CallSid: userLeg.sid, CallStatus: "in-progress", Digits: "2" }),
      twilio.postSigned(gatherUrl, { CallSid: userLeg.sid, CallStatus: "in-progress", Digits: "2" }),
      twilio.postSigned(gatherUrl, { CallSid: userLeg.sid, CallStatus: "in-progress", Digits: "2" }),
    ]);
    for (const res of gatherResponses) {
      expect(res.status).toBe(200);
    }
    expect((await handingOff).status).toBe("handoff_declined");
    expect((await server.manager.getCallSummary(callId))!.phase).toBe("connected");

    // Hang up cleanly, then send duplicate completed x3 webhooks out-of-order after hangup
    const summary = await mcp.ok<CallSummary>("hangup", { call_id: callId });
    expect(summary.phase).toBe("ended");
    expect(summary.end_reason).toBe("agent_hangup");

    for (let i = 0; i < 3; i++) {
      const dupCompleted = await twilio.postSigned(statusUrl, {
        CallSid: calleeLeg.sid,
        CallStatus: "completed",
      });
      expect(dupCompleted.status).toBe(200);
    }

    // Also deliver a late handoff-gather after call ended -> must return Hangup TwiML, not crash
    const lateGather = await twilio.postSigned(gatherUrl, {
      CallSid: userLeg.sid,
      CallStatus: "in-progress",
      Digits: "1",
    });
    expect(lateGather.status).toBe(200);
    const lateGatherBody = await lateGather.text();
    expect(lateGatherBody).toContain("<Hangup/>");
    expect(lateGatherBody).not.toContain("<Conference");

    const finalSummary = (await server.manager.getCallSummary(callId))!;
    expect(finalSummary.phase).toBe("ended");
    expect(finalSummary.end_reason).toBe("agent_hangup");
  });

  it("recovers cleanly from abrupt media WebSocket drop mid-TTS and mid-listen", async () => {
    const { twilio, server, mcp, stt, tts } = await startSingleTwilioHarness();
    const dialing = mcp.ok("dial", { to: "+14155550123", purpose: "WebSocket drop recovery" });
    const stream1 = await twilio.stream("agent");
    await stream1.sendAudio(stt.utterance("Hello, go ahead."));
    const dialed = await dialing;
    const callId = dialed.call_id;

    // 1. Abruptly terminate carrier WebSocket mid-TTS (no close handshake, no mark ack)
    tts.paceNext(150, 15);
    const speakStarted = Date.now();
    const speaking = mcp.ok("speak", {
      call_id: callId,
      text: "This is a long sentence that will lose its socket partway through streaming.",
      wait_for_reply: false,
    });
    await waitFor("TTS frames to start", () => stream1.mediaCount >= 3);
    stream1.terminate();

    // speak() must resolve promptly rather than hanging waiting for a mark timeout
    const spokeResult = await speaking;
    expect(Date.now() - speakStarted).toBeLessThan(1500);
    expect(spokeResult.phase).toBe("connected");

    // 2. Start listen() while socket is down, then reconnect a fresh agent WebSocket mid-listen
    const listening = mcp.ok("listen", { call_id: callId, timeout_s: 8 });
    await sleep(80);
    const reconnectToken = await signStreamToken(callId, MCP_TOKEN, "agent");
    const wsBase = server.baseUrl.replace("http:", "ws:");
    const stream2 = await FakeMediaStream.connect(
      `${wsBase}/ws/media/${callId}/agent/${encodeURIComponent(reconnectToken)}`,
      "MZreconnected00000000000000000001",
      twilio.legs[0]!.sid,
      "twilio"
    );
    cleanups.push(async () => {
      if (!stream2.closed) stream2.terminate();
    });

    await stream2.sendAudio(stt.utterance("We are back on the line."));
    const heard = await listening;
    expect(heard.status).toBe("speech");
    expect(heard.transcript).toBe("We are back on the line.");

    // 3. Reconnected socket can still speak and hang up cleanly
    const speakingAgain = mcp.ok("speak", {
      call_id: callId,
      text: "Great, thanks for reconnecting.",
      wait_for_reply: false,
    });
    await waitFor("mark on reconnected socket", () => stream2.marks.length >= 1);
    await speakingAgain;

    const summary = await mcp.ok<CallSummary>("hangup", { call_id: callId });
    expect(summary.phase).toBe("ended");
    expect(summary.end_reason).toBe("agent_hangup");
  });

  it("survives abrupt HTTP client disconnect mid-SSE stream with zero unhandled rejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(async () => {
      process.off("unhandledRejection", onUnhandled);
    });

    const { twilio, server, mcp, stt } = await startSingleTwilioHarness();
    const dialing = mcp.ok("dial", { to: "+14155550123", purpose: "SSE abort resilience" });
    const stream = await twilio.stream("agent");
    await stream.sendAudio(stt.utterance("Hello, front desk speaking, how can I help?"));
    const dialed = await dialing;
    const callId = dialed.call_id;

    // Start a long SSE listen() and abort the client fetch mid-flight after 150 ms
    const abortController = new AbortController();
    const abortTimer = setTimeout(() => abortController.abort(), 150);
    let aborted = false;
    try {
      const res = await fetch(`${server.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: `Bearer ${MCP_TOKEN}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 901,
          method: "tools/call",
          params: {
            name: "listen",
            arguments: { call_id: callId, timeout_s: 15 },
            _meta: { progressToken: "sse-abort-token" },
          },
        }),
        signal: abortController.signal,
      });
      // Drain until aborted
      const reader = res.body?.getReader();
      if (reader) {
        while (true) {
          const { done } = await reader.read();
          if (done) break;
        }
      }
    } catch (err) {
      aborted = true;
      expect((err as Error).name).toBe("AbortError");
    } finally {
      clearTimeout(abortTimer);
    }
    expect(aborted).toBe(true);

    // Server remains healthy immediately after SSE abort
    const health = await fetch(`${server.baseUrl}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, name: "dialtone" });

    // Callee speaks AFTER the client disconnected and BEFORE the next listen() starts.
    // The abandoned listener must have exited without consuming the transcript cursor.
    await sleep(60);
    await stream.sendAudio(stt.utterance("Your appointment is confirmed for Tuesday at three."));
    await sleep(120);

    const heard = await mcp.ok("listen", { call_id: callId, timeout_s: 0 });
    expect(heard.status).toBe("speech");
    expect(heard.transcript).toBe("Your appointment is confirmed for Tuesday at three.");

    await mcp.ok("hangup", { call_id: callId });
    await sleep(50);
    expect(unhandled).toEqual([]);
  });

  it("handles malformed URL percent-encoding, invalid JSON, empty batch, and wrong HTTP methods safely", async () => {
    const { server } = await startSingleTwilioHarness();
    const authHeaders = {
      Authorization: `Bearer ${MCP_TOKEN}`,
      "Content-Type": "application/json",
    };

    // Malformed percent-encoding on webhook path -> 400 (not 500)
    const badWebhook = await fetch(`${server.baseUrl}/webhooks/twilio/status/%E0%A4%A`, {
      method: "POST",
      body: "CallStatus=completed",
    });
    expect(badWebhook.status).toBe(400);
    expect(await badWebhook.json()).toMatchObject({ error: expect.stringMatching(/encoding/i) });

    // Malformed percent-encoding on WebSocket upgrade path -> 400 (not 500)
    const wsBase = server.baseUrl.replace("http:", "ws:");
    expect(await upgradeStatus(`${wsBase}/ws/media/%E0%A4%A/agent/tok`)).toBe(400);

    // Invalid JSON on /mcp -> 400 with JSON-RPC -32700 Parse error
    const badJson = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: "{not-valid-json",
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700 },
    });

    // Empty batch [] on /mcp -> 400 with JSON-RPC -32600 Invalid Request
    const emptyBatch = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: "[]",
    });
    expect(emptyBatch.status).toBe(400);
    expect(await emptyBatch.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600 },
    });

    // Non-object JSON primitive on /mcp -> 400 with JSON-RPC -32600
    const primitiveBody = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify("hello"),
    });
    expect(primitiveBody.status).toBe(400);
    expect(await primitiveBody.json()).toMatchObject({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600 },
    });

    // Wrong HTTP methods on /mcp -> 405 Method Not Allowed with Allow header
    for (const method of ["GET", "PUT", "PATCH"] as const) {
      const wrongMethod = await fetch(`${server.baseUrl}/mcp`, {
        method,
        headers: { Authorization: `Bearer ${MCP_TOKEN}` },
      });
      expect(wrongMethod.status, `${method} /mcp`).toBe(405);
      expect(wrongMethod.headers.get("allow")).toContain("POST");
    }

    // DELETE /mcp is allowed by stateless MCP Streamable HTTP -> 204
    const deleteMcp = await fetch(`${server.baseUrl}/mcp`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${MCP_TOKEN}` },
    });
    expect(deleteMcp.status).toBe(204);

    // Unknown routes and disallowed webhook methods -> 404
    const unknownRoute = await fetch(`${server.baseUrl}/does-not-exist`);
    expect(unknownRoute.status).toBe(404);
    const deleteWebhook = await fetch(`${server.baseUrl}/webhooks/twilio/status/call_123`, {
      method: "DELETE",
    });
    expect(deleteWebhook.status).toBe(404);
  });
});
