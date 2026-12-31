import { afterEach, expect, test, vi } from 'vitest';
import { blobToWav16kMono, encodeWav16kMono } from './audio.ts';

function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(view.getUint8(offset + i));
  return out;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test('encodeWav16kMono writes a valid 44-byte RIFF/WAVE 16 kHz mono PCM16 header and clamps samples', async () => {
  const samples = new Float32Array([0, 0.5, -0.5, 1, -1, 2.5, -3.2, Number.NaN]);
  const wav = encodeWav16kMono(samples, 16_000);
  expect(wav.type).toBe('audio/wav');
  const buf = await wav.arrayBuffer();
  expect(buf.byteLength).toBe(44 + samples.length * 2);

  const view = new DataView(buf);
  expect(readAscii(view, 0, 4)).toBe('RIFF');
  expect(view.getUint32(4, true)).toBe(36 + samples.length * 2);
  expect(readAscii(view, 8, 4)).toBe('WAVE');
  expect(readAscii(view, 12, 4)).toBe('fmt ');
  expect(view.getUint32(16, true)).toBe(16);
  expect(view.getUint16(20, true)).toBe(1); // PCM
  expect(view.getUint16(22, true)).toBe(1); // mono
  expect(view.getUint32(24, true)).toBe(16_000); // sample rate
  expect(view.getUint32(28, true)).toBe(32_000); // byte rate
  expect(view.getUint16(32, true)).toBe(2); // block align
  expect(view.getUint16(34, true)).toBe(16); // bits per sample
  expect(readAscii(view, 36, 4)).toBe('data');
  expect(view.getUint32(40, true)).toBe(samples.length * 2);

  const pcm = Array.from({ length: samples.length }, (_, i) => view.getInt16(44 + i * 2, true));
  expect(pcm[0]).toBe(0);
  expect(pcm[1]).toBe(16384);
  expect(pcm[2]).toBe(-16384);
  expect(pcm[3]).toBe(32767);
  expect(pcm[4]).toBe(-32768);
  expect(pcm[5]).toBe(32767); // clamped +2.5
  expect(pcm[6]).toBe(-32768); // clamped -3.2
  expect(pcm[7]).toBe(0); // NaN -> 0
});

test('encodeWav16kMono resamples 48 kHz input down to 16 kHz', async () => {
  // 480 samples at 48 kHz = 10 ms -> 160 samples at 16 kHz
  const src = new Float32Array(480);
  for (let i = 0; i < src.length; i++) src[i] = i / (src.length - 1);
  const wav = encodeWav16kMono(src, 48_000);
  const buf = await wav.arrayBuffer();
  const view = new DataView(buf);
  expect(view.getUint32(24, true)).toBe(16_000);
  expect(view.getUint32(40, true)).toBe(160 * 2);
  expect(view.getInt16(44, true)).toBe(0);
  expect(view.getInt16(44 + 159 * 2, true)).toBeGreaterThan(32_000);
});

test('encodeWav16kMono handles empty samples cleanly', async () => {
  const wav = encodeWav16kMono(new Float32Array(0), 16_000);
  const buf = await wav.arrayBuffer();
  const view = new DataView(buf);
  expect(buf.byteLength).toBe(44);
  expect(view.getUint32(40, true)).toBe(0);
});

test('blobToWav16kMono returns pre-encoded WAV blobs directly without AudioContext', async () => {
  const wav = encodeWav16kMono(new Float32Array([0.1, -0.1, 0.2]), 16_000);
  const spy = vi.fn();
  vi.stubGlobal('AudioContext', spy);
  const out = await blobToWav16kMono(wav);
  expect(out).toBe(wav);
  expect(spy).not.toHaveBeenCalled();
});

test('blobToWav16kMono decodes non-WAV blobs via AudioContext, mixes stereo to mono, and always closes AudioContext', async () => {
  const close = vi.fn(async () => {});
  const decodeAudioData = vi.fn(async () => ({
    sampleRate: 48_000,
    length: 6,
    numberOfChannels: 2,
    getChannelData: (ch: number) => (ch === 0 ? new Float32Array([1, 1, 1, 1, 1, 1]) : new Float32Array([0, 0, 0, 0, 0, 0])),
  }));
  class FakeAudioContext {
    decodeAudioData = decodeAudioData;
    close = close;
  }
  vi.stubGlobal('AudioContext', FakeAudioContext);

  const webm = new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'audio/webm;codecs=opus' });
  const wav = await blobToWav16kMono(webm);
  expect(wav.type).toBe('audio/wav');
  expect(decodeAudioData).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();

  const view = new DataView(await wav.arrayBuffer());
  expect(view.getUint32(24, true)).toBe(16_000);
  expect(view.getUint32(40, true)).toBe(2 * 2); // 6 @ 48kHz -> 2 @ 16kHz
  // Average of 1.0 and 0.0 is 0.5 -> ~16384
  expect(view.getInt16(44, true)).toBe(16384);

  // Also closes AudioContext if decodeAudioData rejects.
  close.mockClear();
  decodeAudioData.mockRejectedValueOnce(new Error('decode failed'));
  await expect(blobToWav16kMono(webm)).rejects.toThrow('decode failed');
  expect(close).toHaveBeenCalledOnce();
});
