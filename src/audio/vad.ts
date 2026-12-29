import type { AudioState } from "../types.js";
import { MULAW_TO_PCM16 } from "./mulaw.js";

const SAMPLE_RATE = 8000;
const FRAME_SAMPLES = 160;
const FRAME_MS = 20;
const WINDOW_FRAMES = 160;
const FRAME_RATE = 1000 / FRAME_MS;

const MIN_VOICE_RMS = 0.006;
const MAX_VOICE_THRESHOLD = 0.03;
const INITIAL_NOISE_FLOOR = 0.0015;

const RINGBACK_BLOCK_SAMPLES = 800;
const BEEP_MIN_FRAMES = 11;
const BEEP_MAX_FRAMES = 150;
const SILENCE_GAP_FRAMES = 12;

const MUSIC_MIN_FRAMES = 160;
const MUSIC_ENTER_SCORE = 0.6;
/** Rhythmic music scores lower, so it needs longer evidence with no transcript and no speech-like pauses. */
const UNTRANSCRIBED_MUSIC_FRAMES = 250;
const SPEECH_LOW_ENERGY_RATIO = 0.18;
const UNTRANSCRIBED_MUSIC_SCORE = 0.45;

const LIVE_TEXT_GUARD_FRAMES = 200;
const ANNOUNCEMENT_MIN_FRAMES = 100;
const ANNOUNCEMENT_ACTIVE_FRAMES = 300;
const TRANSCRIPT_SPEECH_HOLD_FRAMES = 30;
const HOLD_EPISODE_GRACE_FRAMES = 500;
const NEVER = Number.NEGATIVE_INFINITY;

/** Silence required before each state decays to `silence`. Ringing spans the 4 s ring cadence gap. */
const SILENCE_TIMEOUT_FRAMES: Readonly<Record<AudioState, number>> = {
  silence: 0,
  speech: 30,
  ringing: 225,
  voicemail_beep: 30,
  dtmf: 10,
  hold_music: 75,
  hold_announcement: 125,
};

function goertzelCoefficient(frequency: number, sampleRate: number): number {
  return 2 * Math.cos((2 * Math.PI * frequency) / sampleRate);
}

function frequencyRange(start: number, end: number, step: number): number[] {
  const out: number[] = [];
  for (let f = start; f <= end; f += step) out.push(f);
  return out;
}

function coefficients(frequencies: number[], sampleRate = SAMPLE_RATE): Float64Array {
  return Float64Array.from(frequencies, (f) => goertzelCoefficient(f, sampleRate));
}

const LOW_BAND = coefficients(frequencyRange(350, 750, 100));
const MID_BAND = coefficients(frequencyRange(850, 1750, 100));
const HIGH_BAND = coefficients(frequencyRange(1850, 3350, 100));
const BEEP_BAND = coefficients(frequencyRange(800, 1050, 50));
const MODULATION_BAND = coefficients(frequencyRange(3.125, 5.9375, 0.3125), FRAME_RATE);

/** Resonator order: UK low, EU single, US low, UK high, US high. */
const RINGBACK_BAND = coefficients([400, 425, 440, 450, 480]);

const HANN = Float64Array.from(
  { length: FRAME_SAMPLES },
  (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / FRAME_SAMPLES)
);

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/** Linear map that is 1 at or below `low` and 0 at or above `high`. */
function fallingScore(value: number, low: number, high: number): number {
  return 1 - clamp01((value - low) / (high - low));
}

/** Total Goertzel power of `samples` across a set of precomputed coefficients. */
function bandPower(samples: Float64Array, coefs: Float64Array): number {
  let total = 0;
  for (let k = 0; k < coefs.length; k++) {
    const c = coefs[k]!;
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < samples.length; i++) {
      const s0 = samples[i]! + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    total += s1 * s1 + s2 * s2 - c * s1 * s2;
  }
  return total;
}

const STAFF =
  "(?:representatives?|agents?|operators?|associates?|specialists?|advis[oe]rs?|attendants?|team members?|" +
  "customer service|customer care|staff|lines|counsell?ors?|technicians?|receptionists?|experts?)";

/** Questions and offers that only make sense from someone who expects an answer. */
const LIVE_QUESTION_PATTERNS: readonly RegExp[] = [
  /\bhow (?:can|may|could|might) (?:i|we) (?:help|assist|direct|be of)\b/,
  /\bwhat can (?:i|we) (?:do|help|get)\b/,
  /\bwho (?:am i|do i have|is this|is calling)\b/,
  /\bwho's (?:this|calling)\b/,
  /\b(?:can|may|could) i (?:please |just )?(?:get|have|take|ask|put|place|help|see|verify|confirm|start)\b/,
  /\b(?:can|could|would) you (?:please |just )?(?:tell|give|verify|confirm|spell|repeat|hear|provide|say)\b/,
  /\bwhat(?:'s| is) your\b/,
  /\bare you (?:still )?(?:there|calling|on the line)\b/,
  /\bis (?:this|that) (?:correct|right|regarding|about)\b/,
];

/** Self-introductions and first-person phrasing, which recorded queue messages avoid. */
const LIVE_PERSON_PATTERNS: readonly RegExp[] = [
  /\bmy name\b/,
  /\b(?:you're|you are) speaking (?:with|to)\b/,
  /\bthis is (?!(?:an?|the|your|our|not|to|for|being|important|recorded|automated|because|why|how|just)\b)[a-z][a-z']*/,
  /^(?:\S+ ){0,6}[a-z]+ speaking\b/,
  /\b(?:i|i'm|i've|i'll|i'd)\b/,
];

/** The start of both a recording and a live pickup, so an interim result with only this is inconclusive. */
const AMBIGUOUS_INTERIM_PATTERN =
  /^(?:thank you|thanks)(?: so much| very much)? for (?:holding|waiting|your patience)$/;

const GREETING_PATTERN = /^(?:hello|hi|hey|good (?:morning|afternoon|evening))\b/;

/** Queue phrases so characteristic of recordings that an introduction alone does not override them. */
const STRONG_HOLD_PATTERNS: readonly RegExp[] = [
  /\byour call is (?:very |extremely |truly )?(?:important|valuable|valued)\b/,
  new RegExp(
    `\\b(?:all|our)\\b(?: \\S+){0,5} ${STAFF}(?: (?:is|are))?(?: \\S+){0,3} (?:busy|assisting|helping|serving|unavailable|speaking with)\\b`
  ),
  /\b(?:estimated|approximate|average|expected|current|anticipated) (?:wait|hold|waiting|holding)(?: time)?\b/,
  /\b(?:wait|hold) times? (?:is|are|may|will)\b/,
  new RegExp(`\\bnext available ${STAFF}\\b`),
  /\bin the order (?:it|they|in which|that|received)\b/,
  /\byour call will be (?:answered|taken|handled)\b/,
  /\b(?:experiencing|receiving) (?:\S+ ){0,3}(?:call volumes?|volumes?|wait times?|delays|number of calls)\b/,
  /\byou(?:'re| are) (?:currently )?(?:number|caller(?: number)?) \S+(?: \S+)? in (?:the |our )?(?:queue|line)\b/,
  /\b(?:position|place) in (?:the |our )?(?:queue|line)\b/,
];

const HOLD_PATTERNS: readonly RegExp[] = [
  /\b(?:please|kindly) (?:continue to |continue |stay on |remain on )?(?:hold|holding)\b/,
  /\bcontinue (?:to hold|holding)\b/,
  /\b(?:stay|remain|hold) on the line\b/,
  /\bhold the line\b/,
  /\bplease (?:wait|stand by)\b/,
  /\b(?:thank you|thanks) for (?:continuing to hold|holding|waiting|your (?:continued )?patience)\b/,
  /\b(?:we|truly|greatly|really) (?:\S+ )?appreciate your (?:continued )?(?:patience|business)\b/,
  /\bapologi[sz]e for (?:the|any) (?:\S+ )?(?:delay|wait|inconvenience)\b/,
  /\bquality (?:assurance|control|and training|or training|purposes|monitoring)\b/,
  /\bcalls? (?:may|will|is|are)(?: be)?(?: being)? (?:recorded|monitored)\b/,
  /\bwill be (?:right )?with you (?:shortly|soon|momentarily|in a moment|as soon as)\b/,
  /\bwill (?:assist|help) you (?:shortly|soon|momentarily|as soon as)\b/,
  /\bdid you know\b/,
  /\bvisit (?:us|our website)\b/,
];

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[^\p{L}\p{N}' ]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function matchesAny(text: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => pattern.test(text));
}

/**
 * True when an utterance is recorded queue boilerplate. Utterances that ask the caller a
 * question or introduce a person are treated as a live human, even after "thanks for holding".
 */
export function isHoldAnnouncementText(text: string): boolean {
  const normalized = normalizeText(text);
  if (!normalized || matchesAny(normalized, LIVE_QUESTION_PATTERNS)) return false;
  if (matchesAny(normalized, STRONG_HOLD_PATTERNS)) return true;
  if (matchesAny(normalized, LIVE_PERSON_PATTERNS)) return false;
  return matchesAny(normalized, HOLD_PATTERNS);
}

export interface FrameAnalysis {
  state: AudioState;
  /** Frame level normalized to [0, 1]. */
  rms: number;
  /** Voice-like energy in this frame. False for tones, ringback and recognized hold music. */
  isVoiceActive: boolean;
  /** Accumulated voiced time, reset by 200 ms without voice. */
  speechStreakMs: number;
  silenceStreakMs: number;
  /** Likelihood in [0, 1] that the last 3.2 s are continuous music. */
  musicScore: number;
  ringbackDetected: boolean;
  /** True while a confirmed beep is sounding. */
  voicemailBeepDetected: boolean;
  /** True when `state` differs from the last returned analysis, including transcript-driven changes. */
  stateChanged: boolean;
  previousState: AudioState;
}

/**
 * Streaming classifier for 8 kHz mu-law call audio. All timing is derived from the amount
 * of audio processed, so results do not depend on wall-clock delivery. Input is expected in
 * 160-byte (20 ms) frames; other sizes are re-framed internally.
 */
export class AudioAnalyzer {
  private readonly pending = new Uint8Array(FRAME_SAMPLES);
  private readonly samples = new Float64Array(FRAME_SAMPLES);
  private readonly windowed = new Float64Array(FRAME_SAMPLES);

  private readonly rmsHistory = new Float64Array(WINDOW_FRAMES);
  private readonly fluxHistory = new Float64Array(WINDOW_FRAMES);
  private readonly activeHistory = new Uint8Array(WINDOW_FRAMES);
  private readonly voiceHistory = new Uint8Array(WINDOW_FRAMES);
  private readonly steadyHistory = new Uint8Array(WINDOW_FRAMES);
  private readonly onsetHistory = new Uint8Array(WINDOW_FRAMES);
  private readonly envelope = new Float64Array(WINDOW_FRAMES);

  private readonly ringS1 = new Float64Array(RINGBACK_BAND.length);
  private readonly ringS2 = new Float64Array(RINGBACK_BAND.length);
  private readonly ringRatios = new Float64Array(RINGBACK_BAND.length);

  private pendingLength = 0;
  private frame = 0;
  private historyIndex = 0;
  private historyCount = 0;

  private currentState: AudioState = "silence";
  private reportedState: AudioState = "silence";
  private lastAnalysis: FrameAnalysis = AudioAnalyzer.emptyAnalysis();

  private noiseFloor = INITIAL_NOISE_FLOOR;
  private zeroCrossingRate = 0;
  private previousRms = 0;
  private previousActive = false;
  private bandLow = 0;
  private bandMid = 0;
  private bandHigh = 0;
  private hasBands = false;

  private silenceFrames = 0;
  private unvoicedFrames = 0;
  private speechFrames = 0;
  private continuousFrames = 0;
  private steadyRun = 0;
  private levelRun = 0;

  private ringSamples = 0;
  private ringEnergy = 0;
  private ringRun = 0;
  private ringback = false;

  private beepRun = 0;
  private beepMin = 0;
  private beepMax = 0;
  private beepAllowed = true;

  private lowEnergyRatio = 0;
  private modulation4Hz = 0;
  private fluxVariance = 0;
  private musicScore = 0;

  private lastTranscriptFrame = NEVER;
  private lastLiveTextFrame = NEVER;
  private lastHoldTextFrame = NEVER;
  private speechHoldUntilFrame = NEVER;
  private holdStartFrame = -1;
  private lastHoldFrame = NEVER;

  get state(): AudioState {
    return this.currentState;
  }

  /**
   * Duration of the current hold, counted from the start of the music. It keeps running through
   * announcements and brief gaps, and is 0 once a live human is confirmed or hold audio has been
   * absent for 10 seconds.
   */
  get holdDurationMs(): number {
    return this.holdStartFrame < 0 ? 0 : (this.frame - this.holdStartFrame) * FRAME_MS;
  }

  processMulawFrame(mulawBytes: Uint8Array): FrameAnalysis {
    const previousState = this.reportedState;
    let beepDetected = false;
    let processed = false;

    if (this.pendingLength === 0 && mulawBytes.length === FRAME_SAMPLES) {
      this.lastAnalysis = this.analyze(mulawBytes);
      beepDetected = this.lastAnalysis.voicemailBeepDetected;
      processed = true;
    } else {
      for (let i = 0; i < mulawBytes.length; i++) {
        this.pending[this.pendingLength++] = mulawBytes[i]!;
        if (this.pendingLength === FRAME_SAMPLES) {
          this.pendingLength = 0;
          this.lastAnalysis = this.analyze(this.pending);
          beepDetected ||= this.lastAnalysis.voicemailBeepDetected;
          processed = true;
        }
      }
    }

    this.reportedState = this.currentState;
    return {
      ...this.lastAnalysis,
      state: this.currentState,
      voicemailBeepDetected: processed ? beepDetected : this.lastAnalysis.voicemailBeepDetected,
      stateChanged: this.currentState !== previousState,
      previousState,
    };
  }

  /**
   * Feed recognizer output. The state updates immediately, and the change is reported by the
   * next `processMulawFrame` call.
   */
  notifyTranscript(text: string, isFinal: boolean): void {
    const normalized = normalizeText(text);
    if (!normalized) return;
    this.lastTranscriptFrame = this.frame;
    if (!isFinal && AMBIGUOUS_INTERIM_PATTERN.test(normalized)) return;

    if (isHoldAnnouncementText(normalized)) {
      this.lastHoldTextFrame = this.frame;
      this.lastLiveTextFrame = NEVER;
      this.speechHoldUntilFrame = NEVER;
      this.enterHold("hold_announcement", this.frame);
      return;
    }

    const onHold = this.currentState === "hold_music" || this.currentState === "hold_announcement";
    if (onHold) {
      // Recognizers emit stray words over music, so isolated fragments do not end a hold.
      const words = normalized.split(" ").length;
      const convincing =
        words >= (isFinal ? 2 : 3) ||
        GREETING_PATTERN.test(normalized) ||
        matchesAny(normalized, LIVE_QUESTION_PATTERNS) ||
        matchesAny(normalized, LIVE_PERSON_PATTERNS);
      if (!convincing) return;
    }

    this.lastLiveTextFrame = this.frame;
    this.lastHoldTextFrame = NEVER;
    this.holdStartFrame = -1;
    // A late final for speech that already ended must not reopen the speech state.
    const stale = this.currentState === "silence" && this.silenceFrames >= 50;
    if (this.currentState !== "speech" && !stale) {
      this.currentState = "speech";
      this.speechHoldUntilFrame = this.frame + TRANSCRIPT_SPEECH_HOLD_FRAMES;
    }
  }

  reset(): void {
    this.pendingLength = 0;
    this.frame = 0;
    this.historyIndex = 0;
    this.historyCount = 0;
    this.currentState = "silence";
    this.reportedState = "silence";
    this.lastAnalysis = AudioAnalyzer.emptyAnalysis();
    this.noiseFloor = INITIAL_NOISE_FLOOR;
    this.zeroCrossingRate = 0;
    this.previousRms = 0;
    this.previousActive = false;
    this.hasBands = false;
    this.silenceFrames = 0;
    this.unvoicedFrames = 0;
    this.speechFrames = 0;
    this.continuousFrames = 0;
    this.steadyRun = 0;
    this.levelRun = 0;
    this.ringSamples = 0;
    this.ringEnergy = 0;
    this.ringS1.fill(0);
    this.ringS2.fill(0);
    this.ringRun = 0;
    this.ringback = false;
    this.beepRun = 0;
    this.beepAllowed = true;
    this.lowEnergyRatio = 0;
    this.modulation4Hz = 0;
    this.fluxVariance = 0;
    this.musicScore = 0;
    this.lastTranscriptFrame = NEVER;
    this.lastLiveTextFrame = NEVER;
    this.lastHoldTextFrame = NEVER;
    this.speechHoldUntilFrame = NEVER;
    this.holdStartFrame = -1;
    this.lastHoldFrame = NEVER;
  }

  private static emptyAnalysis(): FrameAnalysis {
    return {
      state: "silence",
      rms: 0,
      isVoiceActive: false,
      speechStreakMs: 0,
      silenceStreakMs: 0,
      musicScore: 0,
      ringbackDetected: false,
      voicemailBeepDetected: false,
      stateChanged: false,
      previousState: "silence",
    };
  }

  private analyze(mulaw: Uint8Array): FrameAnalysis {
    this.frame++;
    const rms = this.decode(mulaw);
    const threshold = Math.min(MAX_VOICE_THRESHOLD, Math.max(MIN_VOICE_RMS, this.noiseFloor * 3));
    const active = rms > threshold;

    this.updateRingback();
    const flux = active ? this.updateSpectrum(rms) : this.clearSpectrum();

    const levelChange = Math.abs(rms - this.previousRms);
    const continuing = active && this.previousActive;
    this.levelRun = continuing && levelChange < 0.3 * this.previousRms ? this.levelRun + 1 : 0;
    const steady = continuing && levelChange < 0.12 * this.previousRms && flux < 0.06;
    this.steadyRun = steady ? this.steadyRun + 1 : 0;
    this.updateNoiseFloor(rms, active);
    this.updateActivity(active);

    const beepDetected = this.isBeep();
    const tonal = this.ringRun > 0 || this.beepRun >= 2;
    const steadyLimit = this.currentState === "speech" ? 25 : 8;
    const voiced = active && !tonal && this.steadyRun < steadyLimit;

    const slot = this.historyIndex;
    this.rmsHistory[slot] = rms;
    this.fluxHistory[slot] = flux;
    this.activeHistory[slot] = active ? 1 : 0;
    this.voiceHistory[slot] = voiced ? 1 : 0;
    this.steadyHistory[slot] = steady ? 1 : 0;
    this.onsetHistory[slot] = active && !this.previousActive && !tonal ? 1 : 0;
    this.historyIndex = (slot + 1) % WINDOW_FRAMES;
    this.historyCount = Math.min(WINDOW_FRAMES, this.historyCount + 1);
    this.previousRms = rms;
    this.previousActive = active;

    this.updateWindowFeatures(threshold);
    this.updateState(voiced, beepDetected);

    const isVoiceActive = voiced && this.currentState !== "hold_music" && this.currentState !== "ringing";
    this.unvoicedFrames = isVoiceActive ? 0 : this.unvoicedFrames + 1;
    if (isVoiceActive) this.speechFrames++;
    else if (tonal || this.unvoicedFrames >= 10) this.speechFrames = 0;

    return {
      state: this.currentState,
      rms,
      isVoiceActive,
      speechStreakMs: this.speechFrames * FRAME_MS,
      silenceStreakMs: this.silenceFrames * FRAME_MS,
      musicScore: this.musicScore,
      ringbackDetected: this.ringback,
      voicemailBeepDetected: beepDetected,
      stateChanged: false,
      previousState: this.reportedState,
    };
  }

  /** Decode one frame to normalized samples, returning its RMS and tracking zero crossings. */
  private decode(mulaw: Uint8Array): number {
    let energy = 0;
    let crossings = 0;
    let previous = 0;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const sample = MULAW_TO_PCM16[mulaw[i]!]! / 32768;
      this.samples[i] = sample;
      energy += sample * sample;
      if (sample * previous < 0) crossings++;
      if (sample !== 0) previous = sample;
    }
    this.zeroCrossingRate += 0.1 * (crossings / FRAME_SAMPLES - this.zeroCrossingRate);
    this.ringEnergy += energy;
    return Math.sqrt(energy / FRAME_SAMPLES);
  }

  /**
   * Ringback needs 100 ms blocks: over 20 ms, 440 Hz and 480 Hz are not separable. Besides the
   * US pair this recognizes the UK 400+450 Hz pair and the 425 Hz tone used in most of Europe.
   */
  private updateRingback(): void {
    for (let k = 0; k < RINGBACK_BAND.length; k++) {
      const c = RINGBACK_BAND[k]!;
      let s1 = this.ringS1[k]!;
      let s2 = this.ringS2[k]!;
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        const s0 = this.samples[i]! + c * s1 - s2;
        s2 = s1;
        s1 = s0;
      }
      this.ringS1[k] = s1;
      this.ringS2[k] = s2;
    }
    this.ringSamples += FRAME_SAMPLES;
    if (this.ringSamples < RINGBACK_BLOCK_SAMPLES) return;

    const audible = Math.sqrt(this.ringEnergy / RINGBACK_BLOCK_SAMPLES) > MIN_VOICE_RMS;
    for (let k = 0; k < RINGBACK_BAND.length; k++) {
      const s1 = this.ringS1[k]!;
      const s2 = this.ringS2[k]!;
      const power = s1 * s1 + s2 * s2 - RINGBACK_BAND[k]! * s1 * s2;
      this.ringRatios[k] = audible ? (2 * power) / (RINGBACK_BLOCK_SAMPLES * this.ringEnergy) : 0;
    }
    const ukLow = this.ringRatios[0]!;
    const eu = this.ringRatios[1]!;
    const usLow = this.ringRatios[2]!;
    const ukHigh = this.ringRatios[3]!;
    const usHigh = this.ringRatios[4]!;
    const us = usLow + usHigh > 0.75 && Math.min(usLow, usHigh) > 0.15;
    const uk = ukLow + ukHigh > 0.75 && Math.min(ukLow, ukHigh) > 0.15;
    this.ringRun = us || uk || eu > 0.85 ? this.ringRun + 1 : 0;
    this.ringback = this.ringRun >= 2 || (us && usLow + usHigh > 0.9);

    this.ringSamples = 0;
    this.ringEnergy = 0;
    this.ringS1.fill(0);
    this.ringS2.fill(0);
  }

  /** Update band energies and the beep tracker, returning spectral flux in [0, 2]. */
  private updateSpectrum(rms: number): number {
    let windowedEnergy = 0;
    for (let i = 0; i < FRAME_SAMPLES; i++) {
      const value = this.samples[i]! * HANN[i]!;
      this.windowed[i] = value;
      windowedEnergy += value * value;
    }

    // With a Hann window and 50 Hz spacing, a pure in-band tone gives a ratio of 1.
    const beepRatio = bandPower(this.windowed, BEEP_BAND) / (0.5 * FRAME_SAMPLES * windowedEnergy);
    if (beepRatio >= 0.8) {
      if (this.beepRun === 0) {
        this.beepAllowed = this.currentState !== "hold_music" || !this.previousActive;
      }
      this.beepRun++;
      // The first frame can be partially filled, so level tracking starts at the second.
      if (this.beepRun <= 2) {
        this.beepMin = rms;
        this.beepMax = rms;
      } else {
        this.beepMin = Math.min(this.beepMin, rms);
        this.beepMax = Math.max(this.beepMax, rms);
      }
    } else {
      this.beepRun = 0;
    }

    const lowPower = bandPower(this.windowed, LOW_BAND);
    const midPower = bandPower(this.windowed, MID_BAND);
    const highPower = bandPower(this.windowed, HIGH_BAND);
    const total = lowPower + midPower + highPower + 1e-12;
    const low = lowPower / total;
    const mid = midPower / total;
    const high = highPower / total;
    const flux = this.hasBands
      ? Math.abs(low - this.bandLow) + Math.abs(mid - this.bandMid) + Math.abs(high - this.bandHigh)
      : 0;
    this.bandLow = low;
    this.bandMid = mid;
    this.bandHigh = high;
    this.hasBands = true;
    return flux;
  }

  private clearSpectrum(): number {
    this.hasBands = false;
    this.beepRun = 0;
    return 0;
  }

  private isBeep(): boolean {
    return (
      this.beepAllowed &&
      this.beepRun >= BEEP_MIN_FRAMES &&
      this.beepRun <= BEEP_MAX_FRAMES &&
      this.beepMax < 1.6 * this.beepMin
    );
  }

  private updateNoiseFloor(rms: number, active: boolean): void {
    if (!active) {
      this.noiseFloor += 0.05 * (rms - this.noiseFloor);
    } else if (rms < MAX_VOICE_THRESHOLD && this.levelRun >= 25 && this.zeroCrossingRate > 0.3) {
      // Sustained quiet broadband hiss is line noise, not a talker or music.
      this.noiseFloor += 0.02 * (rms - this.noiseFloor);
    }
  }

  private updateActivity(active: boolean): void {
    if (!active) this.silenceFrames++;
    // One loud frame is a click, so it takes two to interrupt a silence.
    else if (this.previousActive) this.silenceFrames = 0;
    this.continuousFrames = this.silenceFrames >= SILENCE_GAP_FRAMES ? 0 : this.continuousFrames + 1;
  }

  /** Recompute the sliding-window features that separate speech from music. */
  private updateWindowFeatures(threshold: number): void {
    const count = this.historyCount;
    const start = (this.historyIndex - count + WINDOW_FRAMES) % WINDOW_FRAMES;
    let rmsSum = 0;
    let fluxSum = 0;
    let fluxSquares = 0;
    for (let i = 0; i < count; i++) {
      const slot = (start + i) % WINDOW_FRAMES;
      const rms = this.rmsHistory[slot]!;
      const flux = this.fluxHistory[slot]!;
      this.envelope[i] = rms;
      rmsSum += rms;
      fluxSum += flux;
      fluxSquares += flux * flux;
    }
    const mean = rmsSum / count;
    if (mean < threshold * 0.5) {
      this.lowEnergyRatio = 0;
      this.modulation4Hz = 0;
      this.fluxVariance = 0;
      this.musicScore = 0;
      return;
    }

    let quiet = 0;
    for (let i = 0; i < count; i++) {
      const rms = this.envelope[i]!;
      if (rms < 0.35 * mean) quiet++;
      this.envelope[i] = rms - mean;
    }
    this.envelope.fill(0, count);
    this.lowEnergyRatio = quiet / count;
    this.fluxVariance = Math.max(0, fluxSquares / count - (fluxSum / count) ** 2);
    this.modulation4Hz =
      (2 * bandPower(this.envelope, MODULATION_BAND)) / (count * WINDOW_FRAMES * mean * mean);

    this.musicScore =
      0.35 * fallingScore(this.lowEnergyRatio, 0.05, 0.25) +
      0.3 * fallingScore(this.modulation4Hz, 0.02, 0.15) +
      0.15 * fallingScore(this.fluxVariance, 0.002, 0.03) +
      0.2 * clamp01(this.continuousFrames / MUSIC_MIN_FRAMES);
  }

  private countRecent(history: Uint8Array, frames: number): number {
    const count = Math.min(frames, this.historyCount);
    let total = 0;
    for (let i = 1; i <= count; i++) {
      total += history[(this.historyIndex - i + WINDOW_FRAMES) % WINDOW_FRAMES]!;
    }
    return total;
  }

  /** Fast evidence used outside of hold music, typically satisfied about 140 ms into speech. */
  private hasSpeechEvidence(voiced: boolean): boolean {
    if (!voiced) return false;
    if (this.countRecent(this.voiceHistory, 10) >= 7 && this.countRecent(this.steadyHistory, 10) <= 4) {
      return true;
    }
    if (this.countRecent(this.onsetHistory, 75) >= 3) return true;
    return this.historyCount >= 100 && this.continuousFrames >= 50 && this.musicScore < 0.35;
  }

  /** Stricter evidence, over the last 1.28 s, that a voice has replaced hold music. */
  private hasSpeechReplacedMusic(voiced: boolean): boolean {
    if (!voiced || this.musicScore >= 0.5) return false;
    const span = 64;
    let mean = 0;
    for (let i = 1; i <= span; i++) mean += this.recentRms(i) / span;
    let quiet = 0;
    let loudCount = 0;
    let loudSum = 0;
    let loudSquares = 0;
    for (let i = 1; i <= span; i++) {
      const rms = this.recentRms(i);
      if (rms < 0.35 * mean) {
        quiet++;
      } else {
        loudCount++;
        loudSum += rms;
        loudSquares += rms * rms;
      }
    }
    if (quiet < 0.15 * span || loudCount < 15) return false;
    const loudMean = loudSum / loudCount;
    const variation = Math.sqrt(Math.max(0, loudSquares / loudCount - loudMean * loudMean)) / loudMean;
    const varied = variation >= 0.25 && this.countRecent(this.steadyHistory, span) <= 0.6 * loudCount;
    return varied || this.countRecent(this.onsetHistory, span) >= 3;
  }

  private recentRms(framesAgo: number): number {
    return this.rmsHistory[(this.historyIndex - framesAgo + WINDOW_FRAMES) % WINDOW_FRAMES]!;
  }

  private isMusic(): boolean {
    if (this.continuousFrames < MUSIC_MIN_FRAMES || this.silenceFrames > 0) return false;
    if (this.ringRun > 0 || (this.beepRun >= 2 && this.beepRun <= BEEP_MAX_FRAMES)) return false;
    if (this.frame - this.lastLiveTextFrame < LIVE_TEXT_GUARD_FRAMES) return false;
    if (this.musicScore >= MUSIC_ENTER_SCORE) return true;
    return (
      this.continuousFrames >= UNTRANSCRIBED_MUSIC_FRAMES &&
      this.musicScore >= UNTRANSCRIBED_MUSIC_SCORE &&
      this.lowEnergyRatio < SPEECH_LOW_ENERGY_RATIO &&
      this.lastTranscriptFrame < this.frame - this.continuousFrames
    );
  }

  private enterHold(state: "hold_music" | "hold_announcement", startFrame: number): void {
    this.currentState = state;
    if (this.holdStartFrame < 0) this.holdStartFrame = startFrame;
    this.lastHoldFrame = this.frame;
  }

  private updateState(voiced: boolean, beepDetected: boolean): void {
    const sinceHoldText = this.frame - this.lastHoldTextFrame;
    const announcing = this.currentState === "hold_announcement";

    if (this.ringback) {
      this.currentState = "ringing";
    } else if (beepDetected) {
      this.currentState = "voicemail_beep";
    } else if (this.currentState === "hold_music") {
      if (this.hasSpeechReplacedMusic(voiced)) this.currentState = "speech";
    } else if (this.isMusic() && !(announcing && sinceHoldText < ANNOUNCEMENT_MIN_FRAMES)) {
      this.enterHold("hold_music", this.frame - this.continuousFrames);
    } else if (
      this.hasSpeechEvidence(voiced) &&
      !(announcing && sinceHoldText < ANNOUNCEMENT_ACTIVE_FRAMES)
    ) {
      this.currentState = "speech";
    }

    if (
      this.silenceFrames >= SILENCE_TIMEOUT_FRAMES[this.currentState] &&
      this.silenceFrames > 0 &&
      this.frame >= this.speechHoldUntilFrame
    ) {
      this.currentState = "silence";
    }

    if (this.currentState === "hold_music" || this.currentState === "hold_announcement") {
      this.lastHoldFrame = this.frame;
    } else if (this.frame - this.lastHoldFrame > HOLD_EPISODE_GRACE_FRAMES) {
      this.holdStartFrame = -1;
    }
  }
}
