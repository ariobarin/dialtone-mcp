export type CarrierName = "twilio" | "telnyx";

export type CallPhase =
  | "idle"
  | "dialing"
  | "ringing"
  | "connected"
  | "handoff_ringing"
  | "in_handoff"
  | "reclaiming"
  | "ended";

export type AudioState =
  | "silence"
  | "ringing"
  | "speech"
  | "hold_music"
  | "hold_announcement"
  | "dtmf"
  | "voicemail_beep";

export type SpeakerRole = "callee" | "agent" | "user" | "system";

export interface TranscriptEntry {
  id: number;
  speaker: SpeakerRole;
  text: string;
  timestampMs: number;
  isFinal: boolean;
  confidence?: number;
}

export interface CallEvent {
  type:
    | "dialing"
    | "ringing"
    | "answered"
    | "speech_started"
    | "speech_ended"
    | "barge_in"
    | "hold_music_started"
    | "hold_music_ended"
    | "hold_announcement"
    | "dtmf_sent"
    | "dtmf_received"
    | "voicemail_beep"
    | "handoff_started"
    | "handoff_joined"
    | "handoff_declined"
    | "reclaimed"
    | "ended"
    | "error";
  timestampMs: number;
  detail?: string;
}

export interface AudioClip {
  mimeType: "audio/wav";
  base64: string;
  durationMs: number;
  sampleRate: number;
}

export interface ListenResult {
  call_id: string;
  phase: CallPhase;
  status:
    | "speech"
    | "on_hold"
    | "silence"
    | "ringing"
    | "in_handoff"
    | "reclaimed"
    | "ended"
    | "timeout";
  audio_state: AudioState;
  transcript: string;
  entries: Array<{
    speaker: SpeakerRole;
    text: string;
    timestamp_ms: number;
  }>;
  events: Array<{
    type: CallEvent["type"];
    detail?: string;
    timestamp_ms: number;
  }>;
  elapsed_s: number;
  hold_duration_s?: number;
  interrupted?: boolean;
  spoken_ratio?: number;
  end_reason?: string;
  audio_clip?: AudioClip;
}

export interface CallSummary {
  call_id: string;
  to: string;
  from: string;
  purpose: string;
  carrier: CarrierName;
  phase: CallPhase;
  audio_state: AudioState;
  started_at_ms: number;
  answered_at_ms?: number;
  ended_at_ms?: number;
  duration_s: number;
  end_reason?: string;
  transcript: Array<{
    speaker: SpeakerRole;
    text: string;
    timestamp_ms: number;
  }>;
}

export interface ProgressCallback {
  (progress: number, total: number | undefined, message: string): void | Promise<void>;
}

export interface DialtoneConfig {
  mcpAuthToken: string;
  publicBaseUrl: string;
  carrier: CarrierName;
  callerId: string;
  userPhoneNumber: string;
  handoffCallerId: string;
  twilio?: {
    accountSid: string;
    authToken: string;
    apiBaseUrl: string;
    dtmfMode: "websocket" | "inband";
  };
  telnyx?: {
    apiKey: string;
    connectionId: string;
    publicKey?: string;
    apiBaseUrl: string;
  };
  deepgramApiKey: string;
  deepgramSttUrl: string;
  deepgramTtsUrl: string;
  ttsVoice: string;
  allowedCountries: string[];
  blockedNumbers: string[];
  maxCallDurationS: number;
  verifyWebhookSignatures: boolean;
  port: number;
}
