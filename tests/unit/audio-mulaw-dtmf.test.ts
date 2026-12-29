import { describe, expect, it } from "vitest";
import {
  MULAW_TO_PCM16,
  base64ToBytes,
  bytesToBase64,
  computeRms,
  mulawToPcm16,
  mulawToWavBase64,
  mulawToWavBytes,
  pcm16SampleToMulaw,
  pcm16ToMulaw,
} from "../../src/audio/mulaw.js";
import { AudioRingBuffer } from "../../src/audio/ring-buffer.js";
import { generateDtmfMulaw, validateDtmfDigits } from "../../src/audio/dtmf.js";

/** Compute Goertzel power at a single target frequency for Int16 PCM samples. */
function goertzelPower(samples: Int16Array, targetHz: number, sampleRate: number): number {
  const omega = (2 * Math.PI * targetHz) / sampleRate;
  const coeff = 2 * Math.cos(omega);
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const s0 = samples[i]! / 32768 + coeff * s1 - s2;
    s2 = s1;
    s1 = s0;
  }
  return s1 * s1 + s2 * s2 - coeff * s1 * s2;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

describe("mu-law codec, base64, WAV packaging and RMS", () => {
  it("builds a valid 256-entry MULAW_TO_PCM16 lookup table", () => {
    expect(MULAW_TO_PCM16).toBeInstanceOf(Int16Array);
    expect(MULAW_TO_PCM16.length).toBe(256);

    // 0xff (+0) and 0x7f (-0) both decode to 0
    expect(MULAW_TO_PCM16[0xff]).toBe(0);
    expect(MULAW_TO_PCM16[0x7f]).toBe(0);

    // Sign symmetry: clearing bit 7 negates the decoded magnitude
    for (let low = 0; low < 127; low++) {
      expect(MULAW_TO_PCM16[low]).toBe(-MULAW_TO_PCM16[low | 0x80]!);
    }

    // Decoded magnitudes strictly decrease as code word increases from 0x80 to 0xff
    for (let code = 0x80; code < 0xff; code++) {
      expect(MULAW_TO_PCM16[code]!).toBeGreaterThan(MULAW_TO_PCM16[code + 1]!);
    }
    expect(MULAW_TO_PCM16[0x80]).toBe(32124);
    expect(MULAW_TO_PCM16[0x00]).toBe(-32124);
  });

  it("encodes individual PCM16 samples with clipping and exact table inversion", () => {
    expect(pcm16SampleToMulaw(0)).toBe(0xff);
    expect(pcm16SampleToMulaw(32767)).toBe(0x80);
    expect(pcm16SampleToMulaw(50000)).toBe(0x80);
    expect(pcm16SampleToMulaw(-32768)).toBe(0x00);
    expect(pcm16SampleToMulaw(-50000)).toBe(0x00);

    // Re-encoding every decoded table entry recovers the exact code word (except -0 -> +0)
    for (let code = 0; code < 256; code++) {
      const encoded = pcm16SampleToMulaw(MULAW_TO_PCM16[code]!);
      if (code === 0x7f) {
        expect(encoded).toBe(0xff);
      } else {
        expect(encoded).toBe(code);
      }
    }
  });

  it("round-trips PCM16 <-> mu-law within G.711 quantization error bounds", () => {
    const samples: number[] = [];
    for (let s = -32635; s <= 32635; s += 37) {
      samples.push(s);
    }
    samples.push(-32768, -10000, -500, -10, 0, 10, 500, 10000, 32767);
    const input = Int16Array.from(samples);

    const mulaw = pcm16ToMulaw(input);
    expect(mulaw.length).toBe(input.length);
    const decoded = mulawToPcm16(mulaw);
    expect(decoded.length).toBe(input.length);

    for (let i = 0; i < input.length; i++) {
      const orig = input[i]!;
      const clamped = Math.max(-32635, Math.min(32635, orig));
      const err = Math.abs(decoded[i]! - clamped);
      // G.711 mu-law step size scales with magnitude (max step is 1024 at top segment)
      const maxAllowedErr = Math.max(8, Math.ceil(Math.abs(clamped) * 0.035) + 8);
      expect(err).toBeLessThanOrEqual(maxAllowedErr);
    }
  });

  it("encodes and decodes base64 accurately including large 200KB+ buffers", () => {
    expect(bytesToBase64(new Uint8Array(0))).toBe("");
    expect(base64ToBytes("")).toEqual(new Uint8Array(0));

    const hello = new TextEncoder().encode("hello dialtone");
    const helloB64 = bytesToBase64(hello);
    expect(helloB64).toBe("aGVsbG8gZGlhbHRvbmU=");
    expect(base64ToBytes(helloB64)).toEqual(hello);

    // 256 KB buffer spans many 8 KB chunks without call stack overflow
    const large = new Uint8Array(256 * 1024);
    for (let i = 0; i < large.length; i++) {
      large[i] = (i * 31 + 7) & 0xff;
    }
    const largeB64 = bytesToBase64(large);
    const roundTripped = base64ToBytes(largeB64);
    expect(roundTripped.length).toBe(large.length);
    expect(roundTripped).toEqual(large);

    expect(() => base64ToBytes("!!!not-valid-base64!!!")).toThrow();
  });

  it("packages mu-law audio into valid 16-bit mono 8kHz WAV bytes and base64", () => {
    const mulaw = new Uint8Array([0xff, 0x80, 0x00, 0xaa, 0x55, 0xfe]);
    const wav = mulawToWavBytes(mulaw);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

    const expectedDataBytes = mulaw.length * 2;
    expect(wav.length).toBe(44 + expectedDataBytes);

    // RIFF header
    expect(readAscii(wav, 0, 4)).toBe("RIFF");
    expect(view.getUint32(4, true)).toBe(36 + expectedDataBytes);
    expect(readAscii(wav, 8, 4)).toBe("WAVE");

    // fmt chunk
    expect(readAscii(wav, 12, 4)).toBe("fmt ");
    expect(view.getUint32(16, true)).toBe(16); // PCM chunk size
    expect(view.getUint16(20, true)).toBe(1); // PCM format
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(8000); // sample rate
    expect(view.getUint32(28, true)).toBe(16000); // byte rate (8000 * 2)
    expect(view.getUint16(32, true)).toBe(2); // block align
    expect(view.getUint16(34, true)).toBe(16); // bits per sample

    // data chunk
    expect(readAscii(wav, 36, 4)).toBe("data");
    expect(view.getUint32(40, true)).toBe(expectedDataBytes);

    for (let i = 0; i < mulaw.length; i++) {
      expect(view.getInt16(44 + i * 2, true)).toBe(MULAW_TO_PCM16[mulaw[i]!]!);
    }

    // Custom sample rate
    const wav16k = mulawToWavBytes(mulaw, 16000);
    const view16k = new DataView(wav16k.buffer, wav16k.byteOffset, wav16k.byteLength);
    expect(view16k.getUint32(24, true)).toBe(16000);
    expect(view16k.getUint32(28, true)).toBe(32000);

    // Base64 helper matches bytes
    const wavB64 = mulawToWavBase64(mulaw);
    expect(base64ToBytes(wavB64)).toEqual(wav);
  });

  it("computes normalized RMS levels accurately", () => {
    expect(computeRms(new Int16Array(0))).toBe(0);
    expect(computeRms(new Int16Array([0, 0, 0, 0]))).toBe(0);
    expect(computeRms(new Int16Array([-32768, -32768]))).toBeCloseTo(1, 5);
    expect(computeRms(new Int16Array([16384, -16384, 16384, -16384]))).toBeCloseTo(0.5, 5);

    // Pure sine wave of amplitude 0.5 has RMS = 0.5 / sqrt(2)
    const sine = new Int16Array(800);
    for (let i = 0; i < sine.length; i++) {
      sine[i] = Math.round(16384 * Math.sin((2 * Math.PI * 1000 * i) / 8000));
    }
    expect(computeRms(sine)).toBeCloseTo(0.5 / Math.SQRT2, 3);
  });
});

describe("AudioRingBuffer", () => {
  it("rejects non-positive or non-integer capacities", () => {
    expect(() => new AudioRingBuffer(0)).toThrow(RangeError);
    expect(() => new AudioRingBuffer(-10)).toThrow(RangeError);
    expect(() => new AudioRingBuffer(4.5)).toThrow(RangeError);
    expect(() => new AudioRingBuffer(Number.NaN)).toThrow(RangeError);
  });

  it("stores chunks under capacity in chronological order", () => {
    const rb = new AudioRingBuffer(8);
    expect(rb.length).toBe(0);
    expect(rb.snapshot()).toEqual(new Uint8Array(0));

    rb.push(new Uint8Array([1, 2, 3]));
    rb.push(new Uint8Array([4, 5]));
    expect(rb.length).toBe(5);
    expect(rb.snapshot()).toEqual(new Uint8Array([1, 2, 3, 4, 5]));

    // Mutating the snapshot does not affect internal storage
    const snap = rb.snapshot();
    snap[0] = 99;
    expect(rb.snapshot()).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
  });

  it("wraps around cleanly and keeps the most recent bytes in exact order", () => {
    const rb = new AudioRingBuffer(6);
    rb.push(new Uint8Array([1, 2, 3, 4]));
    rb.push(new Uint8Array([5, 6]));
    expect(rb.length).toBe(6);
    expect(rb.snapshot()).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6]));

    rb.push(new Uint8Array([7, 8]));
    expect(rb.length).toBe(6);
    expect(rb.snapshot()).toEqual(new Uint8Array([3, 4, 5, 6, 7, 8]));

    rb.push(new Uint8Array([9, 10, 11, 12, 13]));
    expect(rb.length).toBe(6);
    expect(rb.snapshot()).toEqual(new Uint8Array([8, 9, 10, 11, 12, 13]));
  });

  it("handles chunks larger than capacity and preserves subsequent pushes", () => {
    const rb = new AudioRingBuffer(4);
    rb.push(new Uint8Array([10, 20]));
    rb.push(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
    expect(rb.length).toBe(4);
    expect(rb.snapshot()).toEqual(new Uint8Array([4, 5, 6, 7]));

    rb.push(new Uint8Array([8, 9]));
    expect(rb.length).toBe(4);
    expect(rb.snapshot()).toEqual(new Uint8Array([6, 7, 8, 9]));
  });

  it("clears stored state completely", () => {
    const rb = new AudioRingBuffer(5);
    rb.push(new Uint8Array([1, 2, 3, 4, 5, 6, 7]));
    expect(rb.length).toBe(5);

    rb.clear();
    expect(rb.length).toBe(0);
    expect(rb.snapshot()).toEqual(new Uint8Array(0));

    rb.push(new Uint8Array([42, 43]));
    expect(rb.length).toBe(2);
    expect(rb.snapshot()).toEqual(new Uint8Array([42, 43]));
  });
});

describe("DTMF validation and in-band tone generation", () => {
  it("validates, trims, uppercases a-d, and preserves w/W", () => {
    expect(validateDtmfDigits("0123456789*#ABCD")).toBe("0123456789*#ABCD");
    expect(validateDtmfDigits("  12ab#cdwW*  ")).toBe("12AB#CDwW*");
    expect(validateDtmfDigits("w")).toBe("w");
    expect(validateDtmfDigits("W")).toBe("W");
    expect(validateDtmfDigits("1".repeat(64))).toBe("1".repeat(64));
  });

  it("rejects empty, invalid, or overly long DTMF strings", () => {
    expect(() => validateDtmfDigits("")).toThrow(/required/i);
    expect(() => validateDtmfDigits("   ")).toThrow(/required/i);
    expect(() => validateDtmfDigits("123E")).toThrow(/invalid dtmf character/i);
    expect(() => validateDtmfDigits("12-34")).toThrow(/invalid dtmf character/i);
    expect(() => validateDtmfDigits("+1415")).toThrow(/invalid dtmf character/i);
    expect(() => validateDtmfDigits("1".repeat(65))).toThrow(/too long/i);
  });

  it("generates exact sample lengths for tones, gaps, w pauses, and W pauses", () => {
    // Defaults at 8000 Hz: tone=160ms (1280), gap=80ms (640), w=500ms (4000), W=1000ms (8000)
    const audio = generateDtmfMulaw("5w#W");
    const expectedSamples = (1280 + 640) + 4000 + (1280 + 640) + 8000;
    expect(audio.length).toBe(expectedSamples);

    // Gap after "5" (samples 1280..1919) and "w" pause (samples 1920..5919) are mu-law silence (0xff)
    for (let i = 1280; i < 1280 + 640 + 4000; i++) {
      expect(audio[i]).toBe(0xff);
    }
    // Gap after "#" and "W" pause are also mu-law silence
    const secondToneEnd = 1280 + 640 + 4000 + 1280;
    for (let i = secondToneEnd; i < audio.length; i++) {
      expect(audio[i]).toBe(0xff);
    }

    // Custom timing options
    const custom = generateDtmfMulaw("1wW", {
      sampleRate: 8000,
      toneMs: 100,
      gapMs: 50,
      pauseMs: 250,
      longPauseMs: 500,
    });
    expect(custom.length).toBe((800 + 400) + 2000 + 4000);
  });

  it("verifies Goertzel spectral peaks for digit 5 (770 + 1336 Hz) and # (941 + 1477 Hz)", () => {
    const sampleRate = 8000;
    const rowFreqs = [697, 770, 852, 941];
    const colFreqs = [1209, 1336, 1477, 1633];

    const verifyDigitFrequencies = (digit: string, expectedRow: number, expectedCol: number) => {
      const mulaw = generateDtmfMulaw(digit, { sampleRate, toneMs: 160, gapMs: 80 });
      // Extract only the active tone portion (first 1280 samples)
      const pcm = mulawToPcm16(mulaw.subarray(0, 1280));

      const rowPowers = rowFreqs.map((f) => ({ f, power: goertzelPower(pcm, f, sampleRate) }));
      const colPowers = colFreqs.map((f) => ({ f, power: goertzelPower(pcm, f, sampleRate) }));

      rowPowers.sort((a, b) => b.power - a.power);
      colPowers.sort((a, b) => b.power - a.power);

      expect(rowPowers[0]!.f).toBe(expectedRow);
      expect(colPowers[0]!.f).toBe(expectedCol);

      // Peak frequency must dominate the runner-up by at least 20x in power
      expect(rowPowers[0]!.power).toBeGreaterThan(rowPowers[1]!.power * 20);
      expect(colPowers[0]!.power).toBeGreaterThan(colPowers[1]!.power * 20);
    };

    verifyDigitFrequencies("5", 770, 1336);
    verifyDigitFrequencies("#", 941, 1477);
    verifyDigitFrequencies("1", 697, 1209);
    verifyDigitFrequencies("d", 941, 1633);
  });
});
