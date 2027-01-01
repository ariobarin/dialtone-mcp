import { generateKeyPairSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { AudioAnalyzer } from "../../src/audio/vad.js";
import { parseConfig, type EnvRecord } from "../../src/config.js";
import { startNodeServer, type RunningNodeServer } from "../../src/runtimes/node/server.js";
import { fromBase64, signStreamToken } from "../../src/security/auth.js";
import type { CallSummary, ListenResult } from "../../src/types.js";
import { FakeTelnyx, FakeTwilio, sleep, waitFor, xmlAttribute } from "./helpers/fake-carriers.js";
import { CLIPPED_PREFIX, FakeSttProvider, FakeTtsProvider } from "./helpers/fake-speech.js";
import {
  FRAME_BYTES,
  concatAudio,
  generateHoldMusicMulaw,
  generateRingbackMulaw,
  generateSilenceMulaw,
  generateSpeechBurstsMulaw,
  generateVoicemailBeepMulaw,
  splitFrames,
} from "./helpers/synthetic-audio.js";

const MCP_TOKEN = "e2e-mcp-token-0123456789abcdef";
const CALLEE = "+14155550123";
const CALLER_ID = "+14155550100";
const USER_PHONE = "+14155550199";

interface ToolResponse {
  isError?: boolean;
  content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
}

/** An agent that can only reach the server the way a real one does: JSON-RPC over HTTP. */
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

  /** Call a tool that should succeed, and parse its JSON text block. */
  ok<T = ListenResult>(tool: string, args: Record<string, unknown>): Promise<T> {
    const parsed = this.call(tool, args).then((result) => {
      expect(result.isError, result.content[0]?.text).toBeFalsy();
      return JSON.parse(result.content[0]!.text!) as T;
    });
    // Tests often await this later. If they fail first, that failure is the one to report.
    parsed.catch(() => undefined);
    return parsed;
  }

  /** Call a tool that should fail, and return its error message. */
  async error(tool: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.call(tool, args);
    expect(result.isError).toBe(true);
    return result.content[0]!.text!;
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startOperator(
  env: EnvRecord,
  onBeforeClose?: () => Promise<void>
): Promise<{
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
    DEEPGRAM_API_KEY: "unused-because-speech-is-injected",
    ...env,
  });
  const server = await startNodeServer({
    config,
    host: "127.0.0.1",
    port: 0,
    sttProvider: stt,
    ttsProvider: tts,
  });
  // The ephemeral port is only known now, and carriers call back on the public URL.
  config.publicBaseUrl = server.baseUrl;
  cleanups.push(async () => {
    for (const call of await server.manager.listCalls()) {
      await server.manager.hangup({ call_id: call.call_id });
    }
    await onBeforeClose?.();
    server.server.closeAllConnections();
    await server.close();
  });
  return { server, mcp: new McpClient(server.baseUrl), stt, tts };
}

async function startTwilioCall() {
  const twilio = await new FakeTwilio().start();
  cleanups.push(async () => {
    await twilio.stop();
    expect(twilio.errors).toEqual([]);
  });
  const operator = await startOperator(
    {
      CARRIER: "twilio",
      TWILIO_ACCOUNT_SID: twilio.accountSid,
      TWILIO_AUTH_TOKEN: twilio.authToken,
      TWILIO_API_BASE_URL: twilio.baseUrl,
    },
    () => twilio.drain()
  );
  return { twilio, ...operator };
}

/** Dial and have the callee say hello, for tests that start from an active call. */
async function startConnectedTwilioCall() {
  const ctx = await startTwilioCall();
  const dialing = ctx.mcp.ok("dial", { to: CALLEE, purpose: "Reschedule a delivery" });
  const agentStream = await ctx.twilio.stream("agent");
  await agentStream.sendAudio(ctx.stt.utterance("Hello, Harbor Freight Depot."));
  const dialed = await dialing;
  expect(dialed.transcript).toBe("Hello, Harbor Freight Depot.");
  return { ...ctx, agentStream, callId: dialed.call_id };
}

function eventTypes(result: ListenResult): string[] {
  return result.events.map((e) => e.type);
}

async function isStillPending(promise: Promise<unknown>, forMs: number): Promise<boolean> {
  return Promise.race([promise.then(() => false), sleep(forMs).then(() => true)]);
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

describe("synthetic audio fixtures", () => {
  const statesFor = (audio: Uint8Array): string[] => {
    const analyzer = new AudioAnalyzer();
    return splitFrames(audio).map((frame) => analyzer.processMulawFrame(frame).state);
  };

  it("generates whole 20 ms frames, identically on every run", () => {
    const generators = [
      generateSilenceMulaw,
      generateRingbackMulaw,
      generateVoicemailBeepMulaw,
      generateHoldMusicMulaw,
      generateSpeechBurstsMulaw,
    ];
    for (const generate of generators) {
      const audio = generate(1000);
      expect(audio.length).toBe(50 * FRAME_BYTES);
      expect(Buffer.from(audio).equals(Buffer.from(generate(1000)))).toBe(true);
    }
  });

  it("is classified by the real analyzer as the audio it imitates", () => {
    expect(new Set(statesFor(generateSilenceMulaw(2000)))).toEqual(new Set(["silence"]));
    expect(statesFor(generateRingbackMulaw(2000)).at(-1)).toBe("ringing");
    expect(statesFor(generateVoicemailBeepMulaw(600)).at(-1)).toBe("voicemail_beep");
    expect(statesFor(generateHoldMusicMulaw(4200)).at(-1)).toBe("hold_music");
    const speech = statesFor(generateSpeechBurstsMulaw(8000));
    expect(speech.at(-1)).toBe("speech");
    expect(speech).not.toContain("hold_music");
  });
});

describe("Scenario 1: IVR, hold music, barge-in, audio clip and hangup over Twilio", () => {
  it("completes a full support call", async () => {
    const { twilio, server, mcp, stt, tts } = await startTwilioCall();

    // 1. Dial with a greeting, and hear the IVR answer.
    const greeting = "Hi, this is an AI assistant calling for Sam.";
    const ivrMenu = "Welcome to Northwind Air. For existing bookings, press 2.";
    const dialing = mcp.ok("dial", { to: CALLEE, purpose: "Move a flight", greeting });
    const stream = await twilio.stream("agent");
    await waitFor("the greeting to finish playing", () => stream.marks[0]);
    await stream.sendAudio(stt.utterance(ivrMenu));
    const dialed = await dialing;
    const callId = dialed.call_id;

    expect(dialed).toMatchObject({ status: "speech", phase: "connected", transcript: ivrMenu });
    expect(dialed.interrupted).toBe(false);
    expect(dialed.spoken_ratio).toBe(1);
    expect(eventTypes(dialed)).toEqual(expect.arrayContaining(["dialing", "ringing", "answered"]));

    const calleeLeg = twilio.legs[0]!;
    expect(twilio.requests[0]!.path).toBe(
      `/2010-04-01/Accounts/${twilio.accountSid}/Calls.json`
    );
    expect(calleeLeg.form.get("To")).toBe(CALLEE);
    expect(calleeLeg.form.get("From")).toBe(CALLER_ID);
    expect(calleeLeg.form.get("Twiml")).toContain("<Connect>");
    expect(new URL(stream.url).pathname).toMatch(
      new RegExp(`^/ws/media/${callId}/agent/agent\\.\\d+\\.[\\w-]+$`)
    );
    expect(Buffer.from(stream.playedAudio)).toEqual(Buffer.from(tts.record(greeting).audio));
    expect(stream.playedAudio.length).toBeGreaterThan(0);

    // 2. Navigate the menu with keypad tones.
    const connecting = "Got it. Please hold while I connect you with an agent.";
    const pressing = mcp.ok("press_keys", { call_id: callId, digits: "2w1#" });
    const dtmf = await waitFor("DTMF", () => stream.received.find((m) => m.event === "dtmf"));
    await stream.sendAudio(stt.utterance(connecting));
    const pressed = await pressing;

    expect(dtmf).toEqual({
      event: "dtmf",
      streamSid: stream.streamId,
      dtmf: { digits: "2w1#" },
    });
    const afterDtmf = stream.received[stream.received.indexOf(dtmf) + 1];
    expect(afterDtmf).toMatchObject({ event: "mark", mark: { name: /^dtmf-/ } });
    expect(pressed).toMatchObject({ status: "speech", transcript: connecting });
    expect(pressed.events).toContainEqual(
      expect.objectContaining({ type: "dtmf_sent", detail: "2w1#" })
    );

    // 3. Sit through hold music and a recorded announcement until a person picks up.
    const announcement = "Your call is important to us. Please continue to hold.";
    const pickup = "Thanks for holding, this is Maya, how can I help you?";
    const holding = mcp.ok("listen", { call_id: callId, wait_mode: "hold", timeout_s: 12 });
    const room = server.manager.getRoom(callId)!;
    const gap = generateSilenceMulaw(300);

    await stream.sendAudio(generateHoldMusicMulaw(4200));
    await waitFor("hold music to be recognized", () => room.currentAudioState === "hold_music");
    await stream.sendAudio(concatAudio(gap, stt.utterance(announcement, 2400), gap));
    await waitFor("the announcement to be recognized", () => stt.finals.includes(announcement));
    await stream.sendAudio(generateHoldMusicMulaw(4200));
    await waitFor("hold music to resume", () => room.currentAudioState === "hold_music");
    // Longer than the default 900 ms turn silence, so no fallback timer wakes it either.
    expect(await isStillPending(holding, 1000)).toBe(true);
    expect(stt.sessions[0]!.keepAlives).toBeGreaterThan(0);

    const resumedAt = Date.now();
    await stream.sendAudio(concatAudio(gap, stt.utterance(pickup, 2400)));
    const live = await holding;
    expect(Date.now() - resumedAt).toBeLessThan(800);
    // An exact match also proves that pre-roll kept the first words, which were spoken while gated.
    expect(live).toMatchObject({ status: "speech", transcript: pickup });
    expect(live.transcript).not.toContain(CLIPPED_PREFIX);
    expect(live.events).toContainEqual(
      expect.objectContaining({ type: "hold_announcement", detail: announcement })
    );
    expect(eventTypes(live)).toEqual(
      expect.arrayContaining(["hold_music_started", "hold_music_ended"])
    );

    // 4. The callee talks over the agent.
    const request =
      "I would like to move the Friday flight to Sunday morning, and keep the same seat if you can.";
    const interruption = "Sorry, can you give me the booking number first?";
    const playedBefore = stream.mediaCount;
    tts.paceNext(300, 10);
    const speaking = mcp.ok("speak", { call_id: callId, text: request, allow_barge_in: true });
    await waitFor("speech to start streaming", () => stream.mediaCount >= playedBefore + 5);
    await stream.sendAudio(stt.utterance(interruption, 1600), { paceMs: 10 });
    const interrupted = await speaking;

    expect(interrupted).toMatchObject({
      status: "speech",
      interrupted: true,
      transcript: interruption,
    });
    expect(interrupted.spoken_ratio).toBeLessThan(1);
    expect(interrupted.events).toContainEqual(
      expect.objectContaining({ type: "barge_in", detail: "voice_activity" })
    );
    const clearIndex = stream.received.findIndex((m) => m.event === "clear");
    expect(stream.received[clearIndex]).toEqual({ event: "clear", streamSid: stream.streamId });
    expect(stream.received.slice(clearIndex + 1).filter((m) => m.event === "media")).toEqual([]);
    const synthesis = tts.record(request);
    expect(synthesis.aborted).toBe(true);
    expect(synthesis.audio.length).toBeLessThan(synthesis.plannedBytes);

    // 5. Fetch the callee's voice as a WAV clip.
    const smallTalk = "Take your time, I am ready when you are.";
    const listening = mcp.call("listen", { call_id: callId, include_audio: true });
    await stream.sendAudio(stt.utterance(smallTalk));
    const clip = await listening;
    expect(clip.content.map((block) => block.type)).toEqual(["text", "audio"]);
    const text = JSON.parse(clip.content[0]!.text!) as ListenResult;
    expect(text.transcript).toBe(smallTalk);
    expect(text).not.toHaveProperty("audio_clip");
    expect(clip.content[1]!.mimeType).toBe("audio/wav");
    const wav = Buffer.from(fromBase64(clip.content[1]!.data!));
    expect(wav.toString("latin1", 0, 4)).toBe("RIFF");
    expect(wav.toString("latin1", 8, 12)).toBe("WAVE");
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    expect(wav.readUInt32LE(24)).toBe(8000);
    // At least the 1.2 s utterance, as 16-bit samples, and not just silence.
    expect(wav.readUInt32LE(40)).toBeGreaterThanOrEqual(1200 * 8 * 2);
    expect(wav.subarray(44).some((byte) => byte !== 0)).toBe(true);

    // 6. Say goodbye and hang up.
    const farewell = "Thank you Maya, goodbye.";
    const summary = await mcp.ok<CallSummary>("hangup", { call_id: callId, farewell });
    const farewellAudio = Buffer.from(tts.record(farewell).audio);
    expect(farewellAudio.length).toBeGreaterThan(0);
    expect(Buffer.from(stream.playedAudio).subarray(-farewellAudio.length)).toEqual(farewellAudio);
    expect(twilio.updatesFor(calleeLeg).map((form) => form.get("Status"))).toEqual(["completed"]);
    expect(summary).toMatchObject({
      call_id: callId,
      to: CALLEE,
      from: CALLER_ID,
      carrier: "twilio",
      phase: "ended",
      end_reason: "agent_hangup",
    });
    expect(summary.transcript.map((t) => [t.speaker, t.text])).toEqual([
      ["agent", greeting],
      ["callee", ivrMenu],
      ["callee", connecting],
      ["callee", pickup],
      ["agent", request],
      ["callee", interruption],
      ["callee", smallTalk],
      ["agent", farewell],
    ]);
    await waitFor("the media stream to close", () => stream.closed);
  });

  it("hears a callee who says hello the moment the call connects", async () => {
    const { twilio, mcp, stt } = await startTwilioCall();
    stt.openDelayMs = 150;
    const dialing = mcp.ok("dial", { to: CALLEE, purpose: "Check opening hours", timeout_s: 5 });
    const stream = await twilio.stream("agent");
    await stream.sendAudio(stt.utterance("Hello?", 800));
    const dialed = await dialing;
    expect(dialed).toMatchObject({ status: "speech", transcript: "Hello?" });
  });
});

describe("Scenario 2: conference handoff, monitoring and reclaim over Twilio", () => {
  const summaryText = "Harbor Freight needs you to verify your identity";

  async function startAcceptedHandoff() {
    const ctx = await startConnectedTwilioCall();
    const { twilio, mcp, callId } = ctx;
    const holdMessage = "One moment, I am bringing Sam onto the line.";
    const handingOff = mcp.ok<{ status: string; message: string }>("handoff_to_user", {
      call_id: callId,
      summary: summaryText,
      hold_message: holdMessage,
    });
    const { leg: userLeg, twiml: screenTwiml } = await twilio.userAnswers();
    const conferenceTwiml = await twilio.userPressesDigit(userLeg, screenTwiml, "1");
    const handoff = await handingOff;
    const monitor = await twilio.stream("monitor");
    return { ...ctx, holdMessage, handoff, userLeg, screenTwiml, conferenceTwiml, monitor };
  }

  it("bridges the user in, tags both speakers, and returns control when the user presses *", async () => {
    const ctx = await startAcceptedHandoff();
    const { twilio, mcp, stt, tts, callId, agentStream, userLeg, monitor } = ctx;
    const calleeLeg = twilio.legs[0]!;
    const conference = `operator-${callId}`;

    // The callee heard the courtesy line on the original stream.
    expect(Buffer.from(agentStream.playedAudio)).toEqual(
      Buffer.from(tts.record(ctx.holdMessage).audio)
    );
    // The user was screened, so voicemail cannot accept the handoff.
    expect(userLeg.form.get("To")).toBe(USER_PHONE);
    expect(xmlAttribute(ctx.screenTwiml, "Gather", "numDigits")).toBe("1");
    expect(ctx.screenTwiml).toContain(`${summaryText}. Press 1 to join the call.`);
    expect(xmlAttribute(ctx.conferenceTwiml, "Dial", "hangupOnStar")).toBe("true");
    expect(ctx.conferenceTwiml).toContain(`>${conference}</Conference>`);
    expect(ctx.handoff.status).toBe("handed_off");
    // The callee was moved to the same conference, with a two-track monitor stream.
    const bridgeTwiml = twilio.updatesFor(calleeLeg)[0]!.get("Twiml")!;
    expect(bridgeTwiml).toMatch(/<Start>\s*<Stream name="monitor" track="both_tracks"/);
    expect(bridgeTwiml).toContain(`>${conference}</Conference>`);
    expect(agentStream.closed).toBe(true);

    // Listen in on both sides.
    const calleeLine = "Can you confirm your date of birth?";
    const userLine = "Sure, it is the fourth of May.";
    // The user track is already carrying silence while its recognizer connects.
    await monitor.sendAudio(generateSilenceMulaw(100), { track: "outbound" });
    await waitFor("the user recognizer", () => stt.sessions[1]);
    await monitor.sendAudio(stt.utterance(calleeLine));
    await waitFor("the callee line", () => stt.finals.includes(calleeLine));
    await monitor.sendAudio(stt.utterance(userLine), { track: "outbound" });
    await waitFor("the user line", () => stt.finals.includes(userLine));
    const overheard = await mcp.ok("listen", { call_id: callId, silence_ms: 300 });
    expect(overheard.status).toBe("in_handoff");
    expect(overheard.transcript).toBe(`[callee]: ${calleeLine}\n[user]: ${userLine}`);

    // The agent must not talk over the user.
    for (const [tool, args] of [
      ["speak", { text: "Hello?" }],
      ["press_keys", { digits: "1" }],
    ] as const) {
      const message = await mcp.error(tool, { call_id: callId, ...args });
      expect(message).toContain("currently handed off to the user");
      expect(message).toContain("reclaim_call()");
    }
    expect(monitor.received).toEqual([]);

    // The user presses *, and the server takes the callee back without any agent action.
    const waiting = mcp.ok("listen", { call_id: callId, timeout_s: 10 });
    expect(await isStillPending(waiting, 100)).toBe(true);
    // A real reconnect takes a moment, and the agent may already be speaking by then.
    twilio.streamConnectDelayMs = 200;
    await twilio.userPressesStar(userLeg, ctx.conferenceTwiml);
    const reclaimed = await waiting;
    expect(reclaimed).toMatchObject({ status: "reclaimed", phase: "connected" });
    expect(reclaimed.events).toContainEqual(
      expect.objectContaining({ type: "reclaimed", detail: "star_key" })
    );
    const reclaimTwiml = twilio.updatesFor(calleeLeg)[1]!.get("Twiml")!;
    expect(reclaimTwiml).toMatch(/<Connect>\s*<Stream url="[^"]+\/agent\//);

    const backLine = "Thanks, I am back. Is there anything else you need?";
    const speaking = mcp.ok("speak", { call_id: callId, text: backLine });
    const newAgentStream = await twilio.stream("agent", 1);
    await waitFor("the agent to finish speaking", () => newAgentStream.marks[0]);
    expect(Buffer.from(newAgentStream.playedAudio)).toEqual(Buffer.from(tts.record(backLine).audio));
    await newAgentStream.sendAudio(stt.utterance("No, you are all set."));
    expect(await speaking).toMatchObject({
      status: "speech",
      phase: "connected",
      transcript: "No, you are all set.",
    });
    // Nothing was ever played into the listen-only stream.
    expect(monitor.received).toEqual([]);
  });

  it("returns control when the user simply hangs up", async () => {
    const { twilio, mcp, callId, userLeg } = await startAcceptedHandoff();
    const waiting = mcp.ok("listen", { call_id: callId, timeout_s: 10 });
    await twilio.postStatus(userLeg, "completed");
    expect((await waiting).status).toBe("reclaimed");
    const agentStream = await twilio.stream("agent", 1);
    await mcp.ok("speak", { call_id: callId, text: "Still here.", wait_for_reply: false });
    expect(agentStream.mediaCount).toBeGreaterThan(0);
  });

  it("lets the agent press keys right after an automatic reclaim", async () => {
    const { twilio, mcp, callId, userLeg, conferenceTwiml, monitor } = await startAcceptedHandoff();
    const waiting = mcp.ok("listen", { call_id: callId, timeout_s: 10 });
    twilio.streamConnectDelayMs = 200;
    await twilio.userPressesStar(userLeg, conferenceTwiml);
    await waiting;
    await mcp.ok("press_keys", { call_id: callId, digits: "9", wait_for_reply: false });
    const agentStream = await twilio.stream("agent", 1);
    expect(agentStream.received).toContainEqual(
      expect.objectContaining({ event: "dtmf", dtmf: { digits: "9" } })
    );
    expect(monitor.received).toEqual([]);
  });

  it("keeps the callee on the agent stream when the user declines", async () => {
    const { twilio, mcp, stt, callId, agentStream } = await startConnectedTwilioCall();
    const handingOff = mcp.ok<{ status: string; message: string }>("handoff_to_user", {
      call_id: callId,
      summary: summaryText,
    });
    const { leg: userLeg, twiml } = await twilio.userAnswers();
    const declinedTwiml = await twilio.userPressesDigit(userLeg, twiml, "2");
    const handoff = await handingOff;

    expect(declinedTwiml).toContain("<Hangup/>");
    expect(declinedTwiml).not.toContain("<Conference");
    expect(handoff.status).toBe("handoff_declined");
    expect(handoff.message).toContain("pressed_2");
    expect(twilio.updatesFor(userLeg).map((form) => form.get("Status"))).toEqual(["completed"]);

    // The callee was never touched, and the original stream still works both ways.
    expect(twilio.updatesFor(twilio.legs[0]!)).toEqual([]);
    expect(twilio.streams).toEqual([agentStream]);
    expect(agentStream.closed).toBe(false);
    const speaking = mcp.ok("speak", { call_id: callId, text: "Sorry about the wait." });
    await waitFor("the agent to finish speaking", () => agentStream.marks[0]);
    await agentStream.sendAudio(stt.utterance("No problem at all."));
    expect(await speaking).toMatchObject({ phase: "connected", transcript: "No problem at all." });
  });
});

describe("Scenario 3: a full call over Telnyx Call Control v2", () => {
  async function startTelnyxCall() {
    const telnyx = await new FakeTelnyx().start();
    cleanups.push(async () => {
      await telnyx.stop();
      expect(telnyx.errors).toEqual([]);
    });
    const operator = await startOperator(
      {
        CARRIER: "telnyx",
        TELNYX_API_KEY: telnyx.apiKey,
        TELNYX_CONNECTION_ID: telnyx.connectionId,
        TELNYX_PUBLIC_KEY: telnyx.publicKey,
        TELNYX_API_BASE_URL: telnyx.baseUrl,
      },
      () => telnyx.drain()
    );
    const dialing = operator.mcp.ok("dial", { to: CALLEE, purpose: "Refill a prescription" });
    const stream = await telnyx.stream("agent");
    await stream.sendAudio(operator.stt.utterance("Pharmacy line. Press 4 for refills."));
    const dialed = await dialing;
    return { telnyx, ...operator, stream, dialed, callId: dialed.call_id };
  }

  it("dials, presses keys, hands off, reclaims and hangs up", async () => {
    const { telnyx, mcp, stt, tts, stream, dialed, callId } = await startTelnyxCall();
    const calleeLeg = telnyx.legs[0]!;
    expect(dialed).toMatchObject({
      status: "speech",
      phase: "connected",
      transcript: "Pharmacy line. Press 4 for refills.",
    });
    expect(calleeLeg.body).toMatchObject({
      connection_id: telnyx.connectionId,
      to: CALLEE,
      from: CALLER_ID,
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "PCMU",
    });

    // DTMF goes through REST, not the media stream.
    const pressing = mcp.ok("press_keys", { call_id: callId, digits: "4" });
    const dtmfPath = telnyx.callAction(calleeLeg, "send_dtmf");
    await waitFor("send_dtmf", () => telnyx.bodiesFor(dtmfPath)[0]);
    await stream.sendAudio(stt.utterance("Please say or enter your birth date."));
    expect((await pressing).transcript).toBe("Please say or enter your birth date.");
    expect(telnyx.bodiesFor(dtmfPath)).toEqual([{ digits: "4", duration_millis: 160 }]);
    expect(stream.received).toEqual([]);

    // Handoff: answer, screen with a spoken summary, accept, then join one conference.
    const handingOff = mcp.ok<{ status: string }>("handoff_to_user", {
      call_id: callId,
      summary: "The pharmacy needs your birth date",
    });
    const userLeg = await waitFor("the user leg", () => telnyx.legs[1]);
    expect(userLeg.body.to).toBe(USER_PHONE);
    await telnyx.postEvent(userLeg, "call.answered");
    expect(telnyx.bodiesFor(telnyx.callAction(userLeg, "gather_using_speak"))).toEqual([
      expect.objectContaining({
        payload: "The pharmacy needs your birth date. Press 1 to join the call.",
        maximum_digits: 1,
      }),
    ]);
    await telnyx.postEvent(userLeg, "call.gather.ended", { digits: "1", status: "valid" });
    expect((await handingOff).status).toBe("handed_off");
    expect(telnyx.bodiesFor("/v2/conferences")).toEqual([
      expect.objectContaining({ call_control_id: calleeLeg.id, name: `operator-${callId}` }),
    ]);
    const conferencePath = `/v2/conferences/${telnyx.conferenceId}/actions`;
    expect(telnyx.bodiesFor(`${conferencePath}/join`)).toEqual([
      expect.objectContaining({ call_control_id: userLeg.id }),
    ]);

    // Reclaim: leave the conference, restart streaming, and only then speak.
    telnyx.streamConnectDelayMs = 200;
    const announcement = "Thanks Sam, I will take it from here.";
    const reclaiming = mcp.ok("reclaim_call", { call_id: callId, announcement });
    const newStream = await telnyx.stream("agent", 1);
    await waitFor("the announcement to finish", () => newStream.marks[0]);
    await newStream.sendAudio(stt.utterance("Your refill will be ready at five."));
    expect(await reclaiming).toMatchObject({
      status: "speech",
      phase: "connected",
      transcript: "Your refill will be ready at five.",
    });
    expect(telnyx.bodiesFor(`${conferencePath}/leave`)).toEqual([{ call_control_id: calleeLeg.id }]);
    const restarts = telnyx.bodiesFor(telnyx.callAction(calleeLeg, "streaming_start"));
    expect(restarts).toHaveLength(1);
    expect(restarts[0]!.stream_url).toContain(`/ws/media/${callId}/agent/`);
    expect(telnyx.bodiesFor(telnyx.callAction(userLeg, "hangup"))).toHaveLength(1);
    expect(Buffer.from(newStream.playedAudio)).toEqual(
      Buffer.from(tts.record(announcement).audio)
    );

    const summary = await mcp.ok<CallSummary>("hangup", { call_id: callId });
    expect(telnyx.bodiesFor(telnyx.callAction(calleeLeg, "hangup"))).toHaveLength(1);
    expect(summary).toMatchObject({
      carrier: "telnyx",
      phase: "ended",
      end_reason: "agent_hangup",
    });
    expect(summary.transcript.map((t) => t.speaker)).toEqual([
      "callee",
      "callee",
      "agent",
      "callee",
    ]);
  });

  it("rejects an event signed with the wrong key", async () => {
    const { telnyx, server, callId } = await startTelnyxCall();
    const attacker = generateKeyPairSync("ed25519").privateKey;
    const response = await telnyx.sendWebhook(
      telnyx.legs[0]!,
      "call.hangup",
      { hangup_cause: "normal_clearing" },
      attacker
    );
    expect(response.status).toBe(403);
    expect((await server.manager.getCallSummary(callId))!.phase).toBe("connected");
  });
});

describe("Scenario 4: security", () => {
  it("rejects a forged Twilio signature and leaves the call alone", async () => {
    const { twilio, server, callId } = await startConnectedTwilioCall();
    const url = twilio.legs[0]!.form.get("StatusCallback")!;
    const params = { CallSid: twilio.legs[0]!.sid, CallStatus: "completed" };

    const forged = await twilio.postSigned(url, params, "Zm9yZ2VkLXNpZ25hdHVyZQ==");
    expect(forged.status).toBe(403);
    const unsigned = await fetch(url, { method: "POST", body: new URLSearchParams(params) });
    expect(unsigned.status).toBe(403);
    expect((await server.manager.getCallSummary(callId))!.phase).toBe("connected");

    // The same request with a genuine signature is honored.
    expect((await twilio.postSigned(url, params)).status).toBe(200);
    expect((await server.manager.getCallSummary(callId))!.phase).toBe("ended");
  });

  it("answers bad media stream tokens with 403 and keeps the real stream attached", async () => {
    const { server, callId, agentStream } = await startConnectedTwilioCall();
    const base = server.baseUrl.replace("http:", "ws:");
    const urlFor = (role: string, token: string, id = callId): string =>
      `${base}/ws/media/${id}/${role}/${encodeURIComponent(token)}`;
    const agentToken = await signStreamToken(callId, MCP_TOKEN, "agent");
    const expired = Math.floor(Date.now() / 1000) - 5 * 60 * 60;

    expect(await upgradeStatus(urlFor("agent", "agent.123.invalid"))).toBe(403);
    expect(await upgradeStatus(urlFor("monitor", agentToken))).toBe(403);
    expect(
      await upgradeStatus(urlFor("agent", await signStreamToken(callId, "wrong-secret", "agent")))
    ).toBe(403);
    expect(
      await upgradeStatus(urlFor("agent", await signStreamToken(callId, MCP_TOKEN, "agent", expired)))
    ).toBe(403);
    expect(await upgradeStatus(urlFor("agent", agentToken, "call_other"))).toBe(403);
    expect(agentStream.closed).toBe(false);

    // Control: the same endpoint accepts a valid token.
    expect(await upgradeStatus(urlFor("agent", agentToken))).toBe(101);
  });

  it("never dials emergency numbers", async () => {
    const { twilio, mcp } = await startTwilioCall();
    for (const number of ["911", "+1 911", "988"]) {
      const message = await mcp.error("dial", { to: number, purpose: "Emergency test" });
      expect(message).toMatch(/emergency/i);
    }
    expect(twilio.requests).toEqual([]);
  });
});
