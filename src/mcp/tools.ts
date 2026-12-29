import { z } from "zod";
import type { CallSummary, ListenResult, ProgressCallback } from "../types.js";

export interface DialToolInput {
  to: string;
  purpose: string;
  greeting?: string;
  caller_id?: string;
  voice?: string;
  wait_for_answer?: boolean;
  timeout_s?: number;
  include_audio?: boolean;
}

export interface SpeakToolInput {
  call_id: string;
  text: string;
  wait_for_reply?: boolean;
  timeout_s?: number;
  silence_ms?: number;
  allow_barge_in?: boolean;
  voice?: string;
  include_audio?: boolean;
}

export interface ListenToolInput {
  call_id: string;
  wait_mode?: "turn" | "hold";
  timeout_s?: number;
  silence_ms?: number;
  include_audio?: boolean;
}

export interface PressKeysToolInput {
  call_id: string;
  digits: string;
  wait_for_reply?: boolean;
  timeout_s?: number;
  include_audio?: boolean;
}

export interface HandoffToUserToolInput {
  call_id: string;
  summary: string;
  user_phone?: string;
  hold_message?: string;
  timeout_s?: number;
}

export interface ReclaimCallToolInput {
  call_id: string;
  announcement?: string;
  wait_for_reply?: boolean;
  timeout_s?: number;
  include_audio?: boolean;
}

export interface HangupToolInput {
  call_id: string;
  farewell?: string;
}

export interface HandoffResult {
  call_id: string;
  status: "handed_off" | "handoff_declined" | "ended";
  message: string;
  elapsed_s: number;
}

/**
 * Runtime-agnostic backend interface implemented by CallManager (Node)
 * and the Durable Object proxy (Cloudflare Workers).
 */
export interface DialtoneBackend {
  dial(input: DialToolInput, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<ListenResult>;
  speak(input: SpeakToolInput, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<ListenResult>;
  listen(input: ListenToolInput, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<ListenResult>;
  pressKeys(input: PressKeysToolInput, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<ListenResult>;
  handoffToUser(input: HandoffToUserToolInput, onProgress?: ProgressCallback): Promise<HandoffResult>;
  reclaimCall(input: ReclaimCallToolInput, onProgress?: ProgressCallback, signal?: AbortSignal): Promise<ListenResult>;
  hangup(input: HangupToolInput): Promise<CallSummary>;
  getCallSummary(callId: string): Promise<CallSummary | null>;
  listCalls(): Promise<CallSummary[]>;
}

export const MCP_SERVER_INSTRUCTIONS = [
  "You are placing and conducting real phone calls on the user's behalf via Dialtone.",
  "Follow these practices for natural, reliable phone calls:",
  "1. Speak in short, plain spoken sentences. Never output markdown, URLs, or bullet lists in speak().",
  "2. When appropriate, identify yourself clearly as an AI assistant calling on behalf of the user.",
  "3. Keep turn latency low: speak() defaults to wait_for_reply=true so you hear the reply in one tool call. Omit dial(greeting=...) when calling businesses/IVRs so you do not talk over automated menus.",
  "4. Handle non-speech status cleanly: if status is 'ringing', call listen(); if 'on_hold' or hold music is playing, call listen(wait_mode='hold', timeout_s=40); if 'silence', check in once; if events include 'voicemail_beep', leave a brief message and call hangup().",
  "5. If speak() returns interrupted=true, the callee spoke over you: respond directly to their transcript instead of repeating your full line.",
  "6. Use press_keys() for IVR menus (use 'w' for a 0.5s pause). Never say keypad tones aloud.",
  "7. For identity verification, sensitive details, or live decisions, call handoff_to_user() with a 1-sentence summary, then call listen() to monitor quietly until the user hangs up or presses * to return control to you.",
  "8. Always end calls with hangup(farewell='...') in one step rather than calling speak('Goodbye') and leaving the line open. Keep include_audio=false unless you natively accept MCP audio blocks.",
].join("\n");

export const DialSchema = z.object({
  to: z.string().min(3).describe("Destination phone number in E.164 format, e.g. +14155551234."),
  purpose: z.string().min(2).max(240).describe("Brief reason for this call (used for logging and handoff context)."),
  greeting: z.string().max(400).optional().describe("Optional opening line spoken immediately upon answer to avoid dead air."),
  caller_id: z.string().optional().describe("Optional verified E.164 caller ID override."),
  voice: z.string().optional().describe("Optional Deepgram Aura-2 voice ID override."),
  wait_for_answer: z.boolean().optional().default(true).describe("Wait for pickup and initial greeting/IVR prompt before returning."),
  timeout_s: z.number().min(5).max(45).optional().default(30).describe("Max seconds to wait for answer and opening prompt (max 45)."),
  include_audio: z.boolean().optional().default(false).describe("Include captured WAV audio clip for native-audio models."),
});

export const SpeakSchema = z.object({
  call_id: z.string().min(1).describe("Active call ID returned by dial()."),
  text: z.string().min(1).max(1500).describe("Natural spoken sentence(s) to say on the call. Plain text only."),
  wait_for_reply: z.boolean().optional().default(true).describe("After speaking, immediately listen for the callee's reply."),
  timeout_s: z.number().min(1).max(45).optional().default(28).describe("Max seconds to wait for reply (max 45)."),
  silence_ms: z.number().min(300).max(5000).optional().default(900).describe("Silence duration after speech before ending the turn."),
  allow_barge_in: z.boolean().optional().default(true).describe("Stop speaking immediately if the callee interrupts."),
  voice: z.string().optional().describe("Optional TTS voice override."),
  include_audio: z.boolean().optional().default(false).describe("Include captured WAV audio clip in the tool result."),
});

export const ListenSchema = z.object({
  call_id: z.string().min(1).describe("Active call ID returned by dial()."),
  wait_mode: z.enum(["turn", "hold"]).optional().default("turn").describe("'turn' waits for the next spoken turn; 'hold' suppresses hold music and wakes when a human speaks."),
  timeout_s: z.number().min(0).max(45).optional().default(28).describe("Max seconds to wait (0 returns current state immediately; max 45)."),
  silence_ms: z.number().min(300).max(5000).optional().default(900).describe("Silence duration after speech to close the turn."),
  include_audio: z.boolean().optional().default(false).describe("Include captured WAV audio clip for native-audio models."),
});

export const PressKeysSchema = z.object({
  call_id: z.string().min(1).describe("Active call ID returned by dial()."),
  digits: z.string().min(1).max(64).describe("DTMF keys to press: 0-9, *, #, w (0.5s pause), W (1s pause)."),
  wait_for_reply: z.boolean().optional().default(true).describe("Listen for the next IVR prompt after sending keys."),
  timeout_s: z.number().min(1).max(45).optional().default(25).describe("Max seconds to wait for next prompt (max 45)."),
  include_audio: z.boolean().optional().default(false).describe("Include captured WAV audio clip in the tool result."),
});

export const HandoffToUserSchema = z.object({
  call_id: z.string().min(1).describe("Active call ID returned by dial()."),
  summary: z.string().min(2).max(300).describe("1-2 sentence briefing spoken to the user when their phone rings."),
  user_phone: z.string().optional().describe("Optional E.164 phone number override for the user."),
  hold_message: z.string().max(300).optional().describe("Optional line spoken to the callee while ringing the user."),
  timeout_s: z.number().min(10).max(45).optional().default(35).describe("Seconds to wait for the user to answer and press 1."),
});

export const ReclaimCallSchema = z.object({
  call_id: z.string().min(1).describe("Active call ID returned by dial()."),
  announcement: z.string().max(400).optional().describe("Optional line spoken to the callee once you reclaim the line."),
  wait_for_reply: z.boolean().optional().default(true).describe("Listen for the callee's reply after reclaiming."),
  timeout_s: z.number().min(1).max(45).optional().default(25).describe("Max seconds to wait for reply (max 45)."),
  include_audio: z.boolean().optional().default(false).describe("Include captured WAV audio clip in the tool result."),
});

export const HangupSchema = z.object({
  call_id: z.string().min(1).describe("Active call ID returned by dial()."),
  farewell: z.string().max(300).optional().describe("Optional brief goodbye spoken before hanging up."),
});

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "dial",
    description:
      "Place an outbound phone call using your verified caller ID. Optionally speaks a greeting on pickup and listens for the callee's opening line or IVR prompt.",
    inputSchema: {
      type: "object",
      required: ["to", "purpose"],
      properties: {
        to: { type: "string", minLength: 3, description: "Destination phone number in E.164 format, e.g. +14155551234." },
        purpose: { type: "string", minLength: 2, maxLength: 240, description: "Brief reason for the call." },
        greeting: { type: "string", maxLength: 400, description: "Optional opening line spoken immediately on answer." },
        caller_id: { type: "string", description: "Optional verified E.164 caller ID override." },
        voice: { type: "string", description: "Optional TTS voice override." },
        wait_for_answer: { type: "boolean", default: true, description: "Wait for pickup and opening utterance." },
        timeout_s: { type: "number", default: 30, minimum: 5, maximum: 45, description: "Max seconds to wait for answer and opening prompt (max 45)." },
        include_audio: { type: "boolean", default: false, description: "Include WAV audio clip. Leave false unless you natively accept MCP audio content blocks." },
      },
    },
  },
  {
    name: "speak",
    description:
      "Speak natural text onto an active call with barge-in support. Defaults to wait_for_reply=true so you hear the callee's response in one turn. Returns interrupted=true and spoken_ratio if the callee spoke over you.",
    inputSchema: {
      type: "object",
      required: ["call_id", "text"],
      properties: {
        call_id: { type: "string", minLength: 1, description: "Active call ID returned by dial()." },
        text: { type: "string", minLength: 1, maxLength: 1500, description: "Plain spoken text (no markdown)." },
        wait_for_reply: { type: "boolean", default: true, description: "After speaking, immediately listen for the callee's reply." },
        timeout_s: { type: "number", default: 28, minimum: 1, maximum: 45, description: "Max seconds to wait for reply (max 45)." },
        silence_ms: { type: "number", default: 900, minimum: 300, maximum: 5000, description: "Silence duration after speech before ending the turn." },
        allow_barge_in: { type: "boolean", default: true, description: "Stop speaking immediately if the callee interrupts." },
        voice: { type: "string", description: "Optional Deepgram Aura-2 TTS voice override." },
        include_audio: { type: "boolean", default: false, description: "Include WAV audio clip. Leave false unless you natively accept MCP audio content blocks." },
      },
    },
  },
  {
    name: "listen",
    description:
      "Listen on an active call. Use wait_mode='hold' to sit silently through hold music until a live human speaks. Pass timeout_s=0 to inspect status and unread transcript immediately. During a user handoff, returns speaker-tagged transcript and notifies when the user returns control.",
    inputSchema: {
      type: "object",
      required: ["call_id"],
      properties: {
        call_id: { type: "string", minLength: 1, description: "Active call ID returned by dial()." },
        wait_mode: { type: "string", enum: ["turn", "hold"], default: "turn", description: "'turn' waits for the next spoken turn; 'hold' suppresses hold music and wakes when a human speaks." },
        timeout_s: { type: "number", default: 28, minimum: 0, maximum: 45, description: "Max seconds to wait (0 returns current state immediately; max 45)." },
        silence_ms: { type: "number", default: 900, minimum: 300, maximum: 5000, description: "Silence duration after speech to close the turn." },
        include_audio: { type: "boolean", default: false, description: "Include WAV audio clip. Leave false unless you natively accept MCP audio content blocks." },
      },
    },
  },
  {
    name: "press_keys",
    description:
      "Send DTMF keypad tones to navigate an IVR phone tree (0-9, *, #, w for 0.5s pause, W for 1s pause), then optionally listen for the next prompt.",
    inputSchema: {
      type: "object",
      required: ["call_id", "digits"],
      properties: {
        call_id: { type: "string", minLength: 1, description: "Active call ID returned by dial()." },
        digits: { type: "string", minLength: 1, maxLength: 64, description: "Digits and pauses, e.g. '1' or 'w1234#'." },
        wait_for_reply: { type: "boolean", default: true, description: "Listen for the next IVR prompt after sending keys." },
        timeout_s: { type: "number", default: 25, minimum: 1, maximum: 45, description: "Max seconds to wait for next prompt (max 45)." },
        include_audio: { type: "boolean", default: false, description: "Include WAV audio clip. Leave false unless you natively accept MCP audio content blocks." },
      },
    },
  },
  {
    name: "handoff_to_user",
    description:
      "Bridge the user's real cell phone into the call inside a conference room (e.g. for identity verification). Rings the user with your spoken summary and requires pressing 1 so voicemail cannot hijack the call. You stay silently on the line and automatically regain control when the user hangs up or presses *.",
    inputSchema: {
      type: "object",
      required: ["call_id", "summary"],
      properties: {
        call_id: { type: "string", minLength: 1, description: "Active call ID returned by dial()." },
        summary: { type: "string", minLength: 2, maxLength: 300, description: "Brief spoken briefing for the user when their phone rings." },
        user_phone: { type: "string", description: "Optional E.164 phone override." },
        hold_message: { type: "string", maxLength: 300, description: "Optional line spoken to the callee while ringing the user." },
        timeout_s: { type: "number", default: 35, minimum: 10, maximum: 45, description: "Seconds to wait for the user to answer and press 1 (max 45)." },
      },
    },
  },
  {
    name: "reclaim_call",
    description:
      "Take direct voice and DTMF control back from a user handoff conference and optionally announce your return to the callee.",
    inputSchema: {
      type: "object",
      required: ["call_id"],
      properties: {
        call_id: { type: "string", minLength: 1, description: "Active call ID returned by dial()." },
        announcement: { type: "string", maxLength: 400, description: "Optional line spoken to the callee upon reclaiming." },
        wait_for_reply: { type: "boolean", default: true, description: "Listen for the callee's reply after reclaiming." },
        timeout_s: { type: "number", default: 25, minimum: 1, maximum: 45, description: "Max seconds to wait for reply (max 45)." },
        include_audio: { type: "boolean", default: false, description: "Include WAV audio clip. Leave false unless you natively accept MCP audio content blocks." },
      },
    },
  },
  {
    name: "hangup",
    description:
      "Optionally speak a farewell and end the phone call cleanly, returning the full call transcript and duration.",
    inputSchema: {
      type: "object",
      required: ["call_id"],
      properties: {
        call_id: { type: "string", minLength: 1, description: "Active call ID returned by dial()." },
        farewell: { type: "string", maxLength: 300, description: "Optional brief goodbye spoken before disconnecting." },
      },
    },
  },
];

export type McpContentBlock =
  | { type: "text"; text: string }
  | { type: "audio"; data: string; mimeType: string };

export interface McpToolCallResult {
  content: McpContentBlock[];
  isError?: boolean;
}

function formatListenToolResult(result: ListenResult): McpToolCallResult {
  const { audio_clip, ...jsonPayload } = result;
  const content: McpContentBlock[] = [
    {
      type: "text",
      text: JSON.stringify(jsonPayload, null, 2),
    },
  ];
  if (audio_clip) {
    content.push({
      type: "audio",
      data: audio_clip.base64,
      mimeType: audio_clip.mimeType,
    });
  }
  return { content };
}

export async function dispatchToolCall(
  backend: DialtoneBackend,
  name: string,
  rawArgs: unknown,
  onProgress?: ProgressCallback,
  signal?: AbortSignal
): Promise<McpToolCallResult> {
  try {
    switch (name) {
      case "dial": {
        const input = DialSchema.parse(rawArgs ?? {});
        const res = await backend.dial(input, onProgress, signal);
        return formatListenToolResult(res);
      }
      case "speak": {
        const input = SpeakSchema.parse(rawArgs ?? {});
        const res = await backend.speak(input, onProgress, signal);
        return formatListenToolResult(res);
      }
      case "listen": {
        const input = ListenSchema.parse(rawArgs ?? {});
        const res = await backend.listen(input, onProgress, signal);
        return formatListenToolResult(res);
      }
      case "press_keys": {
        const input = PressKeysSchema.parse(rawArgs ?? {});
        const res = await backend.pressKeys(input, onProgress, signal);
        return formatListenToolResult(res);
      }
      case "handoff_to_user": {
        const input = HandoffToUserSchema.parse(rawArgs ?? {});
        const res = await backend.handoffToUser(input, onProgress);
        return {
          content: [{ type: "text", text: JSON.stringify(res, null, 2) }],
        };
      }
      case "reclaim_call": {
        const input = ReclaimCallSchema.parse(rawArgs ?? {});
        const res = await backend.reclaimCall(input, onProgress, signal);
        return formatListenToolResult(res);
      }
      case "hangup": {
        const input = HangupSchema.parse(rawArgs ?? {});
        const summary = await backend.hangup(input);
        return {
          content: [{ type: "text", text: JSON.stringify(summary, null, 2) }],
        };
      }
      default:
        return {
          isError: true,
          content: [{ type: "text", text: `Unknown tool: ${name}` }],
        };
    }
  } catch (err) {
    let message: string;
    if (err instanceof z.ZodError) {
      const issues = err.issues
        .map((i) => `${i.path.length > 0 ? i.path.join(".") : "input"}: ${i.message}`)
        .join("; ");
      message = `Invalid arguments for ${name}: ${issues}`;
    } else {
      message = err instanceof Error ? err.message : String(err);
    }
    return {
      isError: true,
      content: [{ type: "text", text: message }],
    };
  }
}
