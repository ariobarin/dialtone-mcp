import { generateDtmfMulaw, validateDtmfDigits } from "../audio/dtmf.js";
import { mulawToWavBase64 } from "../audio/mulaw.js";
import { AudioRingBuffer } from "../audio/ring-buffer.js";
import { AudioAnalyzer, isHoldAnnouncementText } from "../audio/vad.js";
import type {
  CarrierAdapter,
  MediaTrack,
  NormalizedCarrierEvent,
} from "../carriers/types.js";
import { normalizeE164, validateDestinationNumber } from "../config.js";
import type {
  DialToolInput,
  HandoffResult,
  HandoffToUserToolInput,
  HangupToolInput,
  ListenToolInput,
  PressKeysToolInput,
  ReclaimCallToolInput,
  SpeakToolInput,
} from "../mcp/tools.js";
import { signStreamToken } from "../security/auth.js";
import type { SttProvider, SttSession, TtsProvider } from "../speech/types.js";
import type {
  AudioClip,
  AudioState,
  CallEvent,
  CallPhase,
  CallSummary,
  DialtoneConfig,
  ListenResult,
  ProgressCallback,
  SpeakerRole,
  TranscriptEntry,
} from "../types.js";

const SAMPLE_RATE = 8000;
const FRAME_BYTES = 160; // 20 ms at 8 kHz mu-law
const PREROLL_BYTES = 12_000; // 1.5 s pre-roll so hold-music wakeups never clip first syllables
const CAPTURE_BUFFER_BYTES = 360_000; // 45 s max audio clip capture
const PROGRESS_INTERVAL_MS = 8_000;
const BARGE_IN_MIN_SPEECH_MS = 200;
const STT_RETRY_BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 15_000] as const;

export interface MediaSocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

export interface PersistedCallLegs {
  callId: string;
  phase: CallPhase;
  calleeProviderCallId: string;
  userProviderCallId?: string;
  conferenceId?: string;
}

export interface CallRoomDependencies {
  callId: string;
  config: DialtoneConfig;
  carrier: CarrierAdapter;
  sttProvider: SttProvider;
  ttsProvider: TtsProvider;
  now?: () => number;
}

interface ActiveTtsState {
  abort: AbortController;
  totalBytes: number;
  sentBytes: number;
  startedAtMs: number;
  allowBargeIn: boolean;
  interrupted: boolean;
}

export class CallRoom {
  readonly callId: string;

  private readonly config: DialtoneConfig;
  private readonly carrier: CarrierAdapter;
  private readonly sttProvider: SttProvider;
  private readonly ttsProvider: TtsProvider;
  private readonly now: () => number;

  private to = "";
  private from = "";
  private purpose = "";
  private voice: string;

  private phase: CallPhase = "idle";
  private calleeProviderCallId = "";
  private userProviderCallId: string | undefined;
  private conferenceId: string | undefined;
  private handoffSummary: string | undefined;
  private endReason: string | undefined;
  private hangupRequested = false;

  private startedAtMs = 0;
  private answeredAtMs: number | undefined;
  private endedAtMs: number | undefined;

  private mediaSocket: MediaSocketLike | null = null;
  private mediaRole: "agent" | "monitor" = "agent";
  private streamId = "";
  private pendingGreeting: string | undefined;
  private dialWaitingForAnswer = false;

  private readonly analyzer = new AudioAnalyzer();
  private readonly preRoll = new AudioRingBuffer(PREROLL_BYTES);
  private readonly captureBuffer = new AudioRingBuffer(CAPTURE_BUFFER_BYTES);
  private sttGatedForHold = false;
  private readonly unheardAudio = new AudioRingBuffer(PREROLL_BYTES);
  private readonly unheardUserAudio = new AudioRingBuffer(PREROLL_BYTES);

  private calleeStt: SttSession | null = null;
  private calleeSttOpening: Promise<void> | null = null;
  private calleeSttFailures = 0;
  private calleeSttNextRetryMs = 0;

  private userStt: SttSession | null = null;
  private userSttOpening: Promise<void> | null = null;
  private userSttFailures = 0;
  private userSttNextRetryMs = 0;

  private transcript: TranscriptEntry[] = [];
  private nextTranscriptId = 1;
  private readTranscriptCursor = 0;
  private interimCalleeText = "";
  private interimUserText = "";
  private lastCalleeFinalMs = 0;
  private utteranceEndedSeq = 0;
  private listenGeneration = 0;

  private events: CallEvent[] = [];
  private readEventCursor = 0;
  private handoffGeneration = 0;
  private handoffBridgePromise: Promise<void> | null = null;
  private handoffOutcome: { status: "accepted" | "declined"; reason?: string } | null = null;
  private reclaimedNotice = false;
  private reclaimPromise: Promise<void> | null = null;
  private awaitingAgentStream = false;

  private activeTts: ActiveTtsState | null = null;
  private markCounter = 0;
  private readonly pendingMarks = new Map<string, () => void>();
  private readonly waiters = new Set<() => void>();
  private maxDurationTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: CallRoomDependencies) {
    this.callId = deps.callId;
    this.config = deps.config;
    this.carrier = deps.carrier;
    this.sttProvider = deps.sttProvider;
    this.ttsProvider = deps.ttsProvider;
    this.now = deps.now ?? (() => Date.now());
    this.voice = deps.config.ttsVoice;
  }

  get currentPhase(): CallPhase {
    return this.phase;
  }

  private getPhase(): CallPhase {
    return this.phase;
  }

  private getHandoffOutcome(): { status: "accepted" | "declined"; reason?: string } | null {
    return this.handoffOutcome;
  }

  get currentAudioState(): AudioState {
    return this.analyzer.state;
  }

  get currentHandoffSummary(): string | undefined {
    return this.handoffSummary;
  }

  getPersistedLegs(): PersistedCallLegs {
    return {
      callId: this.callId,
      phase: this.phase,
      calleeProviderCallId: this.calleeProviderCallId,
      ...(this.userProviderCallId ? { userProviderCallId: this.userProviderCallId } : {}),
      ...(this.conferenceId ? { conferenceId: this.conferenceId } : {}),
    };
  }

  getSummary(): CallSummary {
    const endTime = this.endedAtMs ?? this.now();
    const durationMs = this.startedAtMs > 0 ? Math.max(0, endTime - this.startedAtMs) : 0;
    return {
      call_id: this.callId,
      to: this.to,
      from: this.from,
      purpose: this.purpose,
      carrier: this.carrier.name,
      phase: this.phase,
      audio_state: this.analyzer.state,
      started_at_ms: this.startedAtMs,
      ...(this.answeredAtMs !== undefined ? { answered_at_ms: this.answeredAtMs } : {}),
      ...(this.endedAtMs !== undefined ? { ended_at_ms: this.endedAtMs } : {}),
      duration_s: Math.round(durationMs / 100) / 10,
      ...(this.endReason ? { end_reason: this.endReason } : {}),
      transcript: this.transcript
        .filter((t) => t.isFinal)
        .map((t) => ({
          speaker: t.speaker,
          text: t.text,
          timestamp_ms: t.timestampMs,
        })),
    };
  }

  async dial(
    input: DialToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    if (this.phase !== "idle") {
      throw new Error(`Call ${this.callId} has already been initiated (phase: ${this.phase}).`);
    }

    const to = validateDestinationNumber(input.to, this.config);
    const from = input.caller_id ? normalizeE164(input.caller_id) : this.config.callerId;
    this.to = to;
    this.from = from;
    this.purpose = input.purpose.trim();
    if (input.voice) this.voice = input.voice;
    this.pendingGreeting = input.greeting?.trim() || undefined;

    this.startedAtMs = this.now();
    this.phase = "dialing";
    this.dialWaitingForAnswer = input.wait_for_answer !== false;
    this.pushEvent("dialing", `Dialing ${to} from ${from}`);
    this.armMaxDurationTimer();

    const streamToken = await signStreamToken(this.callId, this.config.mcpAuthToken, "agent");

    try {
      const dialed = await this.carrier.dialCallee({
        callId: this.callId,
        to,
        from,
        publicBaseUrl: this.config.publicBaseUrl,
        streamToken,
        maxDurationS: this.config.maxCallDurationS,
      });
      this.calleeProviderCallId = dialed.providerCallId;
    } catch (err) {
      this.dialWaitingForAnswer = false;
      const msg = err instanceof Error ? err.message : String(err);
      this.markEnded(`dial_failed: ${msg}`);
      throw err;
    }

    // If hangup() was requested while dialCallee was still in flight, disconnect immediately.
    if (this.hangupRequested || this.getPhase() === "ended") {
      this.dialWaitingForAnswer = false;
      await this.carrier.hangupLeg(this.calleeProviderCallId).catch(() => undefined);
      this.markEnded("agent_hangup");
      return this.buildListenResult("ended", 0, Boolean(input.include_audio));
    }

    const timeoutMs = Math.min(45_000, Math.max(5_000, (input.timeout_s ?? 30) * 1000));
    if (onProgress) {
      await onProgress(0, Math.round(timeoutMs / 1000), `dialing:${this.callId}`);
    }

    if (input.wait_for_answer === false) {
      this.dialWaitingForAnswer = false;
      return this.buildListenResult("ringing", 0, false);
    }

    const waitStarted = this.now();
    const deadline = waitStarted + timeoutMs;

    try {
      await this.waitUntil(
        deadline,
        () => this.phase === "ended" || (this.phase === "connected" && this.streamId !== ""),
        onProgress,
        `dialing:${this.callId}`
      );
    } finally {
      this.dialWaitingForAnswer = false;
    }

    if (this.getPhase() === "ended") {
      return this.buildListenResult("ended", this.now() - waitStarted, Boolean(input.include_audio));
    }

    if (this.getPhase() !== "connected") {
      return this.buildListenResult("ringing", this.now() - waitStarted, Boolean(input.include_audio));
    }

    // Once dialed and connected, never throw without returning call_id to the agent.
    if (this.pendingGreeting) {
      const greeting = this.pendingGreeting;
      this.pendingGreeting = undefined;
      const remainingS = Math.max(1, (deadline - this.now()) / 1000);
      try {
        return await this.speak(
          {
            call_id: this.callId,
            text: greeting,
            wait_for_reply: remainingS >= 2,
            timeout_s: Math.min(45, Math.max(1, remainingS)),
            allow_barge_in: true,
            voice: input.voice,
            include_audio: input.include_audio,
          },
          onProgress,
          signal
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.pushEvent("error", `Greeting failed: ${msg}`);
        return this.buildListenResult(
          this.inferCurrentStatus(),
          this.now() - waitStarted,
          Boolean(input.include_audio)
        );
      }
    }

    const remainingS = Math.max(0.5, (deadline - this.now()) / 1000);
    return this.listen(
      {
        call_id: this.callId,
        wait_mode: "turn",
        timeout_s: Math.min(45, remainingS),
        silence_ms: 900,
        include_audio: input.include_audio,
      },
      onProgress,
      signal
    );
  }

  async speak(
    input: SpeakToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    if (this.phase === "ended") {
      return this.buildListenResult("ended", 0, Boolean(input.include_audio));
    }
    if (this.phase === "in_handoff" || this.phase === "handoff_ringing") {
      throw new Error(
        `Call ${this.callId} is currently handed off to the user. Call reclaim_call() before speaking.`
      );
    }
    await this.waitForAgentStream(onProgress);
    if (this.getPhase() === "ended") {
      return this.buildListenResult("ended", 0, Boolean(input.include_audio));
    }
    if (this.phase !== "connected" || !this.mediaSocket || !this.streamId) {
      throw new Error(
        `Call ${this.callId} is not ready for speech yet (phase: ${this.phase}). Call listen() to wait for the call to connect.`
      );
    }

    // Consume pending greeting if agent explicitly speaks first
    this.pendingGreeting = undefined;

    const startedMs = this.now();
    const allowBargeIn = input.allow_barge_in !== false;
    const text = input.text.trim();
    const ttsOutcome = await this.playTts(text, {
      voice: input.voice ?? this.voice,
      allowBargeIn,
    });

    this.pushTranscript("agent", text, true);

    if (input.wait_for_reply === false || this.getPhase() === "ended") {
      const status =
        this.getPhase() === "ended" ? "ended" : ttsOutcome.interrupted ? "speech" : "silence";
      const result = this.buildListenResult(status, this.now() - startedMs, Boolean(input.include_audio));
      result.interrupted = ttsOutcome.interrupted;
      result.spoken_ratio = ttsOutcome.spokenRatio;
      return result;
    }

    const result = await this.listen(
      {
        call_id: this.callId,
        wait_mode: "turn",
        timeout_s: input.timeout_s ?? 28,
        silence_ms: input.silence_ms ?? 900,
        include_audio: input.include_audio,
      },
      onProgress,
      signal
    );
    result.interrupted = ttsOutcome.interrupted;
    result.spoken_ratio = ttsOutcome.spokenRatio;
    return result;
  }

  async listen(
    input: ListenToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    const startedMs = this.now();
    const waitMode = input.wait_mode ?? "turn";
    const timeoutMs = Math.min(45_000, Math.max(0, (input.timeout_s ?? 28) * 1000));
    const silenceMs = Math.min(5_000, Math.max(300, input.silence_ms ?? 900));
    const includeAudio = Boolean(input.include_audio);

    if (signal?.aborted) {
      return this.buildReadOnlySnapshot(this.inferCurrentStatus(), 0);
    }

    if (this.phase === "ended") {
      return this.buildListenResult("ended", 0, includeAudio);
    }

    if (this.reclaimedNotice) {
      this.reclaimedNotice = false;
      return this.buildListenResult("reclaimed", 0, includeAudio);
    }

    if (timeoutMs === 0) {
      const immediateStatus = this.inferCurrentStatus();
      return this.buildListenResult(immediateStatus, 0, includeAudio);
    }

    // Supersede any abandoned prior listen() so only the latest waiter consumes cursors.
    const myGen = ++this.listenGeneration;
    this.wakeWaiters();

    // Clear capture buffer only if nothing unread is already waiting
    if (
      !this.hasUnreadLiveSpeech() &&
      !this.hasUnreadUserSpeech() &&
      !this.interimCalleeText &&
      this.analyzer.state !== "speech"
    ) {
      this.captureBuffer.clear();
    }

    const deadline = startedMs + timeoutMs;
    const startingUtteranceSeq = this.utteranceEndedSeq;
    const enteredInHandoff = this.phase === "in_handoff";
    let lastProgress = 0;

    while (this.now() < deadline) {
      // If superseded by a newer listen() or the client disconnected, exit without consuming shared cursors.
      if (this.listenGeneration !== myGen || signal?.aborted) {
        return this.buildReadOnlySnapshot("silence", this.now() - startedMs);
      }

      if (this.getPhase() === "ended") {
        return this.buildListenResult("ended", this.now() - startedMs, includeAudio);
      }

      if (this.reclaimedNotice || (enteredInHandoff && this.getPhase() === "connected")) {
        this.reclaimedNotice = false;
        return this.buildListenResult("reclaimed", this.now() - startedMs, includeAudio);
      }

      const customLongSilence = silenceMs > 900;
      const silenceElapsed =
        this.lastCalleeFinalMs > 0 && this.now() - this.lastCalleeFinalMs >= silenceMs;

      if (waitMode === "hold") {
        if (this.hasUnreadLiveSpeech()) {
          const utteranceClosed =
            (!customLongSilence && this.utteranceEndedSeq > startingUtteranceSeq) ||
            (silenceElapsed && !this.interimCalleeText);
          if (utteranceClosed) {
            return this.buildListenResult("speech", this.now() - startedMs, includeAudio);
          }
        }
      } else {
        if (this.phase === "in_handoff") {
          const hasAnySpeech = this.hasUnreadLiveSpeech() || this.hasUnreadUserSpeech();
          const utteranceClosed =
            hasAnySpeech &&
            ((!customLongSilence && this.utteranceEndedSeq > startingUtteranceSeq) || silenceElapsed);
          if (utteranceClosed) {
            return this.buildListenResult("in_handoff", this.now() - startedMs, includeAudio);
          }
        } else {
          if (this.hasUnreadLiveSpeech()) {
            const utteranceClosed =
              (!customLongSilence && this.utteranceEndedSeq > startingUtteranceSeq) ||
              (silenceElapsed && !this.interimCalleeText);
            if (utteranceClosed) {
              return this.buildListenResult("speech", this.now() - startedMs, includeAudio);
            }
          } else if (
            this.analyzer.state === "hold_music" &&
            !this.interimCalleeText &&
            this.now() - startedMs >= 400
          ) {
            return this.buildListenResult("on_hold", this.now() - startedMs, includeAudio);
          } else if (this.hasUnreadEvent("voicemail_beep")) {
            return this.buildListenResult("speech", this.now() - startedMs, includeAudio);
          }
        }
      }

      const remaining = deadline - this.now();
      if (remaining <= 0) break;

      let stepMs = Math.min(remaining, PROGRESS_INTERVAL_MS);
      if (this.hasUnreadLiveSpeech() && this.lastCalleeFinalMs > 0 && !this.interimCalleeText) {
        const untilSilenceEnd = silenceMs - (this.now() - this.lastCalleeFinalMs);
        stepMs = Math.max(25, Math.min(stepMs, untilSilenceEnd));
      }

      const woken = await this.waitForSignal(stepMs, signal);
      if (this.listenGeneration !== myGen || signal?.aborted) {
        return this.buildReadOnlySnapshot("silence", this.now() - startedMs);
      }
      if (!woken && onProgress && this.now() < deadline) {
        const elapsedS = Math.max(lastProgress + 1, Math.round((this.now() - startedMs) / 1000));
        lastProgress = elapsedS;
        const label =
          this.analyzer.state === "hold_music" || this.analyzer.state === "hold_announcement"
            ? "on_hold"
            : this.phase === "in_handoff"
              ? "monitoring_handoff"
              : "listening";
        await onProgress(elapsedS, Math.round(timeoutMs / 1000), label);
      }
    }

    if (this.listenGeneration !== myGen || signal?.aborted) {
      return this.buildReadOnlySnapshot("silence", this.now() - startedMs);
    }
    if (this.getPhase() === "ended") {
      return this.buildListenResult("ended", this.now() - startedMs, includeAudio);
    }
    if (this.hasUnreadLiveSpeech()) {
      return this.buildListenResult("speech", this.now() - startedMs, includeAudio);
    }
    if (this.phase === "in_handoff") {
      return this.buildListenResult("in_handoff", this.now() - startedMs, includeAudio);
    }
    if (
      waitMode === "hold" ||
      this.analyzer.state === "hold_music" ||
      this.analyzer.state === "hold_announcement"
    ) {
      return this.buildListenResult("on_hold", this.now() - startedMs, includeAudio);
    }
    if (this.phase === "ringing" || this.analyzer.state === "ringing") {
      return this.buildListenResult("ringing", this.now() - startedMs, includeAudio);
    }
    return this.buildListenResult("silence", this.now() - startedMs, includeAudio);
  }

  async pressKeys(
    input: PressKeysToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    if (this.phase === "ended") {
      return this.buildListenResult("ended", 0, Boolean(input.include_audio));
    }
    if (this.phase === "in_handoff" || this.phase === "handoff_ringing") {
      throw new Error(
        `Call ${this.callId} is currently handed off to the user. Call reclaim_call() before pressing DTMF keys.`
      );
    }
    if (!this.carrier.sendDtmfRest) {
      await this.waitForAgentStream(onProgress);
      if (this.getPhase() === "ended") {
        return this.buildListenResult("ended", 0, Boolean(input.include_audio));
      }
    }
    if (this.phase !== "connected") {
      throw new Error(
        `Call ${this.callId} is not connected (phase: ${this.phase}). Call listen() until connected.`
      );
    }

    const digits = validateDtmfDigits(input.digits);
    const startedMs = this.now();

    this.cancelActiveTts();

    let sent = false;
    if (this.carrier.sendDtmfRest && this.calleeProviderCallId) {
      sent = await this.carrier.sendDtmfRest(this.calleeProviderCallId, digits);
    }

    if (!sent) {
      if (!this.mediaSocket || !this.streamId) {
        throw new Error(`No active media stream on call ${this.callId} to send DTMF.`);
      }
      const wsDtmf = this.carrier.formatOutboundDtmf(this.streamId, digits);
      if (wsDtmf) {
        this.mediaSocket.send(wsDtmf);
        await this.sendMarkAndWait("dtmf", Math.max(1500, digits.length * 400));
      } else {
        const dtmfMulaw = generateDtmfMulaw(digits);
        for (let offset = 0; offset < dtmfMulaw.length; offset += FRAME_BYTES) {
          if (this.phase !== "connected" || !this.mediaSocket) break;
          const chunk = dtmfMulaw.subarray(offset, offset + FRAME_BYTES);
          this.mediaSocket.send(this.carrier.formatOutboundAudio(this.streamId, chunk));
        }
        const expectedMs = Math.ceil((dtmfMulaw.length / SAMPLE_RATE) * 1000);
        await this.sendMarkAndWait("dtmf-inband", expectedMs + 1000);
      }
    }

    this.pushEvent("dtmf_sent", digits);

    if (input.wait_for_reply === false) {
      return this.buildListenResult("silence", this.now() - startedMs, Boolean(input.include_audio));
    }

    return this.listen(
      {
        call_id: this.callId,
        wait_mode: "turn",
        timeout_s: input.timeout_s ?? 25,
        silence_ms: 900,
        include_audio: input.include_audio,
      },
      onProgress,
      signal
    );
  }

  async handoffToUser(
    input: HandoffToUserToolInput,
    onProgress?: ProgressCallback
  ): Promise<HandoffResult> {
    if (this.phase === "ended") {
      return {
        call_id: this.callId,
        status: "ended",
        message: "Call has already ended.",
        elapsed_s: 0,
      };
    }
    if (this.phase === "in_handoff") {
      return {
        call_id: this.callId,
        status: "handed_off",
        message: "Call is already handed off to the user.",
        elapsed_s: 0,
      };
    }
    if (this.phase === "handoff_ringing") {
      throw new Error(
        `Call ${this.callId} is already ringing the user for handoff. Wait for it to finish or call reclaim_call().`
      );
    }
    if (this.phase !== "connected") {
      throw new Error(`Cannot hand off call ${this.callId} while in phase "${this.phase}".`);
    }

    const startedMs = this.now();
    const userPhone = input.user_phone
      ? validateDestinationNumber(input.user_phone, this.config)
      : this.config.userPhoneNumber;

    // Claim handoff phase immediately so concurrent calls cannot ring the user twice.
    const gen = ++this.handoffGeneration;
    this.handoffSummary = input.summary.trim();
    this.handoffOutcome = null;
    this.phase = "handoff_ringing";

    // Optional courtesy message to callee while we ring the user
    if (input.hold_message?.trim()) {
      await this.playTts(input.hold_message.trim(), {
        voice: this.voice,
        allowBargeIn: false,
        allowedPhases: ["connected", "handoff_ringing"],
      });
      this.pushTranscript("agent", input.hold_message.trim(), true);
      if (this.getPhase() === "ended") {
        return {
          call_id: this.callId,
          status: "ended",
          message: "Callee hung up before user was dialed.",
          elapsed_s: Math.round((this.now() - startedMs) / 100) / 10,
        };
      }
    }

    this.pushEvent("handoff_started", `Ringing user ${userPhone}`);

    try {
      const dialed = await this.carrier.dialUserForHandoff({
        callId: this.callId,
        calleeProviderCallId: this.calleeProviderCallId,
        userPhone,
        from: this.config.handoffCallerId,
        summary: this.handoffSummary,
        publicBaseUrl: this.config.publicBaseUrl,
        streamToken: "",
        maxDurationS: this.config.maxCallDurationS,
      });
      if (this.getPhase() === "ended" || this.handoffGeneration !== gen) {
        await this.carrier.hangupLeg(dialed.userProviderCallId).catch(() => undefined);
        return {
          call_id: this.callId,
          status: "ended",
          message: "Call ended while dialing user.",
          elapsed_s: Math.round((this.now() - startedMs) / 100) / 10,
        };
      }
      this.userProviderCallId = dialed.userProviderCallId;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      if (this.getPhase() === "handoff_ringing") {
        this.phase = "connected";
      }
      this.pushEvent("handoff_declined", detail);
      return {
        call_id: this.callId,
        status: this.getPhase() === "ended" ? "ended" : "handoff_declined",
        message: `Failed to dial user for handoff: ${detail}. Callee is still connected to you.`,
        elapsed_s: Math.round((this.now() - startedMs) / 100) / 10,
      };
    }

    const timeoutMs = Math.min(45_000, Math.max(10_000, (input.timeout_s ?? 35) * 1000));
    const deadline = startedMs + timeoutMs;

    await this.waitUntil(
      deadline,
      () =>
        this.phase === "ended" ||
        this.phase === "in_handoff" ||
        this.handoffOutcome !== null,
      onProgress,
      "ringing_user"
    );

    // If the user pressed 1 right before the deadline, finish the in-flight bridge cleanly.
    if (this.handoffBridgePromise) {
      await this.handoffBridgePromise;
    }

    const elapsedS = Math.round((this.now() - startedMs) / 100) / 10;

    if (this.getPhase() === "ended") {
      return {
        call_id: this.callId,
        status: "ended",
        message: "Callee hung up before handoff completed.",
        elapsed_s: elapsedS,
      };
    }

    if (this.getPhase() === "in_handoff") {
      return {
        call_id: this.callId,
        status: "handed_off",
        message:
          "User joined the conference room. You are quietly monitoring both speakers. Call listen() to follow the conversation; control returns to you automatically when the user hangs up or presses *, or call reclaim_call().",
        elapsed_s: elapsedS,
      };
    }

    // Invalidate this generation so any late acceptance cannot bridge after we cancel.
    this.handoffGeneration++;
    const outcome = this.getHandoffOutcome();
    const reason = outcome?.reason ?? "timeout";
    const userLeg = this.userProviderCallId;
    this.userProviderCallId = undefined;
    if (this.getPhase() === "handoff_ringing") {
      this.phase = "connected";
    }
    if (userLeg) {
      await this.carrier.hangupLeg(userLeg).catch(() => undefined);
    }
    this.pushEvent("handoff_declined", reason);

    return {
      call_id: this.callId,
      status: "handoff_declined",
      message: `User did not take the handoff (${reason}). The callee is still connected directly to you.`,
      elapsed_s: elapsedS,
    };
  }

  async reclaimCall(
    input: ReclaimCallToolInput,
    onProgress?: ProgressCallback,
    signal?: AbortSignal
  ): Promise<ListenResult> {
    if (this.phase === "ended") {
      return this.buildListenResult("ended", 0, Boolean(input.include_audio));
    }

    const startedMs = this.now();

    if (
      this.phase === "in_handoff" ||
      this.phase === "handoff_ringing" ||
      this.phase === "reclaiming"
    ) {
      await this.performReclaim("manual");
    }

    await this.waitForAgentStream(onProgress);
    if (this.mediaRole !== "agent" || !this.streamId) {
      await this.waitUntil(
        this.now() + 8_000,
        () =>
          this.phase === "ended" ||
          (this.phase === "connected" && this.mediaRole === "agent" && this.streamId !== ""),
        onProgress,
        "reclaiming"
      );
    }

    this.reclaimedNotice = false;

    if (this.getPhase() === "ended") {
      return this.buildListenResult("ended", this.now() - startedMs, Boolean(input.include_audio));
    }

    if (input.announcement?.trim() && this.mediaSocket && this.streamId) {
      return this.speak(
        {
          call_id: this.callId,
          text: input.announcement.trim(),
          wait_for_reply: input.wait_for_reply !== false,
          timeout_s: input.timeout_s ?? 25,
          allow_barge_in: true,
          include_audio: input.include_audio,
        },
        onProgress,
        signal
      );
    }

    if (input.wait_for_reply === false) {
      return this.buildListenResult("reclaimed", this.now() - startedMs, Boolean(input.include_audio));
    }

    return this.listen(
      {
        call_id: this.callId,
        wait_mode: "turn",
        timeout_s: input.timeout_s ?? 25,
        silence_ms: 900,
        include_audio: input.include_audio,
      },
      onProgress,
      signal
    );
  }

  async hangup(input: HangupToolInput): Promise<CallSummary> {
    this.hangupRequested = true;
    if (this.phase !== "ended") {
      if (input.farewell?.trim() && this.phase === "connected" && this.mediaSocket && this.streamId) {
        try {
          await Promise.race([
            this.playTts(input.farewell.trim(), {
              voice: this.voice,
              allowBargeIn: false,
            }),
            new Promise<void>((resolve) => setTimeout(resolve, 15_000)),
          ]);
          this.pushTranscript("agent", input.farewell.trim(), true);
        } catch {
          // Proceed with hangup even if farewell TTS fails
        }
      }

      const legs = [this.calleeProviderCallId, this.userProviderCallId].filter(
        (id): id is string => Boolean(id)
      );

      const failures: string[] = [];
      await Promise.all(
        legs.map(async (id) => {
          try {
            await this.carrier.hangupLeg(id);
          } catch (err) {
            failures.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        })
      );

      if (failures.length > 0) {
        const msg = `Carrier hangup failed (${failures.join("; ")}). Retry hangup().`;
        this.pushEvent("error", msg);
        throw new Error(msg);
      }

      this.userProviderCallId = undefined;
      this.markEnded("agent_hangup");
    }
    return this.getSummary();
  }

  attachMediaSocket(socket: MediaSocketLike, role: "agent" | "monitor"): void {
    if (this.phase === "ended") {
      try {
        socket.close(1000, "call_ended");
      } catch {
        // Ignore
      }
      return;
    }

    if (this.mediaSocket && this.mediaSocket !== socket) {
      try {
        this.mediaSocket.close(1000, "replaced");
      } catch {
        // Already closed
      }
    }
    this.mediaSocket = socket;
    this.mediaRole = role;
    this.streamId = "";

    for (const resolve of this.pendingMarks.values()) resolve();
    this.pendingMarks.clear();
  }

  handleMediaMessage(raw: string): void {
    if (this.phase === "ended") return;
    const msg = this.carrier.parseMediaMessage(raw);
    if (!msg) return;

    switch (msg.kind) {
      case "connected":
        return;

      case "start": {
        this.streamId = msg.streamId;
        if (this.mediaRole === "agent") this.awaitingAgentStream = false;
        if (msg.providerCallId && !this.calleeProviderCallId) {
          this.calleeProviderCallId = msg.providerCallId;
        }
        if (this.phase === "dialing" || this.phase === "ringing") {
          this.phase = "connected";
          this.answeredAtMs = this.answeredAtMs ?? this.now();
          this.pushEvent("answered", "Media stream connected");
          // If dial() returned early (wait_for_answer=false or timeout) with a greeting, speak it now.
          if (this.pendingGreeting && !this.dialWaitingForAnswer) {
            const greeting = this.pendingGreeting;
            this.pendingGreeting = undefined;
            void this.playTts(greeting, { voice: this.voice, allowBargeIn: true })
              .then(() => this.pushTranscript("agent", greeting, true))
              .catch((err) => {
                const detail = err instanceof Error ? err.message : String(err);
                this.pushEvent("error", `Deferred greeting failed: ${detail}`);
              });
          }
        } else if (this.phase === "reclaiming" && this.mediaRole === "agent") {
          this.phase = "connected";
        }
        void this.ensureCalleeStt();
        this.wakeWaiters();
        return;
      }

      case "audio":
        this.handleInboundAudio(msg.track, msg.payloadMulaw);
        return;

      case "mark": {
        const resolver = this.pendingMarks.get(msg.name);
        if (resolver) {
          this.pendingMarks.delete(msg.name);
          resolver();
        }
        return;
      }

      case "dtmf": {
        if (msg.digit) {
          this.pushEvent("dtmf_received", msg.digit);
          this.wakeWaiters();
        }
        return;
      }

      case "stop": {
        if (!msg.streamId || msg.streamId === this.streamId) {
          this.streamId = "";
        }
        for (const resolve of this.pendingMarks.values()) resolve();
        this.pendingMarks.clear();
        this.wakeWaiters();
        return;
      }
    }
  }

  detachMediaSocket(socket: MediaSocketLike): void {
    if (this.mediaSocket !== socket) return;
    this.mediaSocket = null;
    this.streamId = "";
    for (const resolve of this.pendingMarks.values()) resolve();
    this.pendingMarks.clear();
    this.wakeWaiters();
  }

  async handleCarrierEvent(event: NormalizedCarrierEvent): Promise<void> {
    if (this.phase === "ended") return;

    switch (event.kind) {
      case "call_status": {
        if (event.leg === "callee") {
          if (event.providerCallId && !this.calleeProviderCallId) {
            this.calleeProviderCallId = event.providerCallId;
          }
          if (event.status === "ringing" && this.phase === "dialing") {
            this.phase = "ringing";
            this.pushEvent("ringing");
            this.wakeWaiters();
          } else if (
            event.status === "answered" &&
            (this.phase === "dialing" || this.phase === "ringing")
          ) {
            this.phase = "connected";
            this.answeredAtMs = this.answeredAtMs ?? this.now();
            this.pushEvent("answered");
            this.wakeWaiters();
          } else if (
            event.status === "completed" ||
            event.status === "busy" ||
            event.status === "no_answer" ||
            event.status === "failed" ||
            event.status === "canceled"
          ) {
            const reason = event.reason ? `${event.status} (${event.reason})` : event.status;
            this.markEnded(reason);
          }
        } else if (event.leg === "user") {
          // Ignore stale events from an earlier superseded handoff leg.
          if (
            event.providerCallId &&
            this.userProviderCallId &&
            event.providerCallId !== this.userProviderCallId
          ) {
            return;
          }
          if (
            this.phase === "handoff_ringing" &&
            (event.status === "busy" ||
              event.status === "no_answer" ||
              event.status === "failed" ||
              event.status === "canceled" ||
              event.status === "completed")
          ) {
            this.handoffOutcome = { status: "declined", reason: event.status };
            this.wakeWaiters();
          } else if (this.phase === "in_handoff" && event.status === "completed") {
            await this.performReclaim("user_hangup");
          }
        }
        return;
      }

      case "handoff_accepted": {
        // Idempotent handling for carrier webhook retries of the same active user leg.
        if (
          event.userProviderCallId &&
          event.userProviderCallId === this.userProviderCallId &&
          (this.phase === "in_handoff" || this.handoffBridgePromise !== null)
        ) {
          return;
        }
        if (this.phase !== "handoff_ringing") {
          if (event.userProviderCallId) {
            await this.carrier.hangupLeg(event.userProviderCallId).catch(() => undefined);
          }
          return;
        }
        if (
          event.userProviderCallId &&
          this.userProviderCallId &&
          event.userProviderCallId !== this.userProviderCallId
        ) {
          return;
        }
        if (event.userProviderCallId) {
          this.userProviderCallId = event.userProviderCallId;
        }

        const gen = this.handoffGeneration;
        const userLeg = this.userProviderCallId ?? event.userProviderCallId;
        this.handoffBridgePromise = (async () => {
          try {
            const monitorToken = await signStreamToken(
              this.callId,
              this.config.mcpAuthToken,
              "monitor"
            );
            const conf = await this.carrier.bridgeCalleeToConference({
              callId: this.callId,
              calleeProviderCallId: this.calleeProviderCallId,
              userProviderCallId: userLeg,
              publicBaseUrl: this.config.publicBaseUrl,
              streamToken: monitorToken,
            });
            // Re-check phase & generation after async bridge call!
            if (this.getPhase() === "ended" || this.handoffGeneration !== gen) {
              if (userLeg) {
                await this.carrier.hangupLeg(userLeg).catch(() => undefined);
              }
              return;
            }
            this.conferenceId = conf.conferenceId;
            this.phase = "in_handoff";
            this.handoffOutcome = { status: "accepted" };
            this.pushEvent("handoff_joined", conf.conferenceId);
            this.wakeWaiters();
          } catch (err) {
            if (this.getPhase() === "ended" || this.handoffGeneration !== gen) return;
            const msg = err instanceof Error ? err.message : String(err);
            this.handoffOutcome = { status: "declined", reason: `bridge_failed: ${msg}` };
            this.wakeWaiters();
          }
        })();

        try {
          await this.handoffBridgePromise;
        } finally {
          this.handoffBridgePromise = null;
        }
        return;
      }

      case "handoff_declined": {
        if (
          event.userProviderCallId &&
          this.userProviderCallId &&
          event.userProviderCallId !== this.userProviderCallId
        ) {
          return;
        }
        if (this.phase === "handoff_ringing") {
          this.handoffOutcome = { status: "declined", reason: event.reason };
          this.wakeWaiters();
        }
        return;
      }

      case "user_left_conference": {
        if (this.phase === "in_handoff") {
          await this.performReclaim(event.reason);
        }
        return;
      }

      case "callee_left_conference": {
        if (this.phase === "in_handoff") {
          this.markEnded(`callee_left (${event.reason})`);
        }
        return;
      }

      case "streaming_stopped": {
        if (this.phase === "connected" && event.providerCallId === this.calleeProviderCallId) {
          this.streamId = "";
        }
        return;
      }
    }
  }

  private async performReclaim(trigger: string): Promise<void> {
    if (this.reclaimPromise) return this.reclaimPromise;
    this.reclaimPromise = (async () => {
      if (this.phase === "ended") return;
      const previousPhase = this.phase;
      const previousStreamId = this.streamId;
      this.phase = "reclaiming";
      this.streamId = "";
      this.awaitingAgentStream = true;
      const userLeg = this.userProviderCallId;
      const confId = this.conferenceId;

      const agentToken = await signStreamToken(this.callId, this.config.mcpAuthToken, "agent");
      try {
        await this.carrier.reclaimCalleeFromConference({
          callId: this.callId,
          calleeProviderCallId: this.calleeProviderCallId,
          userProviderCallId: trigger === "manual" ? userLeg : undefined,
          conferenceId: confId,
          publicBaseUrl: this.config.publicBaseUrl,
          streamToken: agentToken,
        });
      } catch (err) {
        if (this.getPhase() !== "ended") {
          this.phase = previousPhase;
          this.streamId = previousStreamId;
          this.awaitingAgentStream = false;
        }
        throw err;
      }

      this.userProviderCallId = undefined;
      this.conferenceId = undefined;
      this.unheardUserAudio.clear();
      this.userSttFailures = 0;
      this.userSttNextRetryMs = 0;

      if (this.userStt) {
        this.userStt.close();
        this.userStt = null;
      }

      if (this.getPhase() !== "ended") {
        this.phase = "connected";
        this.reclaimedNotice = true;
        this.pushEvent("reclaimed", trigger);
        this.wakeWaiters();
      }
    })();

    try {
      await this.reclaimPromise;
    } finally {
      this.reclaimPromise = null;
    }
  }

  private async waitForAgentStream(onProgress?: ProgressCallback): Promise<void> {
    if (!this.awaitingAgentStream) return;
    await this.waitUntil(
      this.now() + 8_000,
      () => this.phase === "ended" || !this.awaitingAgentStream,
      onProgress,
      "reclaiming"
    );
  }

  private handleInboundAudio(track: MediaTrack, mulawBytes: Uint8Array): void {
    if (this.phase === "ended" || mulawBytes.length === 0) return;

    if (track === "outbound" && this.phase === "in_handoff") {
      if (this.userStt) {
        this.userStt.sendAudio(mulawBytes);
      } else {
        this.unheardUserAudio.push(mulawBytes);
        if (!this.userSttOpening && this.now() >= this.userSttNextRetryMs) {
          void this.ensureUserStt();
        }
      }
      return;
    }

    if (track !== "inbound") return;

    this.preRoll.push(mulawBytes);
    this.captureBuffer.push(mulawBytes);

    const analysis = this.analyzer.processMulawFrame(mulawBytes);

    if (analysis.stateChanged) {
      if (analysis.state === "hold_music") {
        this.pushEvent("hold_music_started");
        this.sttGatedForHold = true;
      } else if (analysis.previousState === "hold_music" && analysis.state !== "hold_announcement") {
        this.pushEvent("hold_music_ended");
        this.ungateSttWithPreRoll();
      } else if (analysis.state === "speech") {
        this.pushEvent("speech_started");
        if (this.sttGatedForHold) this.ungateSttWithPreRoll();
      } else if (analysis.previousState === "speech" && analysis.state === "silence") {
        this.pushEvent("speech_ended");
      } else if (analysis.state === "voicemail_beep") {
        this.pushEvent("voicemail_beep");
      }
      this.wakeWaiters();
    }

    if (
      this.activeTts &&
      this.activeTts.allowBargeIn &&
      !this.activeTts.interrupted &&
      analysis.isVoiceActive &&
      analysis.speechStreakMs >= BARGE_IN_MIN_SPEECH_MS
    ) {
      this.triggerBargeIn("voice_activity");
    }

    if (this.sttGatedForHold) {
      if (analysis.isVoiceActive) {
        this.ungateSttWithPreRoll();
      } else {
        this.calleeStt?.keepAlive();
      }
    } else if (this.calleeStt) {
      this.calleeStt.sendAudio(mulawBytes);
    } else {
      this.unheardAudio.push(mulawBytes);
      if (!this.calleeSttOpening && this.now() >= this.calleeSttNextRetryMs) {
        void this.ensureCalleeStt();
      }
    }
  }

  private ungateSttWithPreRoll(): void {
    if (!this.sttGatedForHold) return;
    this.sttGatedForHold = false;
    const preRollAudio = this.preRoll.snapshot();
    if (preRollAudio.length > 0 && this.calleeStt) {
      this.calleeStt.sendAudio(preRollAudio);
    }
  }

  private async ensureCalleeStt(): Promise<void> {
    if (this.calleeStt || this.calleeSttOpening || this.phase === "ended") return;
    if (this.calleeSttFailures >= STT_RETRY_BACKOFF_MS.length) return;

    this.calleeSttOpening = (async () => {
      try {
        const session = await this.sttProvider.openStream({
          onTranscript: (ev) => {
            const text = ev.text.trim();
            if (!text) return;

            this.analyzer.notifyTranscript(text, ev.isFinal);
            const isHoldLine = isHoldAnnouncementText(text);

            if (
              this.activeTts &&
              this.activeTts.allowBargeIn &&
              !this.activeTts.interrupted &&
              !isHoldLine
            ) {
              this.triggerBargeIn("transcript");
            }

            if (ev.isFinal) {
              this.interimCalleeText = "";
              if (isHoldLine) {
                this.pushEvent("hold_announcement", text);
              } else {
                this.lastCalleeFinalMs = this.now();
                this.pushTranscript("callee", text, true, ev.confidence);
                if (ev.speechFinal) {
                  this.utteranceEndedSeq++;
                }
              }
            } else {
              this.interimCalleeText = text;
            }
            this.wakeWaiters();
          },
          onUtteranceEnd: () => {
            this.interimCalleeText = "";
            this.utteranceEndedSeq++;
            this.wakeWaiters();
          },
          onError: (err) => {
            this.pushEvent("error", `STT error: ${err.message}`);
            this.wakeWaiters();
          },
          onClose: () => {
            if (this.calleeStt === session) {
              this.calleeStt = null;
              if (this.phase !== "ended") {
                const backoff =
                  STT_RETRY_BACKOFF_MS[
                    Math.min(this.calleeSttFailures, STT_RETRY_BACKOFF_MS.length - 1)
                  ]!;
                this.calleeSttFailures++;
                this.calleeSttNextRetryMs = this.now() + backoff;
              }
            }
          },
        });
        if (this.getPhase() === "ended") {
          session.close();
          return;
        }
        this.calleeStt = session;
        this.calleeSttFailures = 0;
        this.calleeSttNextRetryMs = 0;
        if (this.unheardAudio.length > 0) {
          session.sendAudio(this.unheardAudio.snapshot());
          this.unheardAudio.clear();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const backoff =
          STT_RETRY_BACKOFF_MS[Math.min(this.calleeSttFailures, STT_RETRY_BACKOFF_MS.length - 1)]!;
        this.calleeSttFailures++;
        this.calleeSttNextRetryMs = this.now() + backoff;
        this.pushEvent("error", `Failed to open STT: ${msg}`);
      } finally {
        this.calleeSttOpening = null;
      }
    })();
    return this.calleeSttOpening;
  }

  private async ensureUserStt(): Promise<void> {
    if (this.userStt || this.userSttOpening || this.phase !== "in_handoff") return;
    if (this.userSttFailures >= STT_RETRY_BACKOFF_MS.length) return;

    this.userSttOpening = (async () => {
      try {
        const session = await this.sttProvider.openStream({
          onTranscript: (ev) => {
            const text = ev.text.trim();
            if (!text) return;
            if (ev.isFinal) {
              this.interimUserText = "";
              this.pushTranscript("user", text, true, ev.confidence);
              if (ev.speechFinal) this.utteranceEndedSeq++;
            } else {
              this.interimUserText = text;
            }
            this.wakeWaiters();
          },
          onUtteranceEnd: () => {
            this.interimUserText = "";
            this.utteranceEndedSeq++;
            this.wakeWaiters();
          },
          onError: (err) => {
            this.pushEvent("error", `User monitor STT error: ${err.message}`);
          },
          onClose: () => {
            if (this.userStt === session) {
              this.userStt = null;
              if (this.phase === "in_handoff") {
                const backoff =
                  STT_RETRY_BACKOFF_MS[
                    Math.min(this.userSttFailures, STT_RETRY_BACKOFF_MS.length - 1)
                  ]!;
                this.userSttFailures++;
                this.userSttNextRetryMs = this.now() + backoff;
              }
            }
          },
        });
        if (this.getPhase() !== "in_handoff") {
          session.close();
          return;
        }
        this.userStt = session;
        this.userSttFailures = 0;
        this.userSttNextRetryMs = 0;
        if (this.unheardUserAudio.length > 0) {
          session.sendAudio(this.unheardUserAudio.snapshot());
          this.unheardUserAudio.clear();
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const backoff =
          STT_RETRY_BACKOFF_MS[Math.min(this.userSttFailures, STT_RETRY_BACKOFF_MS.length - 1)]!;
        this.userSttFailures++;
        this.userSttNextRetryMs = this.now() + backoff;
        this.pushEvent("error", `Failed to open user monitor STT: ${msg}`);
      } finally {
        this.userSttOpening = null;
      }
    })();
    return this.userSttOpening;
  }

  private async playTts(
    text: string,
    opts: { voice: string; allowBargeIn: boolean; allowedPhases?: CallPhase[] }
  ): Promise<{ interrupted: boolean; spokenRatio: number }> {
    this.cancelActiveTts();

    const allowedPhases = opts.allowedPhases ?? ["connected"];
    const abort = new AbortController();
    const state: ActiveTtsState = {
      abort,
      totalBytes: 0,
      sentBytes: 0,
      startedAtMs: this.now(),
      allowBargeIn: opts.allowBargeIn,
      interrupted: false,
    };
    this.activeTts = state;

    try {
      for await (const chunk of this.ttsProvider.synthesizeMulaw(text, {
        voice: opts.voice,
        signal: abort.signal,
      })) {
        if (
          abort.signal.aborted ||
          !allowedPhases.includes(this.phase) ||
          !this.mediaSocket ||
          !this.streamId
        ) {
          break;
        }
        state.totalBytes += chunk.length;
        for (let offset = 0; offset < chunk.length; offset += FRAME_BYTES) {
          if (
            abort.signal.aborted ||
            !allowedPhases.includes(this.phase) ||
            !this.mediaSocket ||
            !this.streamId
          ) {
            break;
          }
          const slice = chunk.subarray(offset, offset + FRAME_BYTES);
          this.mediaSocket.send(this.carrier.formatOutboundAudio(this.streamId, slice));
          state.sentBytes += slice.length;
        }
      }

      if (
        !abort.signal.aborted &&
        allowedPhases.includes(this.phase) &&
        this.mediaSocket &&
        this.streamId
      ) {
        const expectedPlayMs = Math.ceil((state.sentBytes / SAMPLE_RATE) * 1000);
        await this.sendMarkAndWait(
          "tts",
          Math.min(180_000, expectedPlayMs + 2_500),
          abort.signal,
          () => {
            if (this.activeTts === state) {
              this.activeTts = null;
            }
          }
        );
      }
    } finally {
      if (this.activeTts === state) {
        this.activeTts = null;
      }
    }

    const expectedMs = Math.max(200, (state.sentBytes / SAMPLE_RATE) * 1000);
    const elapsedMs = Math.max(0, this.now() - state.startedAtMs);
    const spokenRatio = state.interrupted
      ? Math.round(Math.min(0.95, elapsedMs / expectedMs) * 100) / 100
      : 1;

    return {
      interrupted: state.interrupted,
      spokenRatio,
    };
  }

  private triggerBargeIn(source: string): void {
    if (!this.activeTts || this.activeTts.interrupted) return;
    this.activeTts.interrupted = true;
    this.activeTts.abort.abort();
    if (this.mediaSocket && this.streamId) {
      this.mediaSocket.send(this.carrier.formatClearAudio(this.streamId));
    }
    for (const resolve of this.pendingMarks.values()) resolve();
    this.pendingMarks.clear();
    this.pushEvent("barge_in", source);
    this.wakeWaiters();
  }

  private cancelActiveTts(): void {
    if (!this.activeTts) return;
    this.activeTts.interrupted = true;
    this.activeTts.abort.abort();
    this.activeTts = null;
    if (this.mediaSocket && this.streamId) {
      this.mediaSocket.send(this.carrier.formatClearAudio(this.streamId));
    }
    for (const resolve of this.pendingMarks.values()) resolve();
    this.pendingMarks.clear();
  }

  private sendMarkAndWait(
    prefix: string,
    timeoutMs: number,
    signal?: AbortSignal,
    onSettled?: () => void
  ): Promise<void> {
    if (!this.mediaSocket || !this.streamId || signal?.aborted) {
      onSettled?.();
      return Promise.resolve();
    }
    const name = `${prefix}-${++this.markCounter}`;
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        this.pendingMarks.delete(name);
        onSettled?.();
        resolve();
      };
      const timer = setTimeout(done, Math.max(50, timeoutMs));
      signal?.addEventListener("abort", done, { once: true });
      this.pendingMarks.set(name, done);
      try {
        this.mediaSocket!.send(this.carrier.formatMark(this.streamId, name));
      } catch {
        done();
      }
    });
  }

  private markEnded(reason: string): void {
    if (this.phase === "ended") return;
    this.phase = "ended";
    this.endedAtMs = this.now();
    this.endReason = reason;
    this.handoffGeneration++;
    clearTimeout(this.maxDurationTimer);
    this.cancelActiveTts();

    // Never leave the user's leg orphaned in a silent conference or ringing.
    const orphanUserLeg = this.userProviderCallId;
    this.userProviderCallId = undefined;
    if (orphanUserLeg) {
      void this.carrier.hangupLeg(orphanUserLeg).catch(() => undefined);
    }

    this.calleeStt?.close();
    this.calleeStt = null;
    this.userStt?.close();
    this.userStt = null;
    if (this.mediaSocket) {
      try {
        this.mediaSocket.close(1000, "call_ended");
      } catch {
        // Ignore
      }
      this.mediaSocket = null;
    }
    this.pushEvent("ended", reason);
    this.wakeWaiters();
  }

  private armMaxDurationTimer(): void {
    clearTimeout(this.maxDurationTimer);
    this.maxDurationTimer = setTimeout(() => {
      if (this.phase !== "ended") {
        void this.hangup({ call_id: this.callId }).catch(() => undefined);
      }
    }, this.config.maxCallDurationS * 1000);
    if (typeof this.maxDurationTimer === "object" && "unref" in this.maxDurationTimer) {
      this.maxDurationTimer.unref();
    }
  }

  private pushTranscript(
    speaker: SpeakerRole,
    text: string,
    isFinal: boolean,
    confidence?: number
  ): void {
    this.transcript.push({
      id: this.nextTranscriptId++,
      speaker,
      text,
      timestampMs: this.now(),
      isFinal,
      ...(confidence !== undefined ? { confidence } : {}),
    });
  }

  private pushEvent(type: CallEvent["type"], detail?: string): void {
    this.events.push({
      type,
      timestampMs: this.now(),
      ...(detail !== undefined ? { detail } : {}),
    });
  }

  private hasUnreadLiveSpeech(): boolean {
    for (let i = this.readTranscriptCursor; i < this.transcript.length; i++) {
      const entry = this.transcript[i];
      if (entry && entry.isFinal && entry.speaker === "callee") {
        return true;
      }
    }
    return false;
  }

  private hasUnreadUserSpeech(): boolean {
    for (let i = this.readTranscriptCursor; i < this.transcript.length; i++) {
      const entry = this.transcript[i];
      if (entry && entry.isFinal && entry.speaker === "user") {
        return true;
      }
    }
    return false;
  }

  private hasUnreadEvent(type: CallEvent["type"]): boolean {
    for (let i = this.readEventCursor; i < this.events.length; i++) {
      if (this.events[i]?.type === type) return true;
    }
    return false;
  }

  private inferCurrentStatus(): ListenResult["status"] {
    if (this.phase === "ended") return "ended";
    if (this.phase === "in_handoff") return "in_handoff";
    if (this.hasUnreadLiveSpeech()) return "speech";
    if (this.analyzer.state === "hold_music" || this.analyzer.state === "hold_announcement") {
      return "on_hold";
    }
    if (this.phase === "ringing" || this.phase === "dialing" || this.analyzer.state === "ringing") {
      return "ringing";
    }
    return "silence";
  }

  private buildReadOnlySnapshot(status: ListenResult["status"], elapsedMs: number): ListenResult {
    return {
      call_id: this.callId,
      phase: this.phase,
      status,
      audio_state: this.analyzer.state,
      transcript: "",
      entries: [],
      events: [],
      elapsed_s: Math.round(elapsedMs / 100) / 10,
    };
  }

  private buildListenResult(
    status: ListenResult["status"],
    elapsedMs: number,
    includeAudio: boolean
  ): ListenResult {
    const newEntries = this.transcript
      .slice(this.readTranscriptCursor)
      .filter((e) => e.isFinal && (e.speaker === "callee" || e.speaker === "user"));
    this.readTranscriptCursor = this.transcript.length;

    const newEvents = this.events.slice(this.readEventCursor);
    this.readEventCursor = this.events.length;

    const transcriptText =
      this.phase === "in_handoff" || newEntries.some((e) => e.speaker === "user")
        ? newEntries.map((e) => `[${e.speaker}]: ${e.text}`).join("\n")
        : newEntries.map((e) => e.text).join(" ");

    const holdMs = this.analyzer.holdDurationMs;

    let audioClip: AudioClip | undefined;
    if (includeAudio && this.captureBuffer.length > 0) {
      const rawMulaw = this.captureBuffer.snapshot();
      audioClip = {
        mimeType: "audio/wav",
        base64: mulawToWavBase64(rawMulaw, SAMPLE_RATE),
        durationMs: Math.round((rawMulaw.length / SAMPLE_RATE) * 1000),
        sampleRate: SAMPLE_RATE,
      };
    }

    return {
      call_id: this.callId,
      phase: this.phase,
      status,
      audio_state: this.analyzer.state,
      transcript: transcriptText,
      entries: newEntries.map((e) => ({
        speaker: e.speaker,
        text: e.text,
        timestamp_ms: e.timestampMs,
      })),
      events: newEvents.map((e) => ({
        type: e.type,
        ...(e.detail !== undefined ? { detail: e.detail } : {}),
        timestamp_ms: e.timestampMs,
      })),
      elapsed_s: Math.round(elapsedMs / 100) / 10,
      ...(holdMs > 0 ? { hold_duration_s: Math.round(holdMs / 100) / 10 } : {}),
      ...(this.endReason ? { end_reason: this.endReason } : {}),
      ...(audioClip ? { audio_clip: audioClip } : {}),
    };
  }

  private wakeWaiters(): void {
    const copy = Array.from(this.waiters);
    this.waiters.clear();
    for (const wake of copy) wake();
  }

  private waitForSignal(timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        this.waiters.delete(onWake);
        signal?.removeEventListener("abort", onWake);
      };
      const onWake = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(true);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(false);
      }, Math.max(10, timeoutMs));
      this.waiters.add(onWake);
      signal?.addEventListener("abort", onWake, { once: true });
    });
  }

  private async waitUntil(
    deadlineMs: number,
    predicate: () => boolean,
    onProgress: ProgressCallback | undefined,
    label: string
  ): Promise<void> {
    const startedMs = this.now();
    const totalS = Math.max(1, Math.round((deadlineMs - startedMs) / 1000));
    let lastProgress = 0;
    while (!predicate() && this.now() < deadlineMs) {
      const remaining = deadlineMs - this.now();
      if (remaining <= 0) break;
      const woken = await this.waitForSignal(Math.min(remaining, PROGRESS_INTERVAL_MS));
      if (!woken && onProgress && !predicate() && this.now() < deadlineMs) {
        const nextProgress = Math.max(lastProgress + 1, Math.round((this.now() - startedMs) / 1000));
        lastProgress = nextProgress;
        await onProgress(nextProgress, totalS, label);
      }
    }
  }
}
