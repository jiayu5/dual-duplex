/**
 * Pure TypeScript PCM16 (signed 16-bit little-endian mono) utilities.
 * Used by the gateway to transparently bridge sample-rate differences
 * across realtime model adapters (e.g., 16kHz <-> 24kHz) without restarting
 * the browser AudioWorklet when hot-switching models.
 */

export const CLIENT_UPLINK_SAMPLE_RATE = 16000;
export const CLIENT_DOWNLINK_SAMPLE_RATE = 24000;

/**
 * Linearly resamples mono 16-bit signed little-endian PCM audio.
 * Returns the original buffer directly when rates match.
 */
export function resamplePcm16(
  input: Buffer,
  fromRate: number,
  toRate: number,
): Buffer {
  if (fromRate === toRate || input.length < 2) {
    return input;
  }

  const inputSamples = Math.floor(input.length / 2);
  if (inputSamples === 0) {
    return Buffer.alloc(0);
  }

  const ratio = fromRate / toRate;
  const outputSamples = Math.max(1, Math.round(inputSamples / ratio));
  const output = Buffer.allocUnsafe(outputSamples * 2);

  for (let i = 0; i < outputSamples; i++) {
    const srcPos = i * ratio;
    const idx0 = Math.floor(srcPos);
    const idx1 = Math.min(idx0 + 1, inputSamples - 1);
    const frac = srcPos - idx0;

    const s0 = input.readInt16LE(idx0 * 2);
    const s1 = input.readInt16LE(idx1 * 2);
    const sample = Math.round(s0 + (s1 - s0) * frac);
    const clamped = Math.max(-32768, Math.min(32767, sample));
    output.writeInt16LE(clamped, i * 2);
  }

  return output;
}

/**
 * Calculates normalized RMS energy [0..1] of a PCM16 buffer.
 */
export function computePcm16Rms(input: Buffer): number {
  const samples = Math.floor(input.length / 2);
  if (samples === 0) return 0;

  let sumSq = 0;
  for (let i = 0; i < samples; i++) {
    const normalized = input.readInt16LE(i * 2) / 32768;
    sumSq += normalized * normalized;
  }
  return Math.sqrt(sumSq / samples);
}

/**
 * Generates a short sine tone in PCM16 mono for local mock audio feedback.
 */
export function generateSinePcm16(
  frequencyHz: number,
  durationMs: number,
  sampleRate: number,
  amplitude = 0.18,
): Buffer {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  const buf = Buffer.allocUnsafe(numSamples * 2);
  const fadeSamples = Math.min(Math.floor(sampleRate * 0.015), Math.floor(numSamples / 4));

  for (let i = 0; i < numSamples; i++) {
    let env = 1;
    if (i < fadeSamples) {
      env = i / fadeSamples;
    } else if (i > numSamples - fadeSamples) {
      env = (numSamples - i) / fadeSamples;
    }
    const val = Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate) * amplitude * env;
    const clamped = Math.max(-32768, Math.min(32767, Math.round(val * 32767)));
    buf.writeInt16LE(clamped, i * 2);
  }
  return buf;
}
