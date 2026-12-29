import { pcm16SampleToMulaw } from "../../../src/audio/mulaw.js";

/**
 * Deterministic 8 kHz G.711 mu-law call audio. Every generator returns one contiguous buffer
 * whose length is a whole number of 20 ms frames, and the same arguments always give the
 * same bytes.
 */

export const SAMPLE_RATE = 8000;
export const FRAME_BYTES = 160;
const FRAME_MS = 20;
const TWO_PI = 2 * Math.PI;

/** Render `durationMs` of audio from a function of the sample index returning [-1, 1]. */
function render(durationMs: number, sampleAt: (index: number) => number): Uint8Array {
  const frames = Math.max(0, Math.round(durationMs / FRAME_MS));
  const out = new Uint8Array(frames * FRAME_BYTES);
  for (let i = 0; i < out.length; i++) {
    out[i] = pcm16SampleToMulaw(Math.round(sampleAt(i) * 32767));
  }
  return out;
}

/** Small seeded generator (mulberry32), so jitter is repeatable. */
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

/** Split contiguous audio into 160-byte frames, the size carriers send. */
export function splitFrames(audio: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  for (let offset = 0; offset < audio.length; offset += FRAME_BYTES) {
    frames.push(audio.subarray(offset, offset + FRAME_BYTES));
  }
  return frames;
}

export function concatAudio(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

export function generateSilenceMulaw(durationMs: number): Uint8Array {
  return render(durationMs, () => 0);
}

/** US ringback: 440 Hz + 480 Hz. */
export function generateRingbackMulaw(durationMs: number): Uint8Array {
  return render(durationMs, (i) => {
    const t = i / SAMPLE_RATE;
    return 0.15 * (Math.sin(TWO_PI * 440 * t) + Math.sin(TWO_PI * 480 * t));
  });
}

/** Answering machine beep: a steady 950 Hz tone. */
export function generateVoicemailBeepMulaw(durationMs: number): Uint8Array {
  return render(durationMs, (i) => 0.3 * Math.sin((TWO_PI * 950 * i) / SAMPLE_RATE));
}

const HOLD_CHORDS: readonly (readonly number[])[] = [
  [261.63, 329.63, 392.0],
  [220.0, 261.63, 329.63],
  [174.61, 220.0, 261.63],
  [196.0, 246.94, 293.66],
];

/**
 * Continuous hold music: a I-vi-IV-V pad with several harmonics per note, gentle 5 Hz vibrato,
 * and crossfaded chord changes, so there is never a silent gap.
 */
export function generateHoldMusicMulaw(durationMs: number): Uint8Array {
  const chordSeconds = 1.6;
  const fadeSeconds = 0.2;
  const harmonics = [1, 0.5, 0.3, 0.18, 0.1];

  const chordAt = (chord: readonly number[], t: number): number => {
    let value = 0;
    for (const note of chord) {
      // Integrated phase of a 5 Hz vibrato about 0.3 percent deep.
      const phase = TWO_PI * note * t + ((note * 0.003) / 5) * Math.sin(TWO_PI * 5 * t);
      for (let h = 0; h < harmonics.length; h++) {
        value += harmonics[h]! * Math.sin((h + 1) * phase);
      }
    }
    return value;
  };

  return render(durationMs, (i) => {
    const t = i / SAMPLE_RATE;
    const position = Math.floor(t / chordSeconds);
    const within = t - position * chordSeconds;
    const current = HOLD_CHORDS[position % HOLD_CHORDS.length]!;
    let value = chordAt(current, t);
    const untilNext = chordSeconds - within;
    if (untilNext < fadeSeconds) {
      const mix = 1 - untilNext / fadeSeconds;
      const next = HOLD_CHORDS[(position + 1) % HOLD_CHORDS.length]!;
      value = value * (1 - mix) + chordAt(next, t) * mix;
    }
    return 0.05 * value;
  });
}

/** First three formants in Hz of a handful of vowels. */
const VOWELS: readonly (readonly [number, number, number])[] = [
  [730, 1090, 2440],
  [270, 2290, 3010],
  [530, 1840, 2480],
  [570, 840, 2410],
  [300, 870, 2240],
];

/**
 * Speech-like audio: 4 Hz syllables of a voiced, formant-shaped harmonic series, with varying
 * pitch, loudness and vowel, and an 80 ms pause after every third syllable.
 */
export function generateSpeechBurstsMulaw(durationMs: number): Uint8Array {
  const random = seededRandom(0x5eec4);
  const syllableSamples = SAMPLE_RATE / 4;
  const pauseSamples = 0.08 * SAMPLE_RATE;
  const wordSamples = 3 * syllableSamples + pauseSamples;
  const totalSamples = Math.round(durationMs / FRAME_MS) * FRAME_BYTES;
  const syllableCount = 3 * (Math.floor(totalSamples / wordSamples) + 1);

  const syllables = Array.from({ length: syllableCount }, () => {
    const pitch = 105 + 45 * random();
    const formants = VOWELS[Math.floor(random() * VOWELS.length)]!;
    const amplitudes: number[] = [];
    let power = 0;
    for (let h = 1; h * pitch < 3600; h++) {
      let amplitude = 0;
      formants.forEach((formant, k) => {
        const distance = (h * pitch - formant) / (90 + 40 * k);
        amplitude += (1 - 0.25 * k) / (1 + distance * distance);
      });
      amplitudes.push(amplitude);
      power += (amplitude * amplitude) / 2;
    }
    const level = (0.09 + 0.08 * random()) / Math.sqrt(power);
    return { pitch, amplitudes, level };
  });

  return render(durationMs, (i) => {
    const word = Math.floor(i / wordSamples);
    const inWord = i - word * wordSamples;
    const syllableIndex = Math.floor(inWord / syllableSamples);
    if (syllableIndex >= 3) return 0;
    const syllable = syllables[word * 3 + syllableIndex]!;
    const local = inWord - syllableIndex * syllableSamples;
    const envelope = Math.sin((Math.PI * local) / syllableSamples) ** 2;
    const phase = (TWO_PI * syllable.pitch * local) / SAMPLE_RATE;
    let value = 0;
    for (let h = 0; h < syllable.amplitudes.length; h++) {
      value += syllable.amplitudes[h]! * Math.sin((h + 1) * phase);
    }
    return syllable.level * envelope * value;
  });
}
