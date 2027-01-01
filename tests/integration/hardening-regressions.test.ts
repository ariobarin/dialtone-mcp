import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig, validateDestinationNumber } from "../../src/config.js";
import { CallRoom, type MediaSocketLike } from "../../src/core/call-room.js";
import { handleMcpHttpRequest } from "../../src/mcp/protocol.js";
import { CallManager } from "../../src/core/call-manager.js";
import { startNodeServer, type RunningNodeServer } from "../../src/runtimes/node/server.js";
import { TwilioCarrier } from "../../src/carriers/twilio.js";
import { TelnyxCarrier } from "../../src/carriers/telnyx.js";
import type { CarrierAdapter } from "../../src/carriers/types.js";
import type { SttProvider, SttSession, SttSessionHandlers, TtsProvider } from "../../src/speech/types.js";
import type { OperatorConfig } from "../../src/types.js";

function baseConfig(overrides: Partial<OperatorConfig> = {}): OperatorConfig {
  return {
    mcpAuthToken: "secret-test-token-1234567890",
    publicBaseUrl: "https://operator.example.com",
    carrier: "twilio",
    callerId: "+14155550100",
    userPhoneNumber: "+14155550101",
    handoffCallerId: "+14155550100",
    twilio: {
      accountSid: "AC123456",
      authToken: "twilio-auth-secret",
      apiBaseUrl: "https://api.twilio.com",
      dtmfMode: "websocket",
    },
    deepgramApiKey: "dg-secret",
    deepgramSttUrl: "wss://api.deepgram.com/v1/listen",
    deepgramTtsUrl: "https://api.deepgram.com/v1/speak",
    ttsVoice: "aura-2-thalia-en",
    allowedCountries: ["US", "CA"],
    blockedNumbers: [],
    maxCallDurationS: 3600,
    verifyWebhookSignatures: true,
    port: 0,
    ...overrides,
  };
}

function makeFakeCarrier(overrides: Partial<CarrierAdapter> = {}): CarrierAdapter & {
  hangups: string[];
  dials: number;
  userDials: number;
  bridges: number;
} {
  let nextUserId = 1;
  const carrier: CarrierAdapter & {
    hangups: string[];
    dials: number;
    userDials: number;
    bridges: number;
  } = {
    name: "twilio",
    hangups: [],
    dials: 0,
    userDials: 0,
    bridges: 0,
    async dialCallee() {
      carrier.dials++;
      return { providerCallId: "CA_CALLEE_1" };
    },
    async dialUserForHandoff() {
      carrier.userDials++;
      return { userProviderCallId: `CA_USER_${nextUserId++}` };
    },
    async bridgeCalleeToConference() {
      carrier.bridges++;
      return { conferenceId: "CF_1" };
    },
    async reclaimCalleeFromConference() {},
    async hangupLeg(id: string) {
      carrier.hangups.push(id);
    },
    async verifyWebhookSignature() {
      return true;
    },
    async handleWebhook() {
      return { status: 200, contentType: "text/xml", body: "<Response/>", events: [] };
    },
    parseMediaMessage(raw: string) {
      const parsed = JSON.parse(raw);
      if (parsed.kind === "audio" && Array.isArray(parsed.payloadMulaw)) {
        return { ...parsed, payloadMulaw: Uint8Array.from(parsed.payloadMulaw) };
      }
      return parsed;
    },
    formatOutboundAudio(streamId, mulaw) {
      return JSON.stringify({ event: "media", streamId, bytes: mulaw.length });
    },
    formatClearAudio(streamId) {
      return JSON.stringify({ event: "clear", streamId });
    },
    formatMark(streamId, name) {
      return JSON.stringify({ event: "mark", streamId, name });
    },
    formatOutboundDtmf(streamId, digits) {
      return JSON.stringify({ event: "dtmf", streamId, digits });
    },
    ...overrides,
  };
  return carrier;
}

function makeFakeSocket(): MediaSocketLike & { sent: string[]; closed: boolean } {
  const sock = {
    sent: [] as string[],
    closed: false,
    send(data: string) {
      sock.sent.push(data);
    },
    close() {
      sock.closed = true;
    },
  };
  return sock;
}

describe("Adversarial review regressions", () => {
  const servers: RunningNodeServer[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it("1. failed greeting TTS during dial still returns call_id and error event instead of stranding a live call", async () => {
    const carrier = makeFakeCarrier();
    const stt: SttProvider = {
      async openStream() {
        return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
      },
    };
    const failingTts: TtsProvider = {
      async *synthesizeMulaw() {
        throw new Error("Deepgram 429 rate limited");
      },
    };
    const room = new CallRoom({
      callId: "call_greet_fail",
      config: baseConfig(),
      carrier,
      sttProvider: stt,
      ttsProvider: failingTts,
    });

    const dialPromise = room.dial({
      to: "+14155550199",
      purpose: "Support check",
      greeting: "Hello there",
      timeout_s: 10,
    });

    await new Promise((r) => setTimeout(r, 20));
    const sock = makeFakeSocket();
    room.attachMediaSocket(sock, "agent");
    room.handleMediaMessage(JSON.stringify({ kind: "start", streamId: "MZ_1", tracks: ["inbound"] }));

    const result = await dialPromise;
    expect(result.call_id).toBe("call_greet_fail");
    expect(result.phase).toBe("connected");
    expect(result.events.some((e) => e.type === "error" && e.detail?.includes("429"))).toBe(true);

    // Agent can cleanly hang up using the returned call_id
    await room.hangup({ call_id: result.call_id });
    expect(carrier.hangups).toContain("CA_CALLEE_1");
  });

  it("2 & 3. callee hangup during handoff hangs up user leg and never revives the ended call", async () => {
    const carrier = makeFakeCarrier();
    const stt: SttProvider = {
      async openStream() {
        return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
      },
    };
    const slowTts: TtsProvider = {
      async *synthesizeMulaw() {
        await new Promise((r) => setTimeout(r, 60));
        yield new Uint8Array(160).fill(0xff);
      },
    };
    const room = new CallRoom({
      callId: "call_no_revive",
      config: baseConfig(),
      carrier,
      sttProvider: stt,
      ttsProvider: slowTts,
    });

    await room.dial({ to: "+14155550199", purpose: "Test", wait_for_answer: false });
    const sock = makeFakeSocket();
    room.attachMediaSocket(sock, "agent");
    room.handleMediaMessage(JSON.stringify({ kind: "start", streamId: "MZ_1", tracks: ["inbound"] }));

    // Start handoff with hold_message, then callee hangs up mid-hold_message
    const handoffPromise = room.handoffToUser({
      call_id: "call_no_revive",
      summary: "Verify identity",
      hold_message: "One second please",
      timeout_s: 10,
    });
    await new Promise((r) => setTimeout(r, 15));
    await room.handleCarrierEvent({
      kind: "call_status",
      callId: "call_no_revive",
      leg: "callee",
      providerCallId: "CA_CALLEE_1",
      status: "completed",
    });

    const handoffRes = await handoffPromise;
    expect(handoffRes.status).toBe("ended");
    expect(room.currentPhase).toBe("ended");
    expect(carrier.userDials).toBe(0);

    // Also test: ended call rejects new media sockets immediately
    const lateSock = makeFakeSocket();
    room.attachMediaSocket(lateSock, "agent");
    expect(lateSock.closed).toBe(true);
  });

  it("3b. callee hangup while user is in conference hangs up user leg automatically", async () => {
    const carrier = makeFakeCarrier();
    const stt: SttProvider = {
      async openStream() {
        return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
      },
    };
    const tts: TtsProvider = {
      async *synthesizeMulaw() {
        yield new Uint8Array(160).fill(0xff);
      },
    };
    const room = new CallRoom({
      callId: "call_orphan_user",
      config: baseConfig(),
      carrier,
      sttProvider: stt,
      ttsProvider: tts,
    });

    await room.dial({ to: "+14155550199", purpose: "Test", wait_for_answer: false });
    room.attachMediaSocket(makeFakeSocket(), "agent");
    room.handleMediaMessage(JSON.stringify({ kind: "start", streamId: "MZ_1", tracks: ["inbound"] }));

    const handoffPromise = room.handoffToUser({
      call_id: "call_orphan_user",
      summary: "Verify identity",
      timeout_s: 10,
    });
    await new Promise((r) => setTimeout(r, 20));
    await room.handleCarrierEvent({
      kind: "handoff_accepted",
      callId: "call_orphan_user",
      userProviderCallId: "CA_USER_1",
    });
    const res = await handoffPromise;
    expect(res.status).toBe("handed_off");

    // Callee hangs up -> user leg CA_USER_1 must be hung up automatically!
    await room.handleCarrierEvent({
      kind: "callee_left_conference",
      callId: "call_orphan_user",
      reason: "completed",
    });
    expect(room.currentPhase).toBe("ended");
    expect(carrier.hangups).toContain("CA_USER_1");

    // And Twilio handoff-gather on an ended call returns Hangup, NOT Conference!
    const twilio = new TwilioCarrier(baseConfig().twilio!);
    const gatherRes = await twilio.handleWebhook(
      "handoff-gather",
      new Request("https://operator.example.com/webhooks/twilio/handoff-gather/call_orphan_user", {
        method: "POST",
      }),
      "Digits=1&CallSid=CA_USER_1",
      {
        callId: "call_orphan_user",
        publicBaseUrl: "https://operator.example.com",
        streamToken: "",
        isCallEnded: true,
      }
    );
    expect(gatherRes.body).toContain("<Hangup/>");
    expect(gatherRes.body).not.toContain("<Conference");
  });

  it("5. stale completed status from a prior handoff attempt does not cancel a new handoff", async () => {
    const carrier = makeFakeCarrier();
    const stt: SttProvider = {
      async openStream() {
        return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
      },
    };
    const tts: TtsProvider = {
      async *synthesizeMulaw() {
        yield new Uint8Array(160).fill(0xff);
      },
    };
    const room = new CallRoom({
      callId: "call_stale_user",
      config: baseConfig(),
      carrier,
      sttProvider: stt,
      ttsProvider: tts,
    });

    await room.dial({ to: "+14155550199", purpose: "Test", wait_for_answer: false });
    room.attachMediaSocket(makeFakeSocket(), "agent");
    room.handleMediaMessage(JSON.stringify({ kind: "start", streamId: "MZ_1", tracks: ["inbound"] }));

    // First handoff declined (CA_USER_1)
    const first = room.handoffToUser({ call_id: "call_stale_user", summary: "First", timeout_s: 10 });
    await new Promise((r) => setTimeout(r, 20));
    await room.handleCarrierEvent({
      kind: "handoff_declined",
      callId: "call_stale_user",
      userProviderCallId: "CA_USER_1",
      reason: "pressed_2",
    });
    expect((await first).status).toBe("handoff_declined");

    // Second handoff starts (CA_USER_2)
    const second = room.handoffToUser({ call_id: "call_stale_user", summary: "Second", timeout_s: 10 });
    await new Promise((r) => setTimeout(r, 20));

    // Late completed status for CA_USER_1 arrives -> MUST be ignored!
    await room.handleCarrierEvent({
      kind: "call_status",
      callId: "call_stale_user",
      leg: "user",
      providerCallId: "CA_USER_1",
      status: "completed",
    });
    expect(room.currentPhase).toBe("handoff_ringing");

    // CA_USER_2 accepts cleanly
    await room.handleCarrierEvent({
      kind: "handoff_accepted",
      callId: "call_stale_user",
      userProviderCallId: "CA_USER_2",
    });
    expect((await second).status).toBe("handed_off");
  });

  it("6. failed carrier hangup throws instead of falsely reporting ended", async () => {
    const carrier = makeFakeCarrier({
      async hangupLeg() {
        throw new Error("Twilio 503 Service Unavailable");
      },
    });
    const stt: SttProvider = {
      async openStream() {
        return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
      },
    };
    const tts: TtsProvider = {
      async *synthesizeMulaw() {
        yield new Uint8Array(160).fill(0xff);
      },
    };
    const room = new CallRoom({
      callId: "call_hangup_err",
      config: baseConfig(),
      carrier,
      sttProvider: stt,
      ttsProvider: tts,
    });
    await room.dial({ to: "+14155550199", purpose: "Test", wait_for_answer: false });
    await expect(room.hangup({ call_id: "call_hangup_err" })).rejects.toThrow(/503/);
    expect(room.currentPhase).not.toBe("ended");
  });

  it("7. overlapping listen() supersedes abandoned waiter without losing transcript", async () => {
    let handlers: SttSessionHandlers | undefined;
    const carrier = makeFakeCarrier();
    const stt: SttProvider = {
      async openStream(h) {
        handlers = h;
        return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
      },
    };
    const tts: TtsProvider = {
      async *synthesizeMulaw() {
        yield new Uint8Array(160).fill(0xff);
      },
    };
    const room = new CallRoom({
      callId: "call_overlap_listen",
      config: baseConfig(),
      carrier,
      sttProvider: stt,
      ttsProvider: tts,
    });

    await room.dial({ to: "+14155550199", purpose: "Test", wait_for_answer: false });
    room.attachMediaSocket(makeFakeSocket(), "agent");
    room.handleMediaMessage(JSON.stringify({ kind: "start", streamId: "MZ_1", tracks: ["inbound"] }));
    await new Promise((r) => setTimeout(r, 20));

    const firstListen = room.listen({ call_id: "call_overlap_listen", timeout_s: 5 });
    await new Promise((r) => setTimeout(r, 20));
    const secondListen = room.listen({ call_id: "call_overlap_listen", timeout_s: 5 });

    // First listen resolves immediately as superseded without consuming transcripts
    const firstRes = await firstListen;
    expect(firstRes.transcript).toBe("");

    // Speech arrives -> second (live) listen receives the full transcript!
    handlers!.onTranscript({ text: "Your confirmation code is 4411", isFinal: true, speechFinal: true });
    const secondRes = await secondListen;
    expect(secondRes.status).toBe("speech");
    expect(secondRes.transcript).toBe("Your confirmation code is 4411");
  });

  it("8. failed callee STT open retries with backoff and recovers", async () => {
    let attempts = 0;
    let clock = 10_000;
    const receivedAudio: number[] = [];
    const carrier = makeFakeCarrier();
    const stt: SttProvider = {
      async openStream() {
        attempts++;
        if (attempts === 1) throw new Error("Temporary 503");
        return {
          sendAudio(bytes) {
            receivedAudio.push(bytes.length);
          },
          finalize() {},
          keepAlive() {},
          close() {},
        };
      },
    };
    const tts: TtsProvider = {
      async *synthesizeMulaw() {
        yield new Uint8Array(160).fill(0xff);
      },
    };
    const room = new CallRoom({
      callId: "call_stt_retry",
      config: baseConfig(),
      carrier,
      sttProvider: stt,
      ttsProvider: tts,
      now: () => clock,
    });

    await room.dial({ to: "+14155550199", purpose: "Test", wait_for_answer: false });
    room.attachMediaSocket(makeFakeSocket(), "agent");
    room.handleMediaMessage(JSON.stringify({ kind: "start", streamId: "MZ_1", tracks: ["inbound"] }));
    await new Promise((r) => setTimeout(r, 20));
    expect(attempts).toBe(1);

    // Audio arriving before backoff does NOT hammer openStream
    const frame = Array.from(new Uint8Array(160).fill(0x7f));
    room.handleMediaMessage(
      JSON.stringify({ kind: "audio", track: "inbound", payloadMulaw: frame })
    );
    expect(attempts).toBe(1);

    // Advance past 1s backoff -> next frame triggers retry and flushes buffered audio!
    clock += 1_500;
    room.handleMediaMessage(
      JSON.stringify({ kind: "audio", track: "inbound", payloadMulaw: frame })
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(attempts).toBe(2);
    expect(receivedAudio.length).toBeGreaterThan(0);
  });

  it("9 & 10. security fail-closed checks: Telnyx public key, country allowlist typos, toll-fraud area codes, placeholder token", async () => {
    // Telnyx without publicKey fails config parse when VERIFY_WEBHOOK_SIGNATURES=true
    expect(() =>
      parseConfig({
        MCP_AUTH_TOKEN: "real-secret-token-xyz",
        CARRIER: "telnyx",
        CALLER_ID: "+14155550100",
        TELNYX_API_KEY: "KEY123",
        TELNYX_CONNECTION_ID: "CONN123",
        DEEPGRAM_API_KEY: "DG123",
      })
    ).toThrow(/TELNYX_PUBLIC_KEY/);

    // TelnyxCarrier.verifyWebhookSignature fails closed if no publicKey
    const telnyx = new TelnyxCarrier({
      apiKey: "KEY123",
      connectionId: "CONN123",
      apiBaseUrl: "https://api.telnyx.com",
    });
    expect(
      await telnyx.verifyWebhookSignature(
        new Request("https://operator.example.com/webhooks/telnyx/events/c1", { method: "POST" }),
        "{}",
        "https://operator.example.com"
      )
    ).toBe(false);

    // Placeholder token rejected
    expect(() =>
      parseConfig({
        MCP_AUTH_TOKEN: "replace-with-strong-random-token",
        CARRIER: "twilio",
        CALLER_ID: "+14155550100",
        TWILIO_ACCOUNT_SID: "AC123",
        TWILIO_AUTH_TOKEN: "AUTH123",
        DEEPGRAM_API_KEY: "DG123",
      })
    ).toThrow(/placeholder/i);

    // Unknown country code / typo / empty allowlist fails closed
    expect(() =>
      parseConfig({
        MCP_AUTH_TOKEN: "real-secret-token-xyz",
        CARRIER: "twilio",
        CALLER_ID: "+14155550100",
        TWILIO_ACCOUNT_SID: "AC123",
        TWILIO_AUTH_TOKEN: "AUTH123",
        DEEPGRAM_API_KEY: "DG123",
        ALLOWED_COUNTRIES: "USA",
      })
    ).toThrow(/Unknown country code/i);

    expect(() =>
      parseConfig({
        MCP_AUTH_TOKEN: "real-secret-token-xyz",
        CARRIER: "twilio",
        CALLER_ID: "+14155550100",
        TWILIO_ACCOUNT_SID: "AC123",
        TWILIO_AUTH_TOKEN: "AUTH123",
        DEEPGRAM_API_KEY: "DG123",
        ALLOWED_COUNTRIES: "",
      })
    ).toThrow(/empty/i);

    // NANP premium (+1-900) and Caribbean toll-fraud (+1-876) blocked under US,CA
    expect(() =>
      validateDestinationNumber("+19005551234", { allowedCountries: ["US", "CA"], blockedNumbers: [] })
    ).toThrow(/premium-rate/i);
    expect(() =>
      validateDestinationNumber("+18765551234", { allowedCountries: ["US", "CA"], blockedNumbers: [] })
    ).toThrow(/blocked/i);

    // Blank PUBLIC_BASE_URL falls back cleanly to requestOrigin
    const parsed = parseConfig(
      {
        MCP_AUTH_TOKEN: "real-secret-token-xyz",
        PUBLIC_BASE_URL: "",
        USER_PHONE_NUMBER: "",
        CARRIER: "twilio",
        CALLER_ID: "+14155550100",
        TWILIO_ACCOUNT_SID: "AC123",
        TWILIO_AUTH_TOKEN: "AUTH123",
        DEEPGRAM_API_KEY: "DG123",
      },
      "https://auto.workers.dev"
    );
    expect(parsed.publicBaseUrl).toBe("https://auto.workers.dev");
    expect(parsed.userPhoneNumber).toBe("+14155550100");
  });

  it("14. Node server enforces 1 MiB body size cap with HTTP 413", async () => {
    const server = await startNodeServer({
      config: baseConfig(),
      carrier: makeFakeCarrier(),
      sttProvider: {
        async openStream() {
          return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
        },
      },
      ttsProvider: {
        async *synthesizeMulaw() {
          yield new Uint8Array(160);
        },
      },
      host: "127.0.0.1",
      port: 0,
    });
    servers.push(server);

    const hugeBody = "x".repeat(1_200_000);
    const res = await fetch(`${server.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-test-token-1234567890",
        "Content-Type": "application/json",
      },
      body: hugeBody,
    });
    expect(res.status).toBe(413);
  });

  it("MCP protocol rejects unsupported MCP-Protocol-Version, handles [null] batch, and accepts client responses with 202", async () => {
    const manager = new CallManager({
      config: baseConfig(),
      carrier: makeFakeCarrier(),
      sttProvider: {
        async openStream() {
          return { sendAudio() {}, finalize() {}, keepAlive() {}, close() {} };
        },
      },
      ttsProvider: {
        async *synthesizeMulaw() {
          yield new Uint8Array(160);
        },
      },
    });

    const badVersion = await handleMcpHttpRequest(
      new Request("https://operator.example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "1999-01-01",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
      manager
    );
    expect(badVersion.status).toBe(400);

    const nullBatch = await handleMcpHttpRequest(
      new Request("https://operator.example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify([null]),
      }),
      manager
    );
    expect(nullBatch.status).toBe(200);
    const batchBody = (await nullBatch.json()) as Array<{ error?: { code: number } }>;
    expect(batchBody[0]?.error?.code).toBe(-32600);

    const clientResp = await handleMcpHttpRequest(
      new Request("https://operator.example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, result: {} }),
      }),
      manager
    );
    expect(clientResp.status).toBe(202);
  });
});
