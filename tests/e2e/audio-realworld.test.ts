import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { generateDtmfMulaw } from "../../src/audio/dtmf.js";
import { MULAW_TO_PCM16, mulawToPcm16, pcm16SampleToMulaw } from "../../src/audio/mulaw.js";
import { AudioRingBuffer } from "../../src/audio/ring-buffer.js";
import { AudioAnalyzer } from "../../src/audio/vad.js";
import {
  FRAME_BYTES,
  SAMPLE_RATE,
  concatAudio,
  generateSilenceMulaw,
  generateSpeechBurstsMulaw,
  splitFrames,
} from "./helpers/synthetic-audio.js";

const TWO_PI = 2 * Math.PI;
const FRAME_MS = 20;

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clampSample(v: number): number {
  return Math.max(-1, Math.min(1, v));
}

function renderMulaw(durationMs: number, sampleAt: (index: number) => number): Uint8Array {
  const frames = Math.max(0, Math.round(durationMs / FRAME_MS));
  const out = new Uint8Array(frames * FRAME_BYTES);
  for (let i = 0; i < out.length; i++) {
    out[i] = pcm16SampleToMulaw(Math.round(clampSample(sampleAt(i)) * 32767));
  }
  return out;
}

/**
 * Realistic looping hold music with cycling 8-chord progression, 5 Hz vibrato,
 * harmonic overtones, and slow volume drift over 60 seconds (3,000 frames).
 */
function generateDriftingHoldMusicCycleMulaw(durationMs: number): Uint8Array {
  const chords: readonly (readonly number[])[] = [
    [261.63, 329.63, 392.0],
    [220.0, 261.63, 329.63],
    [174.61, 220.0, 261.63],
    [196.0, 246.94, 293.66],
    [293.66, 349.23, 440.0],
    [196.0, 246.94, 392.0],
    [261.63, 329.63, 523.25],
    [174.61, 261.63, 349.23],
  ];
  const harmonics = [1, 0.52, 0.31, 0.19, 0.11];
  const chordSeconds = 1.875; // 8 chords = 15 s, 4 full progressions in 60 s
  const fadeSeconds = 0.25;

  const chordAt = (chord: readonly number[], t: number): number => {
    let val = 0;
    for (const note of chord) {
      const phase = TWO_PI * note * t + ((note * 0.0035) / 5) * Math.sin(TWO_PI * 5 * t);
      for (let h = 0; h < harmonics.length; h++) {
        val += harmonics[h]! * Math.sin((h + 1) * phase);
      }
    }
    return val;
  };

  return renderMulaw(durationMs, (i) => {
    const t = i / SAMPLE_RATE;
    const pos = Math.floor(t / chordSeconds);
    const within = t - pos * chordSeconds;
    const current = chords[pos % chords.length]!;
    let value = chordAt(current, t);
    const untilNext = chordSeconds - within;
    if (untilNext < fadeSeconds) {
      const mix = 1 - untilNext / fadeSeconds;
      const next = chords[(pos + 1) % chords.length]!;
      value = value * (1 - mix) + chordAt(next, t) * mix;
    }
    // Slow volume drift between 0.80x and 1.20x over a 15-second cycle
    const drift = 1 + 0.2 * Math.sin((TWO_PI * t) / 15);
    return 0.055 * drift * value;
  });
}

/**
 * Add zero-mean white noise at a target RMS plus a constant DC offset, then re-quantize
 * through G.711 mu-law to simulate a noisy analog PSTN line.
 */
function applyPstnImpairments(
  mulaw: Uint8Array,
  options: { noiseRms: number; dcOffset: number; seed: number }
): Uint8Array {
  const rand = seededRandom(options.seed);
  const out = new Uint8Array(mulaw.length);
  // Sum of 6 centered uniforms has variance 6 * (1/12) = 0.5, so multiplying by sqrt(2) gives unit RMS.
  const scale = options.noiseRms * Math.SQRT2;
  for (let i = 0; i < mulaw.length; i++) {
    const clean = MULAW_TO_PCM16[mulaw[i]!]! / 32768;
    const gaussApprox =
      (rand() + rand() + rand() + rand() + rand() + rand() - 3) * scale;
    const impaired = clampSample(clean + gaussApprox + options.dcOffset);
    out[i] = pcm16SampleToMulaw(Math.round(impaired * 32767));
  }
  return out;
}

/** Generate dual-tone or single-tone ringback audio. */
function generateToneMulaw(durationMs: number, freqsHz: readonly number[], amplitude = 0.16): Uint8Array {
  return renderMulaw(durationMs, (i) => {
    const t = i / SAMPLE_RATE;
    let sum = 0;
    for (const f of freqsHz) {
      sum += Math.sin(TWO_PI * f * t);
    }
    return amplitude * sum;
  });
}

/**
 * Parameterized multi-syllable speech generator for testing diverse speaking cadences
 * (fast talker, slow talker with long pauses, whispering quiet talker).
 */
function generateCadenceSpeechMulaw(options: {
  durationMs: number;
  syllableMs: number;
  syllablesPerPhrase: number;
  phrasePauseMs: number;
  minLevel: number;
  maxLevel: number;
  breathNoiseRms?: number;
  seed: number;
}): Uint8Array {
  const vowels: readonly (readonly [number, number, number])[] = [
    [730, 1090, 2440],
    [270, 2290, 3010],
    [530, 1840, 2480],
    [570, 840, 2410],
    [300, 870, 2240],
  ];
  const rand = seededRandom(options.seed);
  const syllableSamples = Math.round((options.syllableMs * SAMPLE_RATE) / 1000);
  const pauseSamples = Math.round((options.phrasePauseMs * SAMPLE_RATE) / 1000);
  const phraseSamples = options.syllablesPerPhrase * syllableSamples + pauseSamples;
  const totalSamples = Math.round(options.durationMs / FRAME_MS) * FRAME_BYTES;
  const phraseCount = Math.ceil(totalSamples / phraseSamples) + 1;
  const totalSyllables = phraseCount * options.syllablesPerPhrase;

  const syllables = Array.from({ length: totalSyllables }, () => {
    const pitch = 100 + 60 * rand();
    const formants = vowels[Math.floor(rand() * vowels.length)]!;
    const amplitudes: number[] = [];
    let power = 0;
    for (let h = 1; h * pitch < 3600; h++) {
      let amp = 0;
      formants.forEach((formant, k) => {
        const dist = (h * pitch - formant) / (90 + 40 * k);
        amp += (1 - 0.25 * k) / (1 + dist * dist);
      });
      amplitudes.push(amp);
      power += (amp * amp) / 2;
    }
    const targetLevel = options.minLevel + (options.maxLevel - options.minLevel) * rand();
    return { pitch, amplitudes, level: targetLevel / Math.sqrt(power) };
  });

  const breathScale = (options.breathNoiseRms ?? 0) * Math.SQRT2;
  return renderMulaw(options.durationMs, (i) => {
    const phrase = Math.floor(i / phraseSamples);
    const inPhrase = i - phrase * phraseSamples;
    const sylIdx = Math.floor(inPhrase / syllableSamples);
    if (sylIdx >= options.syllablesPerPhrase) return 0;
    const syl = syllables[phrase * options.syllablesPerPhrase + sylIdx]!;
    const local = inPhrase - sylIdx * syllableSamples;
    const env = Math.sin((Math.PI * local) / syllableSamples) ** 2;
    const phase = (TWO_PI * syl.pitch * local) / SAMPLE_RATE;
    let val = 0;
    for (let h = 0; h < syl.amplitudes.length; h++) {
      val += syl.amplitudes[h]! * Math.sin((h + 1) * phase);
    }
    const breath =
      breathScale > 0
        ? (rand() + rand() + rand() + rand() + rand() + rand() - 3) * breathScale * env
        : 0;
    return syl.level * env * val + breath;
  });
}

/** ITU-T Q.23 Goertzel DTMF decoder that scans PCM16 audio in 20 ms blocks. */
function decodeDtmfSequence(mulaw: Uint8Array, sampleRate = SAMPLE_RATE): {
  digits: string;
  segments: Array<{ digit: string; startMs: number; durationMs: number }>;
} {
  const rowFreqs = [697, 770, 852, 941];
  const colFreqs = [1209, 1336, 1477, 1633];
  const keyMatrix: readonly (readonly string[])[] = [
    ["1", "2", "3", "A"],
    ["4", "5", "6", "B"],
    ["7", "8", "9", "C"],
    ["*", "0", "#", "D"],
  ];

  const goertzel = (samples: Int16Array, targetHz: number): number => {
    const coeff = 2 * Math.cos((TWO_PI * targetHz) / sampleRate);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < samples.length; i++) {
      const s0 = samples[i]! / 32768 + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return s1 * s1 + s2 * s2 - coeff * s1 * s2;
  };

  const pcm = mulawToPcm16(mulaw);
  const blockSize = Math.round((20 * sampleRate) / 1000); // 160 samples = 20 ms
  const segments: Array<{ digit: string; startMs: number; durationMs: number }> = [];
  let activeDigit: string | null = null;
  let activeStartMs = 0;
  let activeFrames = 0;

  const flush = (): void => {
    if (activeDigit && activeFrames >= 2) {
      segments.push({
        digit: activeDigit,
        startMs: activeStartMs,
        durationMs: activeFrames * 20,
      });
    }
    activeDigit = null;
    activeFrames = 0;
  };

  for (let offset = 0; offset + blockSize <= pcm.length; offset += blockSize) {
    const block = pcm.subarray(offset, offset + blockSize);
    let energy = 0;
    for (let i = 0; i < block.length; i++) {
      const s = block[i]! / 32768;
      energy += s * s;
    }
    const rms = Math.sqrt(energy / block.length);
    if (rms < 0.05) {
      flush();
      continue;
    }

    const rows = rowFreqs.map((f, idx) => ({ idx, power: goertzel(block, f) }));
    const cols = colFreqs.map((f, idx) => ({ idx, power: goertzel(block, f) }));
    rows.sort((a, b) => b.power - a.power);
    cols.sort((a, b) => b.power - a.power);

    const rowDominant = rows[0]!.power > rows[1]!.power * 8;
    const colDominant = cols[0]!.power > cols[1]!.power * 8;
    const twistOk =
      rows[0]!.power / (cols[0]!.power + 1e-12) < 6 &&
      cols[0]!.power / (rows[0]!.power + 1e-12) < 6;

    if (rowDominant && colDominant && twistOk) {
      const digit = keyMatrix[rows[0]!.idx]![cols[0]!.idx]!;
      if (digit === activeDigit) {
        activeFrames++;
      } else {
        flush();
        activeDigit = digit;
        activeStartMs = (offset / sampleRate) * 1000;
        activeFrames = 1;
      }
    } else {
      flush();
    }
  }
  flush();

  return {
    digits: segments.map((s) => s.digit).join(""),
    segments,
  };
}

describe("Real-world audio DSP stress test and 45-minute hold benchmark", () => {
  it("streams 45 minutes (135,000 frames) of drifting hold music and periodic announcements well above real-time", () => {
    const TOTAL_FRAMES = 135_000; // 2,700 seconds = 45 minutes at 20 ms/frame
    const CYCLE_MS = 60_000; // 3,000 unique frames (60 s), repeated 45x
    const cycleAudio = generateDriftingHoldMusicCycleMulaw(CYCLE_MS);
    const cycleFrames = splitFrames(cycleAudio);
    expect(cycleFrames.length).toBe(3_000);

    // Warm up V8 JIT on a separate instance before timing the 45-minute benchmark
    const warmupAnalyzer = new AudioAnalyzer();
    const warmupRing = new AudioRingBuffer(12_000);
    for (let i = 0; i < 200; i++) {
      const f = cycleFrames[i]!;
      warmupRing.push(f);
      warmupAnalyzer.processMulawFrame(f);
    }

    const analyzer = new AudioAnalyzer();
    const ringBuffer = new AudioRingBuffer(12_000); // 1.5 s pre-roll buffer (75 frames)

    const announcementText = "Your call is important to us. Please continue to hold.";
    let unexpectedStates = 0;
    let announcementCount = 0;

    const startMs = performance.now();
    for (let i = 0; i < TOTAL_FRAMES; i++) {
      const frame = cycleFrames[i % cycleFrames.length]!;
      ringBuffer.push(frame);
      const analysis = analyzer.processMulawFrame(frame);

      // Inject periodic queue boilerplate announcements every 3 minutes (9,000 frames)
      if (i > 0 && i % 9_000 === 0 && i < TOTAL_FRAMES - 500) {
        analyzer.notifyTranscript(announcementText, true);
        announcementCount++;
      }

      // After initial 4 s warm-up (200 frames), state must stay in hold_music or hold_announcement
      if (i >= 200 && analysis.state !== "hold_music" && analysis.state !== "hold_announcement") {
        unexpectedStates++;
      }
    }
    const elapsedMs = performance.now() - startMs;

    expect(announcementCount).toBe(14);
    expect(unexpectedStates).toBe(0);
    // 45 minutes (2,700,000 ms) of audio in < 15 s is still > 180x real-time even under heavy CPU load.
    expect(elapsedMs).toBeLessThan(15_000);
    expect(["hold_music", "hold_announcement"]).toContain(analyzer.state);
    expect(analyzer.holdDurationMs).toBeGreaterThanOrEqual(2_690_000);

    // Pre-roll ring buffer stayed bounded at 12,000 bytes and matches the last 75 frames exactly
    expect(ringBuffer.length).toBe(12_000);
    const expectedTail = concatAudio(...cycleFrames.slice(cycleFrames.length - 75));
    expect(Buffer.from(ringBuffer.snapshot()).equals(Buffer.from(expectedTail))).toBe(true);

    // Live human picks up after 45 minutes on hold: immediate transition to speech and holdDurationMs === 0
    const pickupFrames = splitFrames(generateSpeechBurstsMulaw(1600));
    analyzer.notifyTranscript("Thanks for holding, my name is Jordan, how can I help you?", true);
    const firstPickup = analyzer.processMulawFrame(pickupFrames[0]!);
    expect(firstPickup.state).toBe("speech");
    expect(firstPickup.stateChanged).toBe(true);
    expect(analyzer.state).toBe("speech");
    expect(analyzer.holdDurationMs).toBe(0);

    // Continue streaming the rest of the human greeting and confirm it stays in speech
    for (let i = 1; i < pickupFrames.length; i++) {
      analyzer.processMulawFrame(pickupFrames[i]!);
    }
    expect(analyzer.state).toBe("speech");
    expect(analyzer.holdDurationMs).toBe(0);
  }, 30_000);

  it("adapts cleanly to noisy PSTN lines (~15 dB SNR white noise + DC offset + mu-law quantization)", () => {
    const analyzer = new AudioAnalyzer();
    // Clean speech bursts have RMS ~0.095; noiseRms = 0.0165 gives SNR ~15.2 dB.
    const impairment = { noiseRms: 0.0165, dcOffset: 0.0025, seed: 0x15db };

    // 1. Stream 5 seconds of noisy line silence: noise floor adapts and settles to silence
    const noisySilence = applyPstnImpairments(generateSilenceMulaw(5000), impairment);
    const silenceStates = splitFrames(noisySilence).map((f) => analyzer.processMulawFrame(f).state);
    expect(silenceStates.at(-1)).toBe("silence");
    expect(silenceStates).not.toContain("hold_music");
    // Final 1.5 s (75 frames) must have zero false speech triggers once noise floor adapts
    expect(silenceStates.slice(-75).every((s) => s === "silence")).toBe(true);

    // 2. Stream 3 seconds of speech over the same noisy line (SNR ~15 dB): speech detected cleanly
    const cleanSpeech = generateSpeechBurstsMulaw(3000);
    const noisySpeech = applyPstnImpairments(cleanSpeech, {
      ...impairment,
      seed: 0x15db + 1,
    });
    const speechAnalyses = splitFrames(noisySpeech).map((f) => analyzer.processMulawFrame(f));
    const speechFramesCount = speechAnalyses.filter((a) => a.state === "speech").length;
    expect(speechFramesCount).toBeGreaterThan(80);
    expect(speechAnalyses.some((a) => a.isVoiceActive)).toBe(true);
    expect(speechAnalyses.map((a) => a.state)).not.toContain("hold_music");

    // 3. Return to 2 seconds of noisy silence: decays back cleanly to silence
    const trailingNoise = applyPstnImpairments(generateSilenceMulaw(2000), {
      ...impairment,
      seed: 0x15db + 2,
    });
    const trailingStates = splitFrames(trailingNoise).map((f) => analyzer.processMulawFrame(f).state);
    expect(trailingStates.at(-1)).toBe("silence");
  });

  it("detects US (440+480 Hz), UK (400+450 Hz), and EU (425 Hz) ringback tones across cadence gaps", () => {
    const regimes: ReadonlyArray<{ name: string; freqs: readonly number[]; amp: number }> = [
      { name: "US (440+480 Hz)", freqs: [440, 480], amp: 0.16 },
      { name: "UK (400+450 Hz)", freqs: [400, 450], amp: 0.16 },
      { name: "EU (425 Hz)", freqs: [425], amp: 0.28 },
    ];

    for (const regime of regimes) {
      const analyzer = new AudioAnalyzer();
      const tone = generateToneMulaw(1200, regime.freqs, regime.amp);
      const toneAnalyses = splitFrames(tone).map((f) => analyzer.processMulawFrame(f));
      expect(toneAnalyses.some((a) => a.ringbackDetected), regime.name).toBe(true);
      expect(toneAnalyses.at(-1)!.state, regime.name).toBe("ringing");

      // Ringing state must survive a 3.0 s silent cadence gap without dropping to silence
      const gap = generateSilenceMulaw(3000);
      const gapStates = splitFrames(gap).map((f) => analyzer.processMulawFrame(f).state);
      expect(gapStates.every((s) => s === "ringing"), `${regime.name} gap`).toBe(true);
    }
  });

  it("round-trips all 16 DTMF keys (0-9, *, #, A-D) and w/W pauses with 100% Goertzel accuracy", () => {
    const allKeys = "0123456789*#ABCD";
    const mulawAll = generateDtmfMulaw(allKeys, { toneMs: 160, gapMs: 80 });
    const decodedAll = decodeDtmfSequence(mulawAll);
    expect(decodedAll.digits).toBe(allKeys);
    expect(decodedAll.segments).toHaveLength(16);

    // Also test lowercase a-d normalization plus w (500 ms) and W (1000 ms) pauses
    const withPauses = "1w2W*#0abcd";
    const mulawPauses = generateDtmfMulaw(withPauses, {
      toneMs: 160,
      gapMs: 80,
      pauseMs: 500,
      longPauseMs: 1000,
    });
    const decodedPauses = decodeDtmfSequence(mulawPauses);
    expect(decodedPauses.digits).toBe("12*#0ABCD");

    // Gap between '1' end and '2' start includes gapMs (80 ms) + w (500 ms) = 580 ms
    const seg1 = decodedPauses.segments[0]!;
    const seg2 = decodedPauses.segments[1]!;
    const segStar = decodedPauses.segments[2]!;
    const gap1to2 = seg2.startMs - (seg1.startMs + seg1.durationMs);
    const gap2toStar = segStar.startMs - (seg2.startMs + seg2.durationMs);
    expect(gap1to2).toBeGreaterThanOrEqual(520);
    expect(gap1to2).toBeLessThanOrEqual(660);
    expect(gap2toStar).toBeGreaterThanOrEqual(1020);
    expect(gap2toStar).toBeLessThanOrEqual(1160);
  });

  it("handles fast talker, slow talker with 600 ms pauses, and whispering quiet talker regimes", () => {
    // 1. Fast talker (~6.5 syllables/s, short 50 ms phrase pauses)
    const fastAnalyzer = new AudioAnalyzer();
    const fastAudio = generateCadenceSpeechMulaw({
      durationMs: 6000,
      syllableMs: 150,
      syllablesPerPhrase: 4,
      phrasePauseMs: 60,
      minLevel: 0.1,
      maxLevel: 0.2,
      seed: 0xfa57,
    });
    const fastStates = splitFrames(fastAudio).map((f) => fastAnalyzer.processMulawFrame(f).state);
    expect(fastStates.filter((s) => s === "speech").length).toBeGreaterThan(200);
    expect(fastStates).not.toContain("hold_music");

    // 2. Slow talker with 640 ms pauses between 2-syllable phrases
    const slowAnalyzer = new AudioAnalyzer();
    const slowAudio = generateCadenceSpeechMulaw({
      durationMs: 7000,
      syllableMs: 280,
      syllablesPerPhrase: 2,
      phrasePauseMs: 640,
      minLevel: 0.1,
      maxLevel: 0.18,
      seed: 0x5103,
    });
    const slowStates = splitFrames(slowAudio).map((f) => slowAnalyzer.processMulawFrame(f).state);
    expect(slowStates).toContain("speech");
    expect(slowStates).not.toContain("hold_music");
    // Count distinct speech onsets across phrases (multiple transitions into speech)
    let speechOnsets = 0;
    for (let i = 1; i < slowStates.length; i++) {
      if (slowStates[i] === "speech" && slowStates[i - 1] !== "speech") {
        speechOnsets++;
      }
    }
    expect(speechOnsets).toBeGreaterThanOrEqual(2);

    // 3. Whispering quiet talker (quiet formants + breathy noise, RMS ~0.015-0.024)
    const whisperAnalyzer = new AudioAnalyzer();
    const whisperAudio = generateCadenceSpeechMulaw({
      durationMs: 4000,
      syllableMs: 240,
      syllablesPerPhrase: 3,
      phrasePauseMs: 140,
      minLevel: 0.018,
      maxLevel: 0.028,
      breathNoiseRms: 0.004,
      seed: 0x1234,
    });
    const whisperAnalyses = splitFrames(whisperAudio).map((f) =>
      whisperAnalyzer.processMulawFrame(f)
    );
    expect(whisperAnalyses.filter((a) => a.state === "speech").length).toBeGreaterThan(80);
    expect(whisperAnalyses.some((a) => a.isVoiceActive)).toBe(true);
    expect(whisperAnalyses.map((a) => a.state)).not.toContain("hold_music");
  });
});
