import { TelnyxCarrier } from "../carriers/telnyx.js";
import { TwilioCarrier } from "../carriers/twilio.js";
import type { CarrierAdapter } from "../carriers/types.js";
import type {
  DialToolInput,
  OperatorBackend,
  HandoffResult,
  HandoffToUserToolInput,
  HangupToolInput,
  ListenToolInput,
  PressKeysToolInput,
  ReclaimCallToolInput,
  SpeakToolInput,
} from "../mcp/tools.js";
import { generateRandomToken } from "../security/auth.js";
import { DeepgramSttProvider, DeepgramTtsProvider } from "../speech/deepgram.js";
import type { SttProvider, TtsProvider } from "../speech/types.js";
import type { CallSummary, OperatorConfig, ListenResult, ProgressCallback } from "../types.js";
import { CallRoom } from "./call-room.js";

const MAX_RETAINED_ENDED_CALLS = 100;
const ENDED_CALL_TTL_MS = 60 * 60 * 1000;

export interface CallManagerOptions {
  config: OperatorConfig;
  carrier?: CarrierAdapter;
  sttProvider?: SttProvider;
  ttsProvider?: TtsProvider;
  now?: () => number;
}

export function createCarrierAdapter(
  config: OperatorConfig,
  fetchFn?: typeof fetch
): CarrierAdapter {
  if (config.carrier === "twilio") {
    if (!config.twilio) {
      throw new Error("Twilio configuration is missing.");
    }
    return new TwilioCarrier(config.twilio, fetchFn);
  }
  if (!config.telnyx) {
    throw new Error("Telnyx configuration is missing.");
  }
  return new TelnyxCarrier(config.telnyx, fetchFn);
}

export function createDefaultSpeechProviders(config: OperatorConfig): {
  sttProvider: SttProvider;
  ttsProvider: TtsProvider;
} {
  return {
    sttProvider: new DeepgramSttProvider({
      apiKey: config.deepgramApiKey,
      sttUrl: config.deepgramSttUrl,
    }),
    ttsProvider: new DeepgramTtsProvider({
      apiKey: config.deepgramApiKey,
      ttsUrl: config.deepgramTtsUrl,
      voice: config.ttsVoice,
    }),
  };
}

/**
 * In-memory multi-call manager used by the Node.js runtime (Fly.io, Docker, Pi)
 * and by integration/E2E tests.
 */
export class CallManager implements OperatorBackend {
  readonly config: OperatorConfig;
  readonly carrier: CarrierAdapter;
  readonly sttProvider: SttProvider;
  readonly ttsProvider: TtsProvider;

  private readonly rooms = new Map<string, CallRoom>();
  private readonly now: () => number;

  constructor(options: CallManagerOptions) {
    this.config = options.config;
    this.carrier = options.carrier ?? createCarrierAdapter(options.config);
    const defaults =
      options.sttProvider && options.ttsProvider
        ? null
        : createDefaultSpeechProviders(options.config);
    this.sttProvider = options.sttProvider ?? defaults!.sttProvider;
    this.ttsProvider = options.ttsProvider ?? defaults!.ttsProvider;
    this.now = options.now ?? (() => Date.now());
  }

  getRoom(callId: string): CallRoom | undefined {
    return this.rooms.get(callId);
  }

  private requireRoom(callId: string): CallRoom {
    const room = this.rooms.get(callId);
    if (!room) {
      throw new Error(`Call not found: "${callId}". Check the call_id returned by dial().`);
    }
    return room;
  }

  private pruneEndedRooms(): void {
    const cutoff = this.now() - ENDED_CALL_TTL_MS;
    const ended: Array<[string, number]> = [];
    for (const [id, room] of this.rooms) {
      if (room.currentPhase === "ended") {
        const endedAt = room.getSummary().ended_at_ms ?? 0;
        if (endedAt > 0 && endedAt < cutoff) {
          this.rooms.delete(id);
        } else {
          ended.push([id, endedAt]);
        }
      }
    }
    if (ended.length > MAX_RETAINED_ENDED_CALLS) {
      ended.sort((a, b) => a[1] - b[1]);
      const toRemove = ended.length - MAX_RETAINED_ENDED_CALLS;
      for (let i = 0; i < toRemove; i++) {
        this.rooms.delete(ended[i]![0]);
      }
    }
  }

  async dial(
    input: DialToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    this.pruneEndedRooms();
    const callId = `call_${generateRandomToken(8)}`;
    const room = new CallRoom({
      callId,
      config: this.config,
      carrier: this.carrier,
      sttProvider: this.sttProvider,
      ttsProvider: this.ttsProvider,
      now: this.now,
    });
    this.rooms.set(callId, room);
    try {
      return await room.dial(input, onProgress, signal);
    } catch (err) {
      // Do not leak rooms for rejected dials (for example emergency or invalid numbers).
      if (room.getSummary().started_at_ms === 0 || room.currentPhase === "ended") {
        this.rooms.delete(callId);
      }
      throw err;
    }
  }

  async speak(
    input: SpeakToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.requireRoom(input.call_id).speak(input, onProgress, signal);
  }

  async listen(
    input: ListenToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.requireRoom(input.call_id).listen(input, onProgress, signal);
  }

  async pressKeys(
    input: PressKeysToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.requireRoom(input.call_id).pressKeys(input, onProgress, signal);
  }

  async handoffToUser(
    input: HandoffToUserToolInput,
    onProgress?: ProgressCallback
  ): Promise<HandoffResult> {
    return this.requireRoom(input.call_id).handoffToUser(input, onProgress);
  }

  async reclaimCall(
    input: ReclaimCallToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    return this.requireRoom(input.call_id).reclaimCall(input, onProgress, signal);
  }

  async hangup(input: HangupToolInput): Promise<CallSummary> {
    return this.requireRoom(input.call_id).hangup(input);
  }

  async getCallSummary(callId: string): Promise<CallSummary | null> {
    const room = this.rooms.get(callId);
    return room ? room.getSummary() : null;
  }

  async listCalls(): Promise<CallSummary[]> {
    this.pruneEndedRooms();
    return Array.from(this.rooms.values()).map((r) => r.getSummary());
  }

  async handleWebhook(
    carrierName: string,
    subpath: string,
    callId: string,
    request: Request
  ): Promise<Response> {
    if (carrierName !== this.carrier.name) {
      return new Response("Carrier mismatch", { status: 404 });
    }

    const rawBody = await request.text();
    if (this.config.verifyWebhookSignatures) {
      const valid = await this.carrier.verifyWebhookSignature(
        request,
        rawBody,
        this.config.publicBaseUrl
      );
      if (!valid) {
        return new Response("Invalid webhook signature", { status: 403 });
      }
    }

    const room = this.rooms.get(callId);
    const result = await this.carrier.handleWebhook(subpath, request, rawBody, {
      callId,
      publicBaseUrl: this.config.publicBaseUrl,
      streamToken: "",
      handoffSummary: room?.currentHandoffSummary,
      isHandoffPending: room?.currentPhase === "handoff_ringing",
      isCallEnded: !room || room.currentPhase === "ended",
    });

    if (room) {
      for (const event of result.events) {
        await room.handleCarrierEvent(event);
      }
    }

    return new Response(result.body, {
      status: result.status,
      headers: { "Content-Type": result.contentType },
    });
  }
}
