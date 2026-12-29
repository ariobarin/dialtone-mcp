import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket } from "ws";
import { fromBase64, toBase64 } from "../../../src/security/auth.js";
import { computeTwilioSignature } from "../../../src/security/twilio-sig.js";
import { concatAudio, splitFrames } from "./synthetic-audio.js";

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `probe` returns something truthy, and fail with a readable message otherwise. */
export async function waitFor<T>(
  label: string,
  probe: () => T | undefined | null | false,
  timeoutMs = 6000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await sleep(5);
  }
}

export function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Read an attribute of the first `<tag>` that has it. */
export function xmlAttribute(xml: string, tag: string, attribute: string): string | undefined {
  const match = new RegExp(`<${tag}\\b[^>]*\\s${attribute}="([^"]*)"`).exec(xml);
  return match ? unescapeXml(match[1]!) : undefined;
}

export interface StreamMessage {
  event: string;
  streamSid?: string;
  stream_id?: string;
  media?: { payload: string };
  mark?: { name: string };
  dtmf?: { digits: string };
}

/** Carrier end of one media stream, over a real `ws` connection to the server under test. */
export class FakeMediaStream {
  readonly received: StreamMessage[] = [];
  closed = false;
  private timestampMs = 0;

  private constructor(
    readonly url: string,
    readonly streamId: string,
    private readonly dialect: "twilio" | "telnyx",
    private readonly ws: WebSocket
  ) {
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString()) as StreamMessage;
      this.received.push(message);
      // Playback is instantaneous here, so each mark is reached as soon as it is queued.
      if (message.event === "mark") this.send({ event: "mark", mark: message.mark });
    });
    ws.on("close", () => {
      this.closed = true;
    });
    ws.on("error", () => undefined);
  }

  static async connect(
    url: string,
    streamId: string,
    legId: string,
    dialect: "twilio" | "telnyx"
  ): Promise<FakeMediaStream> {
    const ws = new WebSocket(url);
    const stream = new FakeMediaStream(url, streamId, dialect, ws);
    await new Promise<void>((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    const tracks = stream.role === "monitor" ? ["inbound", "outbound"] : ["inbound"];
    stream.send({ event: "connected" });
    stream.send(
      dialect === "twilio"
        ? { event: "start", start: { streamSid: streamId, callSid: legId, tracks } }
        : { event: "start", start: { call_control_id: legId } }
    );
    return stream;
  }

  get role(): string {
    return new URL(this.url).pathname.split("/")[4]!;
  }

  get marks(): string[] {
    return this.received.filter((m) => m.event === "mark").map((m) => m.mark!.name);
  }

  get mediaCount(): number {
    return this.received.filter((m) => m.event === "media").length;
  }

  /** All audio the server has played to the callee on this stream. */
  get playedAudio(): Uint8Array {
    return concatAudio(
      ...this.received.filter((m) => m.event === "media").map((m) => fromBase64(m.media!.payload))
    );
  }

  private send(message: Record<string, unknown>): void {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    const id = this.dialect === "twilio" ? { streamSid: this.streamId } : { stream_id: this.streamId };
    this.ws.send(JSON.stringify({ ...message, ...id }));
  }

  /** Send audio as 20 ms frames, optionally yielding every 200 ms of audio. */
  async sendAudio(
    audio: Uint8Array,
    options: { track?: "inbound" | "outbound"; paceMs?: number } = {}
  ): Promise<void> {
    let count = 0;
    for (const frame of splitFrames(audio)) {
      this.timestampMs += 20;
      this.send({
        event: "media",
        media: {
          track: options.track ?? "inbound",
          timestamp: String(this.timestampMs),
          payload: toBase64(frame),
        },
      });
      if (options.paceMs && ++count % 10 === 0) await sleep(options.paceMs);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.send({ event: "stop" });
    this.ws.close(1000);
    await waitFor("media stream to close", () => this.closed);
  }

  terminate(): void {
    this.ws.terminate();
  }
}

export interface RestRequest {
  path: string;
  authorization: string | undefined;
  body: string;
}

/** Shared base: a real local HTTP server that records REST calls and runs carrier behavior. */
abstract class FakeCarrierServer {
  readonly requests: RestRequest[] = [];
  readonly streams: FakeMediaStream[] = [];
  /** Failures in carrier behavior that no caller was awaiting. */
  readonly errors: unknown[] = [];
  /** Delay before a redirected call opens its new media stream. */
  streamConnectDelayMs = 0;
  baseUrl = "";
  private readonly pendingWork = new Set<Promise<unknown>>();
  private readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const request: RestRequest = {
        path: req.url ?? "/",
        authorization: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      this.requests.push(request);
      const { status, body } = this.respond(request);
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });

  protected abstract respond(request: RestRequest): { status: number; body: unknown };

  async start(): Promise<this> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    this.baseUrl = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async drain(): Promise<void> {
    while (this.pendingWork.size > 0) {
      await Promise.allSettled([...this.pendingWork]);
    }
  }

  async stop(): Promise<void> {
    await this.drain();
    for (const stream of this.streams) stream.terminate();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  protected inBackground(work: () => Promise<unknown>): void {
    const task = work()
      .catch((error: unknown) => this.errors.push(error))
      .finally(() => {
        this.pendingWork.delete(task);
      });
    this.pendingWork.add(task);
  }

  protected get openStreams(): FakeMediaStream[] {
    return this.streams.filter((s) => !s.closed);
  }

  /** The newest stream with this role, once it is connected. */
  async stream(role: "agent" | "monitor", index = 0): Promise<FakeMediaStream> {
    return waitFor(`${role} stream ${index}`, () => this.streams.filter((s) => s.role === role)[index]);
  }
}

interface TwilioLeg {
  sid: string;
  form: URLSearchParams;
}

/** Fake Twilio: REST API, signed webhooks, TwiML execution and Media Streams. */
export class FakeTwilio extends FakeCarrierServer {
  readonly accountSid = "ACtest00000000000000000000000000";
  readonly authToken = "twilio-auth-token-for-tests";
  readonly legs: TwilioLeg[] = [];
  private streamCount = 0;

  protected respond(request: RestRequest): { status: number; body: unknown } {
    const expectedAuth = `Basic ${Buffer.from(`${this.accountSid}:${this.authToken}`).toString("base64")}`;
    if (request.authorization !== expectedAuth) {
      return { status: 401, body: { message: "Authenticate" } };
    }
    const form = new URLSearchParams(request.body);
    const base = `/2010-04-01/Accounts/${this.accountSid}/Calls`;

    if (request.path === `${base}.json`) {
      const leg = { sid: `CA${String(this.legs.length + 1).padStart(32, "0")}`, form };
      this.legs.push(leg);
      const twiml = form.get("Twiml");
      // The callee answers right away. A user leg waits for the test to act as the user.
      if (twiml) {
        this.inBackground(async () => {
          await this.postStatus(leg, "ringing");
          await this.postStatus(leg, "in-progress");
          await this.runStreamTwiml(leg, twiml);
        });
      }
      return { status: 201, body: { sid: leg.sid, status: "queued" } };
    }

    const leg = this.legs.find((l) => request.path === `${base}/${l.sid}.json`);
    if (!leg) return { status: 404, body: { message: "Call not found" } };
    const twiml = form.get("Twiml");
    this.inBackground(async () => {
      if (twiml) {
        await this.runStreamTwiml(leg, twiml);
      } else if (form.get("Status") === "completed") {
        if (leg === this.legs[0]) await Promise.all(this.openStreams.map((s) => s.close()));
        await this.postStatus(leg, "completed");
      }
    });
    return { status: 200, body: { sid: leg.sid } };
  }

  /** Forget the previous call, so a server whose API URL is fixed can place another one. */
  reset(): void {
    for (const stream of this.streams) stream.terminate();
    this.streams.length = 0;
    this.legs.length = 0;
    this.requests.length = 0;
    this.streamConnectDelayMs = 0;
  }

  /** New TwiML on a live call ends its current stream and connects the one it names. */
  private async runStreamTwiml(leg: TwilioLeg, twiml: string): Promise<void> {
    await Promise.all(this.openStreams.map((s) => s.close()));
    if (this.streams.length > 0) await sleep(this.streamConnectDelayMs);
    const streamUrl = xmlAttribute(twiml, "Stream", "url");
    if (!streamUrl) throw new Error(`TwiML has no Stream url: ${twiml}`);
    const streamSid = `MZ${String(++this.streamCount).padStart(32, "0")}`;
    this.streams.push(await FakeMediaStream.connect(streamUrl, streamSid, leg.sid, "twilio"));
  }

  /** REST updates sent for one leg after it was created. */
  updatesFor(leg: TwilioLeg): URLSearchParams[] {
    return this.requests
      .filter((r) => r.path.endsWith(`/Calls/${leg.sid}.json`))
      .map((r) => new URLSearchParams(r.body));
  }

  async postSigned(
    url: string,
    params: Record<string, string>,
    signature?: string
  ): Promise<Response> {
    return fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "X-Twilio-Signature":
          signature ?? (await computeTwilioSignature(this.authToken, url, params)),
      },
      body: new URLSearchParams(params).toString(),
    });
  }

  async postStatus(leg: TwilioLeg, status: string): Promise<void> {
    const response = await this.postSigned(leg.form.get("StatusCallback")!, {
      CallSid: leg.sid,
      CallStatus: status,
    });
    if (response.status !== 200) {
      throw new Error(`Status callback "${status}" was answered with ${response.status}`);
    }
  }

  private async postForTwiml(url: string, params: Record<string, string>): Promise<string> {
    const response = await this.postSigned(url, params);
    const twiml = await response.text();
    if (response.status !== 200) throw new Error(`${url} answered ${response.status}: ${twiml}`);
    return twiml;
  }

  /** The user picks up the screening call, and hears the TwiML this returns. */
  async userAnswers(): Promise<{ leg: TwilioLeg; twiml: string }> {
    const leg = await waitFor("the user leg to be dialed", () => this.legs[1]);
    await this.postStatus(leg, "ringing");
    const twiml = await this.postForTwiml(leg.form.get("Url")!, {
      CallSid: leg.sid,
      CallStatus: "in-progress",
    });
    return { leg, twiml };
  }

  async userPressesDigit(leg: TwilioLeg, screenTwiml: string, digit: string): Promise<string> {
    return this.postForTwiml(xmlAttribute(screenTwiml, "Gather", "action")!, {
      CallSid: leg.sid,
      CallStatus: "in-progress",
      Digits: digit,
    });
  }

  /** With hangupOnStar, * ends the Dial while the call itself is still in progress. */
  async userPressesStar(leg: TwilioLeg, conferenceTwiml: string): Promise<string> {
    return this.postForTwiml(xmlAttribute(conferenceTwiml, "Dial", "action")!, {
      CallSid: leg.sid,
      CallStatus: "in-progress",
      DialCallStatus: "completed",
    });
  }
}

interface TelnyxLeg {
  id: string;
  body: Record<string, unknown>;
}

/** Fake Telnyx Call Control v2: REST API, Ed25519-signed webhooks and media streaming. */
export class FakeTelnyx extends FakeCarrierServer {
  readonly apiKey = "telnyx-api-key-for-tests";
  readonly connectionId = "conn-123";
  readonly publicKey: string;
  readonly legs: TelnyxLeg[] = [];
  readonly conferenceId = "conf-abc-123";
  private readonly privateKey: KeyObject;
  private streamCount = 0;

  constructor() {
    super();
    const pair = generateKeyPairSync("ed25519");
    this.privateKey = pair.privateKey;
    // The raw key is the last 32 bytes of its SPKI encoding.
    this.publicKey = pair.publicKey
      .export({ type: "spki", format: "der" })
      .subarray(-32)
      .toString("base64");
  }

  protected respond(request: RestRequest): { status: number; body: unknown } {
    if (request.authorization !== `Bearer ${this.apiKey}`) {
      return { status: 401, body: { errors: [{ detail: "Authentication failed" }] } };
    }
    const body = JSON.parse(request.body) as Record<string, unknown>;

    if (request.path === "/v2/calls") {
      const leg = { id: `v3:leg-${this.legs.length + 1}`, body };
      this.legs.push(leg);
      if (typeof body.stream_url === "string") {
        const streamUrl = body.stream_url;
        this.inBackground(async () => {
          await this.postEvent(leg, "call.initiated");
          await this.postEvent(leg, "call.answered");
          await this.connectStream(leg, streamUrl);
        });
      }
      return { status: 200, body: { data: { call_control_id: leg.id } } };
    }
    if (request.path === "/v2/conferences") {
      return { status: 200, body: { data: { id: this.conferenceId } } };
    }
    if (request.path.endsWith("/actions/streaming_start")) {
      const streamUrl = body.stream_url as string;
      this.inBackground(async () => {
        await sleep(this.streamConnectDelayMs);
        await this.connectStream(this.legs[0]!, streamUrl);
      });
    }
    if (request.path === this.callAction(this.legs[0], "hangup")) {
      this.inBackground(async () => {
        await Promise.all(this.openStreams.map((s) => s.close()));
        await this.postEvent(this.legs[0]!, "call.hangup", { hangup_cause: "normal_clearing" });
      });
    }
    return { status: 200, body: { data: { result: "ok" } } };
  }

  callAction(leg: TelnyxLeg | undefined, action: string): string {
    return `/v2/calls/${encodeURIComponent(leg?.id ?? "")}/actions/${action}`;
  }

  private async connectStream(leg: TelnyxLeg, url: string): Promise<void> {
    const id = `telnyx-stream-${++this.streamCount}`;
    this.streams.push(await FakeMediaStream.connect(url, id, leg.id, "telnyx"));
  }

  /** Bodies of every request to one REST path, in order. */
  bodiesFor(path: string): Record<string, unknown>[] {
    return this.requests
      .filter((r) => r.path === path)
      .map((r) => JSON.parse(r.body) as Record<string, unknown>);
  }

  async sendWebhook(
    leg: TelnyxLeg,
    eventType: string,
    payload: Record<string, unknown> = {},
    signingKey: KeyObject = this.privateKey
  ): Promise<Response> {
    const body = JSON.stringify({
      data: {
        event_type: eventType,
        payload: { call_control_id: leg.id, client_state: leg.body.client_state, ...payload },
      },
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    return fetch(leg.body.webhook_url as string, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "telnyx-timestamp": timestamp,
        "telnyx-signature-ed25519": sign(
          null,
          Buffer.from(`${timestamp}|${body}`),
          signingKey
        ).toString("base64"),
      },
      body,
    });
  }

  async postEvent(
    leg: TelnyxLeg,
    eventType: string,
    payload: Record<string, unknown> = {}
  ): Promise<void> {
    const response = await this.sendWebhook(leg, eventType, payload);
    if (response.status !== 200) {
      throw new Error(`Event ${eventType} was answered with ${response.status}`);
    }
  }
}
