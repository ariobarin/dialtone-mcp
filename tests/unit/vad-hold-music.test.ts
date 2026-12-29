import { describe, expect, it } from "vitest";
import { AudioAnalyzer, isHoldAnnouncementText } from "../../src/audio/vad.js";
import { pcm16SampleToMulaw } from "../../src/audio/mulaw.js";

const SAMPLE_RATE = 8000;
const FRAME_SAMPLES = 160;
const MULAW_SILENCE = 0xff;

function makeSilenceFrame(): Uint8Array {
  return new Uint8Array(FRAME_SAMPLES).fill(MULAW_SILENCE);
}

/** Generate a single 20ms mu-law frame from a continuous time-domain signal generator. */
function makeFrame(
  frameIndex: number,
  sampleFn: (sampleIndex: number, timeSec: number) => number
): Uint8Array {
  const out = new Uint8Array(FRAME_SAMPLES);
  const baseSample = frameIndex * FRAME_SAMPLES;
  for (let i = 0; i < FRAME_SAMPLES; i++) {
    const idx = baseSample + i;
    const t = idx / SAMPLE_RATE;
    const normalized = Math.max(-1, Math.min(1, sampleFn(idx, t)));
    out[i] = pcm16SampleToMulaw(Math.round(normalized * 32767));
  }
  return out;
}

/** Continuous broadband harmonic chord avoiding ringback (400-480Hz) and beep (800-1050Hz) bands. */
function makeHoldMusicFrame(frameIndex: number): Uint8Array {
  return makeFrame(frameIndex, (_idx, t) => {
    const s =
      0.16 * Math.sin(2 * Math.PI * 261.63 * t) +
      0.14 * Math.sin(2 * Math.PI * 329.63 * t) +
      0.14 * Math.sin(2 * Math.PI * 523.25 * t) +
      0.12 * Math.sin(2 * Math.PI * 659.25 * t) +
      0.10 * Math.sin(2 * Math.PI * 1318.5 * t) +
      0.08 * Math.sin(2 * Math.PI * 1975.5 * t);
    return s;
  });
}

/**
 * Speech-like 4 Hz syllable bursts: 140 ms voiced burst with varying formants
 * followed by 110 ms pause, repeating every 250 ms.
 */
function makeSpeechBurstFrame(frameIndex: number): Uint8Array {
  const syllableIndex = Math.floor((frameIndex * 20) / 250);
  const f1 = 320 + ((syllableIndex * 137) % 350);
  const f2 = 1250 + ((syllableIndex * 293) % 900);
  const f3 = 2300 + ((syllableIndex * 211) % 700);
  return makeFrame(frameIndex, (_idx, t) => {
    const cyclePhase = (t * 4) % 1;
    if (cyclePhase >= 0.56) return 0;
    const env = Math.sin((Math.PI * cyclePhase) / 0.56);
    const carrier =
      0.45 * Math.sin(2 * Math.PI * f1 * t) +
      0.35 * Math.sin(2 * Math.PI * f2 * t) +
      0.20 * Math.sin(2 * Math.PI * f3 * t);
    return 0.45 * env * carrier;
  });
}

describe("isHoldAnnouncementText", () => {
  it("recognizes recorded queue boilerplate phrases", () => {
    const boilerplate = [
      "Your call is important to us",
      "All representatives are currently busy",
      "Please continue to hold",
      "Estimated wait time is 5 minutes",
      "Thank you for holding",
      "Your call will be answered in the order it was received.",
      "You are currently caller number 4 in the queue.",
      "This call may be recorded for quality assurance purposes.",
    ];
    for (const text of boilerplate) {
      expect(isHoldAnnouncementText(text), `expected true for "${text}"`).toBe(true);
    }
  });

  it("rejects live human pickups and conversational questions", () => {
    const liveHuman = [
      "Thanks for holding, my name is Sarah, how can I help you?",
      "Hello, this is Marcus speaking",
      "Can I get your account number?",
      "Thank you for waiting, how may I assist you today?",
      "Hi, I'm David from billing.",
      "Are you still there?",
      "",
    ];
    for (const text of liveHuman) {
      expect(isHoldAnnouncementText(text), `expected false for "${text}"`).toBe(false);
    }
  });
});

describe("AudioAnalyzer", () => {
  it("stays in silence when given quiet audio frames", () => {
    const analyzer = new AudioAnalyzer();
    const silence = makeSilenceFrame();

    for (let i = 0; i < 60; i++) {
      const analysis = analyzer.processMulawFrame(silence);
      expect(analysis.state).toBe("silence");
      expect(analysis.isVoiceActive).toBe(false);
      expect(analysis.ringbackDetected).toBe(false);
      expect(analysis.voicemailBeepDetected).toBe(false);
      expect(analysis.stateChanged).toBe(false);
    }
    expect(analyzer.state).toBe("silence");
    expect(analyzer.holdDurationMs).toBe(0);
  });

  it("detects synthetic US 440+480 Hz ringback and transitions to ringing", () => {
    const analyzer = new AudioAnalyzer();
    let sawTransition = false;
    let lastAnalysis = analyzer.processMulawFrame(makeSilenceFrame());

    for (let i = 0; i < 20; i++) {
      const frame = makeFrame(i, (_idx, t) => {
        return 0.25 * (Math.sin(2 * Math.PI * 440 * t) + Math.sin(2 * Math.PI * 480 * t));
      });
      lastAnalysis = analyzer.processMulawFrame(frame);
      if (lastAnalysis.stateChanged && lastAnalysis.state === "ringing") {
        sawTransition = true;
        expect(lastAnalysis.previousState).toBe("silence");
      }
    }

    expect(sawTransition).toBe(true);
    expect(lastAnalysis.ringbackDetected).toBe(true);
    expect(lastAnalysis.state).toBe("ringing");
    expect(analyzer.state).toBe("ringing");
  });

  it("detects a synthetic 950 Hz voicemail beep lasting at least 260 ms", () => {
    const analyzer = new AudioAnalyzer();
    let detected = false;
    let lastAnalysis = analyzer.processMulawFrame(makeSilenceFrame());

    // 18 frames = 360 ms of pure 950 Hz tone
    for (let i = 0; i < 18; i++) {
      const frame = makeFrame(i, (_idx, t) => 0.35 * Math.sin(2 * Math.PI * 950 * t));
      lastAnalysis = analyzer.processMulawFrame(frame);
      if (lastAnalysis.voicemailBeepDetected && lastAnalysis.state === "voicemail_beep") {
        detected = true;
      }
    }

    expect(detected).toBe(true);
    expect(lastAnalysis.voicemailBeepDetected).toBe(true);
    expect(lastAnalysis.state).toBe("voicemail_beep");
    expect(analyzer.state).toBe("voicemail_beep");
  });

  it("transitions to hold_music on continuous harmonic music (>= 3.5 s) with positive holdDurationMs", () => {
    const analyzer = new AudioAnalyzer();
    let lastAnalysis = analyzer.processMulawFrame(makeSilenceFrame());

    // 200 frames = 4.0 seconds of continuous harmonic chord
    for (let i = 0; i < 200; i++) {
      lastAnalysis = analyzer.processMulawFrame(makeHoldMusicFrame(i));
    }

    expect(lastAnalysis.state).toBe("hold_music");
    expect(analyzer.state).toBe("hold_music");
    expect(lastAnalysis.musicScore).toBeGreaterThanOrEqual(0.6);
    expect(analyzer.holdDurationMs).toBeGreaterThan(0);
    expect(analyzer.holdDurationMs).toBeGreaterThanOrEqual(3500);
  });

  it("transitions out of hold_music to speech on 4 Hz modulated bursts + live transcript and resets holdDurationMs", () => {
    const analyzer = new AudioAnalyzer();

    // First enter hold_music with 4.0 seconds of music
    for (let i = 0; i < 200; i++) {
      analyzer.processMulawFrame(makeHoldMusicFrame(i));
    }
    expect(analyzer.state).toBe("hold_music");
    expect(analyzer.holdDurationMs).toBeGreaterThan(0);

    // Feed 3.0 seconds (150 frames) of 4 Hz speech-like modulated bursts
    let transitionedAcoustically = false;
    for (let i = 0; i < 150; i++) {
      const analysis = analyzer.processMulawFrame(makeSpeechBurstFrame(200 + i));
      if (analysis.state === "speech") {
        transitionedAcoustically = true;
      }
    }
    expect(transitionedAcoustically).toBe(true);

    // Confirm live human transcript resets holdDurationMs to 0 and keeps state in speech
    analyzer.notifyTranscript("Thanks for holding, my name is Sarah, how can I help you?", true);
    const afterTranscript = analyzer.processMulawFrame(makeSpeechBurstFrame(350));
    expect(afterTranscript.state).toBe("speech");
    expect(analyzer.state).toBe("speech");
    expect(analyzer.holdDurationMs).toBe(0);
  });

  it("also immediately exits hold_music on live transcript and resets holdDurationMs to 0", () => {
    const analyzer = new AudioAnalyzer();

    for (let i = 0; i < 200; i++) {
      analyzer.processMulawFrame(makeHoldMusicFrame(i));
    }
    expect(analyzer.state).toBe("hold_music");
    expect(analyzer.holdDurationMs).toBeGreaterThan(0);

    // A hold announcement transcript enters hold_announcement while keeping holdDurationMs > 0
    analyzer.notifyTranscript("Your call is important to us. Please continue to hold.", true);
    expect(analyzer.state).toBe("hold_announcement");
    expect(analyzer.holdDurationMs).toBeGreaterThan(0);

    // Live human pickup immediately transitions to speech and resets holdDurationMs
    analyzer.notifyTranscript("Hello, this is Marcus speaking, how can I help?", true);
    const next = analyzer.processMulawFrame(makeSpeechBurstFrame(201));
    expect(next.state).toBe("speech");
    expect(next.stateChanged).toBe(true);
    expect(analyzer.holdDurationMs).toBe(0);
  });

  it("restores clean initial state on reset()", () => {
    const analyzer = new AudioAnalyzer();

    // Drive into hold_music with non-zero hold duration and music score
    for (let i = 0; i < 200; i++) {
      analyzer.processMulawFrame(makeHoldMusicFrame(i));
    }
    expect(analyzer.state).toBe("hold_music");
    expect(analyzer.holdDurationMs).toBeGreaterThan(0);

    analyzer.reset();
    expect(analyzer.state).toBe("silence");
    expect(analyzer.holdDurationMs).toBe(0);

    const fresh = analyzer.processMulawFrame(makeSilenceFrame());
    expect(fresh.state).toBe("silence");
    expect(fresh.previousState).toBe("silence");
    expect(fresh.stateChanged).toBe(false);
    expect(fresh.rms).toBe(0);
    expect(fresh.musicScore).toBe(0);
    expect(fresh.ringbackDetected).toBe(false);
    expect(fresh.voicemailBeepDetected).toBe(false);
  });
});
