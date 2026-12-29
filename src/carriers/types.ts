import type { CarrierName } from "../types.js";

export type MediaTrack = "inbound" | "outbound";

export interface DialLegParams {
  callId: string;
  to: string;
  from: string;
  publicBaseUrl: string;
  streamToken: string;
  maxDurationS?: number;
}

export interface DialLegResult {
  providerCallId: string;
}

export interface HandoffDialParams {
  callId: string;
  calleeProviderCallId: string;
  userPhone: string;
  from: string;
  summary: string;
  publicBaseUrl: string;
  streamToken: string;
  maxDurationS?: number;
}

export interface HandoffDialResult {
  userProviderCallId: string;
}

export interface BridgeToConferenceParams {
  callId: string;
  calleeProviderCallId: string;
  userProviderCallId: string;
  publicBaseUrl: string;
  streamToken: string;
}

export interface BridgeToConferenceResult {
  conferenceId?: string;
}

export interface ReclaimCallParams {
  callId: string;
  calleeProviderCallId: string;
  userProviderCallId?: string;
  conferenceId?: string;
  publicBaseUrl: string;
  streamToken: string;
}

export interface WebhookResult {
  status: number;
  contentType: string;
  body: string;
  events: NormalizedCarrierEvent[];
}

export type NormalizedCarrierEvent =
  | {
      kind: "call_status";
      callId: string;
      leg: "callee" | "user";
      providerCallId: string;
      status: "initiated" | "ringing" | "answered" | "completed" | "busy" | "no_answer" | "failed" | "canceled";
      reason?: string;
    }
  | {
      kind: "handoff_accepted";
      callId: string;
      userProviderCallId: string;
    }
  | {
      kind: "handoff_declined";
      callId: string;
      userProviderCallId?: string;
      reason: string;
    }
  | {
      kind: "user_left_conference";
      callId: string;
      reason: "hangup" | "star_key" | "completed";
    }
  | {
      kind: "callee_left_conference";
      callId: string;
      reason: string;
    }
  | {
      kind: "streaming_stopped";
      callId: string;
      providerCallId: string;
    };

export type NormalizedMediaInbound =
  | {
      kind: "connected";
    }
  | {
      kind: "start";
      streamId: string;
      providerCallId?: string;
      tracks: MediaTrack[];
    }
  | {
      kind: "audio";
      track: MediaTrack;
      payloadMulaw: Uint8Array;
      timestampMs?: number;
    }
  | {
      kind: "mark";
      name: string;
    }
  | {
      kind: "dtmf";
      digit: string;
    }
  | {
      kind: "stop";
      streamId?: string;
    };

export interface CarrierAdapter {
  readonly name: CarrierName;

  /** Initiate an outbound PSTN call connected to our bidirectional media stream. */
  dialCallee(params: DialLegParams): Promise<DialLegResult>;

  /** Initiate the screening call to the user's real phone while callee stays live. */
  dialUserForHandoff(params: HandoffDialParams): Promise<HandoffDialResult>;

  /** Move callee into the shared conference room with speaker-separated silent monitoring. */
  bridgeCalleeToConference(params: BridgeToConferenceParams): Promise<BridgeToConferenceResult>;

  /** Return callee from conference room back to direct agent bidirectional media stream. */
  reclaimCalleeFromConference(params: ReclaimCallParams): Promise<void>;

  /** Send DTMF digits via carrier REST if needed, or return false to send over WebSocket. */
  sendDtmfRest?(providerCallId: string, digits: string): Promise<boolean>;

  /** Hang up a single call leg. */
  hangupLeg(providerCallId: string): Promise<void>;

  /** Verify cryptographic webhook signature from carrier. */
  verifyWebhookSignature(request: Request, rawBody: string, publicBaseUrl: string): Promise<boolean>;

  /** Handle carrier webhook callback and return HTTP response + normalized events. */
  handleWebhook(
    subpath: string,
    request: Request,
    rawBody: string,
    context: {
      callId: string;
      publicBaseUrl: string;
      streamToken: string;
      handoffSummary?: string;
      isHandoffPending?: boolean;
      isCallEnded?: boolean;
    }
  ): Promise<WebhookResult>;

  /** Parse an inbound carrier media WebSocket message. */
  parseMediaMessage(raw: string): NormalizedMediaInbound | null;

  /** Format an outbound 8kHz mu-law audio frame for the carrier media WebSocket. */
  formatOutboundAudio(streamId: string, mulawBytes: Uint8Array): string;

  /** Format an outbound barge-in clear command for the carrier media WebSocket. */
  formatClearAudio(streamId: string): string;

  /** Format an outbound mark event for playback/DTMF completion tracking. */
  formatMark(streamId: string, name: string): string;

  /** Format an outbound native WebSocket DTMF event, or null if carrier uses REST or in-band audio. */
  formatOutboundDtmf(streamId: string, digits: string): string | null;
}
