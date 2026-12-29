/**
 * ITU-T G.711 mu-law codec, base64 helpers and WAV packaging.
 * Uses only Web Standard APIs so it runs unchanged in Cloudflare Workers and Node.js.
 */

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;
const WAV_HEADER_BYTES = 44;
const BASE64_CHUNK_BYTES = 0x2000;

function decodeMulawByte(byte: number): number {
  const inverted = ~byte & 0xff;
  const exponent = (inverted >> 4) & 0x07;
  const mantissa = inverted & 0x0f;
  const magnitude = (((mantissa << 3) + MULAW_BIAS) << exponent) - MULAW_BIAS;
  return (inverted & 0x80) !== 0 ? 0 - magnitude : magnitude;
}

/** Decoded Int16 sample for each of the 256 mu-law code words. */
export const MULAW_TO_PCM16: Int16Array = Int16Array.from({ length: 256 }, (_, byte) =>
  decodeMulawByte(byte)
);

/** Segment number (0-7) indexed by bits 7-14 of the biased magnitude. */
const SEGMENT_TABLE: Uint8Array = Uint8Array.from({ length: 256 }, (_, i) =>
  i === 0 ? 0 : 31 - Math.clz32(i)
);

/** Encode one Int16 sample as a mu-law byte. Out-of-range input is clipped. */
export function pcm16SampleToMulaw(sample: number): number {
  let magnitude = sample | 0;
  let sign = 0;
  if (magnitude < 0) {
    magnitude = -magnitude;
    sign = 0x80;
  }
  if (magnitude > MULAW_CLIP) magnitude = MULAW_CLIP;
  magnitude += MULAW_BIAS;
  const exponent = SEGMENT_TABLE[magnitude >> 7]!;
  const mantissa = (magnitude >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function mulawToPcm16(mulaw: Uint8Array): Int16Array {
  const out = new Int16Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i++) {
    out[i] = MULAW_TO_PCM16[mulaw[i]!]!;
  }
  return out;
}

export function pcm16ToMulaw(pcm16: Int16Array): Uint8Array {
  const out = new Uint8Array(pcm16.length);
  for (let i = 0; i < pcm16.length; i++) {
    out[i] = pcm16SampleToMulaw(pcm16[i]!);
  }
  return out;
}

/** Base64 encode bytes in bounded chunks, so large buffers cannot overflow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
    const chunk = bytes.subarray(i, i + BASE64_CHUNK_BYTES);
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
}

/** Decode standard base64. Throws if the input is not valid base64. */
export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

/** Decode mu-law audio into a complete 16-bit mono PCM WAV file. */
export function mulawToWavBytes(mulaw: Uint8Array, sampleRate = 8000): Uint8Array {
  const dataBytes = mulaw.length * 2;
  const out = new Uint8Array(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(out.buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < mulaw.length; i++) {
    view.setInt16(WAV_HEADER_BYTES + i * 2, MULAW_TO_PCM16[mulaw[i]!]!, true);
  }
  return out;
}

export function mulawToWavBase64(mulaw: Uint8Array, sampleRate = 8000): string {
  return bytesToBase64(mulawToWavBytes(mulaw, sampleRate));
}

/** Root mean square level normalized to [0, 1], where 1 is digital full scale. */
export function computeRms(pcm16: Int16Array): number {
  if (pcm16.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < pcm16.length; i++) {
    const sample = pcm16[i]!;
    sum += sample * sample;
  }
  return Math.sqrt(sum / pcm16.length) / 32768;
}
