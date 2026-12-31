// Pure browser PCM16 WAV encoder: nemo-speech accepts WAV/FLAC/MP3 and rejects MediaRecorder WebM/MP4.
const TARGET_RATE = 16_000;
const WAV_HEADER_BYTES = 44;
const WAV_TYPES = new Set(['audio/wav', 'audio/x-wav', 'audio/wave']);

function writeAscii(view: DataView, offset: number, text: string) {
  for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
}

function resampleLinear(samples: Float32Array, sourceRate: number): Float32Array {
  if (!samples.length || sourceRate === TARGET_RATE) return samples;
  const outLen = Math.max(1, Math.round((samples.length * TARGET_RATE) / sourceRate));
  const out = new Float32Array(outLen);
  const ratio = sourceRate / TARGET_RATE;
  const last = samples.length - 1;
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[Math.min(idx + 1, last)] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/** Encodes mono floating-point audio samples to a 16 kHz mono 16-bit signed LE PCM WAV blob. */
export function encodeWav16kMono(samples: Float32Array, sampleRate: number): Blob {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError('invalid sample rate');
  const pcm = resampleLinear(samples, sampleRate);
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(WAV_HEADER_BYTES + dataBytes);
  const view = new DataView(buf);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_RATE, true);
  view.setUint32(28, TARGET_RATE * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataBytes, true);

  for (let i = 0; i < pcm.length; i++) {
    const raw = pcm[i]!;
    const clamped = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    view.setInt16(WAV_HEADER_BYTES + i * 2, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
  }
  return new Blob([buf], { type: 'audio/wav' });
}

function mixToMono(decoded: AudioBuffer): Float32Array {
  if (decoded.numberOfChannels <= 1) return decoded.getChannelData(0);
  const mono = new Float32Array(decoded.length);
  for (let ch = 0; ch < decoded.numberOfChannels; ch++) {
    const data = decoded.getChannelData(ch);
    for (let i = 0; i < decoded.length; i++) mono[i]! += data[i]!;
  }
  for (let i = 0; i < decoded.length; i++) mono[i]! /= decoded.numberOfChannels;
  return mono;
}

/** Decodes a browser MediaRecorder blob via Web Audio and re-encodes it as 16 kHz mono PCM16 WAV. */
export async function blobToWav16kMono(blob: Blob): Promise<Blob> {
  const baseType = blob.type.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (WAV_TYPES.has(baseType) && blob.size > WAV_HEADER_BYTES) return blob;
  const Ctor = globalThis.AudioContext ?? (globalThis as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) throw new Error('Audio decoding is not supported in this browser.');
  const ctx = new Ctor();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    return encodeWav16kMono(mixToMono(decoded), decoded.sampleRate);
  } finally {
    await ctx.close().catch(() => {});
  }
}
