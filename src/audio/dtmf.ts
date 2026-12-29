import { pcm16SampleToMulaw } from "./mulaw.js";

const MAX_DTMF_LENGTH = 64;
const MULAW_SILENCE = 0xff;
const FADE_MS = 5;

/** ITU-T Q.23 row and column frequencies in Hz. */
const DTMF_FREQUENCIES: Readonly<Record<string, readonly [number, number]>> = {
  "1": [697, 1209],
  "2": [697, 1336],
  "3": [697, 1477],
  A: [697, 1633],
  "4": [770, 1209],
  "5": [770, 1336],
  "6": [770, 1477],
  B: [770, 1633],
  "7": [852, 1209],
  "8": [852, 1336],
  "9": [852, 1477],
  C: [852, 1633],
  "*": [941, 1209],
  "0": [941, 1336],
  "#": [941, 1477],
  D: [941, 1633],
};

export interface DtmfOptions {
  sampleRate?: number;
  /** Duration of each tone. */
  toneMs?: number;
  /** Silence emitted after every tone, including the last one. */
  gapMs?: number;
  /** Duration of a `w` pause. */
  pauseMs?: number;
  /** Duration of a `W` pause. */
  longPauseMs?: number;
  /** Peak amplitude of each of the two tones, clamped to [0, 0.5] so the sum cannot clip. */
  amplitude?: number;
}

/**
 * Validate a DTMF string and return it normalized: surrounding whitespace removed and
 * A-D uppercased. The case of `w` (500 ms) and `W` (1000 ms) is preserved.
 */
export function validateDtmfDigits(raw: string): string {
  const digits = raw.trim();
  if (digits.length === 0) {
    throw new Error("DTMF digits are required. Use 0-9, *, #, A-D, w (500 ms pause) or W (1 s pause).");
  }
  if (digits.length > MAX_DTMF_LENGTH) {
    throw new Error(`DTMF string is too long (${digits.length} characters, maximum ${MAX_DTMF_LENGTH}).`);
  }
  const invalid = /[^0-9*#A-Da-dwW]/u.exec(digits);
  if (invalid) {
    throw new Error(
      `Invalid DTMF character "${invalid[0]}" at position ${invalid.index + 1}. ` +
        "Use 0-9, *, #, A-D, w (500 ms pause) or W (1 s pause)."
    );
  }
  return digits.replace(/[a-d]/g, (letter) => letter.toUpperCase());
}

/** Render DTMF digits as in-band dual tones encoded to G.711 mu-law. */
export function generateDtmfMulaw(digits: string, options: DtmfOptions = {}): Uint8Array {
  const normalized = validateDtmfDigits(digits);
  const sampleRate = options.sampleRate ?? 8000;
  const toSamples = (ms: number): number => Math.max(0, Math.round((ms * sampleRate) / 1000));
  const toneSamples = toSamples(options.toneMs ?? 160);
  const gapSamples = toSamples(options.gapMs ?? 80);
  const pauseSamples = toSamples(options.pauseMs ?? 500);
  const longPauseSamples = toSamples(options.longPauseMs ?? 1000);
  const peak = Math.max(0, Math.min(0.5, options.amplitude ?? 0.35)) * 32767;
  const fadeSamples = Math.min(toSamples(FADE_MS), toneSamples >> 1);

  let totalSamples = 0;
  for (const digit of normalized) {
    if (digit === "w") totalSamples += pauseSamples;
    else if (digit === "W") totalSamples += longPauseSamples;
    else totalSamples += toneSamples + gapSamples;
  }

  const out = new Uint8Array(totalSamples).fill(MULAW_SILENCE);
  let offset = 0;
  for (const digit of normalized) {
    if (digit === "w") {
      offset += pauseSamples;
      continue;
    }
    if (digit === "W") {
      offset += longPauseSamples;
      continue;
    }
    const [low, high] = DTMF_FREQUENCIES[digit]!;
    const lowStep = (2 * Math.PI * low) / sampleRate;
    const highStep = (2 * Math.PI * high) / sampleRate;
    for (let i = 0; i < toneSamples; i++) {
      const edgeDistance = Math.min(i, toneSamples - 1 - i);
      const gain =
        edgeDistance < fadeSamples ? 0.5 - 0.5 * Math.cos((Math.PI * edgeDistance) / fadeSamples) : 1;
      const sample = peak * gain * (Math.sin(lowStep * i) + Math.sin(highStep * i));
      out[offset + i] = pcm16SampleToMulaw(Math.round(sample));
    }
    offset += toneSamples + gapSamples;
  }
  return out;
}
