// Low-latency remote system audio engine for WANG Control:
// - Decodes native AAC-LC (128kbps ~16 KB/s) via Electron/Chromium WebCodecs AudioDecoder
//   (Apple AudioToolbox on macOS, Windows Media Foundation on Windows)
// - Also natively decodes IMA-ADPCM 4:1 and PCM16 fallbacks
// - Plays via an isolated AudioWorkletProcessor ring buffer with adaptive jitter buffering,
//   drift clamping (zero growing latency), and micro fade-out anti-pop smoothing.

import { AudioCodec, AudioFramePacket } from './protocol';

export type AACDecodeMode = 'raw' | 'adts' | null;

// AudioSpecificConfig for AAC-LC (objectType=2), 48000 Hz (index=3), Stereo (channels=2):
// bits: 00010 0011 0010 000 -> 0x11 0x90
const AAC_LC_48K_STEREO_DESC = new Uint8Array([0x11, 0x90]);

const IMA_INDEX_TABLE = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8];
const IMA_STEP_TABLE = [
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45,
  50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963,
  1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487,
  12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767,
];

const WORKLET_PROCESSOR_CODE = `
class WangAudioJitterProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 24000; // 500ms @ 48kHz
    this.ringL = new Float32Array(this.cap);
    this.ringR = new Float32Array(this.cap);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
    this.targetSamples = 2160; // ~45ms default LAN playout buffer
    this.maxSamples = 7200;    // ~150ms drift cap
    this.primed = false;
    this.lastL = 0;
    this.lastR = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg) return;
      if (msg.type === 'config') {
        if (typeof msg.targetSamples === 'number') {
          this.targetSamples = Math.max(1024, Math.min(12000, msg.targetSamples | 0));
          this.maxSamples = Math.min(this.cap - 2048, this.targetSamples + 4800);
        }
        return;
      }
      if (msg.type === 'clear') {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.count = 0;
        this.primed = false;
        this.lastL = 0;
        this.lastR = 0;
        return;
      }
      if (msg.type === 'pcm' && msg.l && msg.r) {
        const l = msg.l;
        const r = msg.r;
        const n = Math.min(l.length, r.length);
        if (n <= 0) return;
        // Drop oldest samples if buffer overflows capacity
        if (this.count + n > this.cap) {
          const drop = this.count + n - this.cap;
          this.readIdx = (this.readIdx + drop) % this.cap;
          this.count = Math.max(0, this.count - drop);
        }
        for (let i = 0; i < n; i++) {
          this.ringL[this.writeIdx] = l[i];
          this.ringR[this.writeIdx] = r[i];
          this.writeIdx = (this.writeIdx + 1) % this.cap;
        }
        this.count += n;
        // Clamp growing network burst lag back to targetSamples so lip-sync stays tight
        if (this.primed && this.count > this.maxSamples) {
          const skip = this.count - this.targetSamples;
          this.readIdx = (this.readIdx + skip) % this.cap;
          this.count -= skip;
        }
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const outL = out[0];
    const outR = out.length > 1 ? out[1] : out[0];
    const frames = outL.length;

    if (!this.primed) {
      if (this.count >= this.targetSamples) {
        this.primed = true;
      } else {
        // Smooth decay to zero (eliminates any DC click while waiting)
        for (let i = 0; i < frames; i++) {
          this.lastL *= 0.92;
          this.lastR *= 0.92;
          outL[i] = this.lastL;
          outR[i] = this.lastR;
        }
        return true;
      }
    }

    if (this.count < frames) {
      // Output whatever remains, then micro fade-out to silence and re-prime cleanly
      let i = 0;
      for (; i < this.count; i++) {
        const sL = this.ringL[this.readIdx];
        const sR = this.ringR[this.readIdx];
        this.readIdx = (this.readIdx + 1) % this.cap;
        outL[i] = sL;
        outR[i] = sR;
        this.lastL = sL;
        this.lastR = sR;
      }
      this.count = 0;
      this.primed = false;
      for (; i < frames; i++) {
        this.lastL *= 0.88;
        this.lastR *= 0.88;
        outL[i] = this.lastL;
        outR[i] = this.lastR;
      }
      return true;
    }

    for (let i = 0; i < frames; i++) {
      const sL = this.ringL[this.readIdx];
      const sR = this.ringR[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.cap;
      outL[i] = sL;
      outR[i] = sR;
    }
    this.count -= frames;
    this.lastL = outL[frames - 1];
    this.lastR = outR[frames - 1];
    return true;
  }
}

registerProcessor('wang-audio-jitter-processor', WangAudioJitterProcessor);
`;

let aacProbePromise: Promise<AACDecodeMode> | null = null;

async function probeWebCodecsAAC(): Promise<AACDecodeMode> {
  if (typeof AudioDecoder === 'undefined' || typeof EncodedAudioChunk === 'undefined') {
    return null;
  }
  try {
    const rawRes = await AudioDecoder.isConfigSupported({
      codec: 'mp4a.40.2',
      sampleRate: 48000,
      numberOfChannels: 2,
      description: AAC_LC_48K_STEREO_DESC,
    });
    if (rawRes?.supported) return 'raw';
  } catch {
    // try ADTS mode next
  }
  try {
    const adtsRes = await AudioDecoder.isConfigSupported({
      codec: 'mp4a.40.2',
      sampleRate: 48000,
      numberOfChannels: 2,
    });
    if (adtsRes?.supported) return 'adts';
  } catch {
    // unsupported
  }
  return null;
}

function wrapRawAACWithADTS(raw: Uint8Array, sampleRate: number, channels: number): Uint8Array {
  // Sampling frequency index: 48000 -> 3, 44100 -> 4
  const srIdx = sampleRate === 44100 ? 4 : 3;
  const chCfg = Math.max(1, Math.min(7, channels || 2));
  const fullLen = raw.byteLength + 7;
  const out = new Uint8Array(fullLen);
  out[0] = 0xff;
  out[1] = 0xf1; // MPEG-4, Layer 0, no CRC
  out[2] = (1 << 6) | (srIdx << 2) | ((chCfg >> 2) & 0x01); // profile=AAC-LC(2-1=1)
  out[3] = ((chCfg & 0x03) << 6) | ((fullLen >> 11) & 0x03);
  out[4] = (fullLen >> 3) & 0xff;
  out[5] = ((fullLen & 0x07) << 5) | 0x1f;
  out[6] = 0xfc;
  out.set(raw, 7);
  return out;
}

function decodeIMAADPCMBlockToPlanar(block: Uint8Array): { l: Float32Array; r: Float32Array } | null {
  if (block.byteLength < 8) return null;
  const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
  const numSamples = 1 + (block.byteLength - 8);
  const l = new Float32Array(numSamples);
  const r = new Float32Array(numSamples);

  let predL = view.getInt16(0, true);
  let idxL = Math.min(88, block[2]);
  let predR = view.getInt16(4, true);
  let idxR = Math.min(88, block[6]);

  l[0] = predL / 32768;
  r[0] = predR / 32768;

  for (let i = 1; i < numSamples; i++) {
    const packed = block[8 + (i - 1)];

    // Left channel (low nibble)
    {
      const code = packed & 0x0f;
      const step = IMA_STEP_TABLE[idxL];
      let delta = step >> 3;
      if (code & 4) delta += step;
      if (code & 2) delta += step >> 1;
      if (code & 1) delta += step >> 2;
      predL = code & 8 ? predL - delta : predL + delta;
      if (predL > 32767) predL = 32767;
      else if (predL < -32768) predL = -32768;
      idxL += IMA_INDEX_TABLE[code];
      if (idxL < 0) idxL = 0;
      else if (idxL > 88) idxL = 88;
      l[i] = predL / 32768;
    }

    // Right channel (high nibble)
    {
      const code = (packed >> 4) & 0x0f;
      const step = IMA_STEP_TABLE[idxR];
      let delta = step >> 3;
      if (code & 4) delta += step;
      if (code & 2) delta += step >> 1;
      if (code & 1) delta += step >> 2;
      predR = code & 8 ? predR - delta : predR + delta;
      if (predR > 32767) predR = 32767;
      else if (predR < -32768) predR = -32768;
      idxR += IMA_INDEX_TABLE[code];
      if (idxR < 0) idxR = 0;
      else if (idxR > 88) idxR = 88;
      r[i] = predR / 32768;
    }
  }
  return { l, r };
}

function decodePCM16ToPlanar(raw: Uint8Array, channels: number): { l: Float32Array; r: Float32Array } | null {
  const ch = Math.max(1, channels || 2);
  const frameBytes = ch * 2;
  const numSamples = Math.floor(raw.byteLength / frameBytes);
  if (numSamples <= 0) return null;
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  const l = new Float32Array(numSamples);
  const r = new Float32Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    const off = i * frameBytes;
    const sL = view.getInt16(off, true) / 32768;
    const sR = ch >= 2 ? view.getInt16(off + 2, true) / 32768 : sL;
    l[i] = sL;
    r[i] = sR;
  }
  return { l, r };
}

function extractPlanarFromAudioData(data: AudioData): { l: Float32Array; r: Float32Array } | null {
  const frames = data.numberOfFrames;
  const ch = data.numberOfChannels;
  if (frames <= 0 || ch <= 0) return null;
  const fmt = data.format;

  if (fmt === 'f32-planar') {
    const l = new Float32Array(frames);
    const r = new Float32Array(frames);
    data.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
    if (ch >= 2) {
      data.copyTo(r, { planeIndex: 1, format: 'f32-planar' });
    } else {
      r.set(l);
    }
    return { l, r };
  }

  if (fmt === 'f32') {
    const interleaved = new Float32Array(frames * ch);
    data.copyTo(interleaved, { planeIndex: 0, format: 'f32' });
    const l = new Float32Array(frames);
    const r = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      l[i] = interleaved[i * ch];
      r[i] = ch >= 2 ? interleaved[i * ch + 1] : interleaved[i * ch];
    }
    return { l, r };
  }

  if (fmt === 's16-planar') {
    const rawL = new Int16Array(frames);
    const rawR = new Int16Array(frames);
    data.copyTo(rawL, { planeIndex: 0, format: 's16-planar' });
    if (ch >= 2) {
      data.copyTo(rawR, { planeIndex: 1, format: 's16-planar' });
    } else {
      rawR.set(rawL);
    }
    const l = new Float32Array(frames);
    const r = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
      l[i] = rawL[i] / 32768;
      r[i] = rawR[i] / 32768;
    }
    return { l, r };
  }

  // Generic interleaved s16 / fallback via f32-planar conversion supported by Chromium WebCodecs
  const l = new Float32Array(frames);
  const r = new Float32Array(frames);
  try {
    data.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
    if (ch >= 2) {
      data.copyTo(r, { planeIndex: 1, format: 'f32-planar' });
    } else {
      r.set(l);
    }
    return { l, r };
  } catch {
    const raw = new Int16Array(frames * ch);
    data.copyTo(raw, { planeIndex: 0 });
    for (let i = 0; i < frames; i++) {
      l[i] = raw[i * ch] / 32768;
      r[i] = ch >= 2 ? raw[i * ch + 1] / 32768 : l[i];
    }
    return { l, r };
  }
}

export class RemoteAudioPlayer {
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private gainNode: GainNode | null = null;
  private useScheduledFallback = false;
  private nextScheduledTime = 0;
  private decoder: AudioDecoder | null = null;
  private aacMode: AACDecodeMode = null;
  private triedAdtsFallback = false;
  private decoderConfigKey = '';
  private volume = 1.0;
  private muted = false;
  private targetMs = 45;
  private startingPromise: Promise<void> | null = null;
  private disposed = false;
  private aacErrorCount = 0;
  private lastCodecSeen: number | null = null;

  public static probeAACMode(): Promise<AACDecodeMode> {
    if (!aacProbePromise) {
      aacProbePromise = probeWebCodecsAAC();
    }
    return aacProbePromise;
  }

  public static async isAACSupported(): Promise<boolean> {
    return (await RemoteAudioPlayer.probeAACMode()) !== null;
  }

  constructor(private readonly onAACFallback?: () => void) {}

  public async start(): Promise<void> {
    if (this.disposed) return;
    if (this.ctx && (this.workletNode || this.useScheduledFallback)) {
      if (this.ctx.state === 'suspended') {
        await this.ctx.resume().catch(() => undefined);
      }
      return;
    }
    if (this.startingPromise) {
      return this.startingPromise;
    }
    this.startingPromise = this.initAudioGraph();
    try {
      await this.startingPromise;
    } finally {
      this.startingPromise = null;
    }
  }

  private async initAudioGraph(): Promise<void> {
    this.aacMode = await RemoteAudioPlayer.probeAACMode();
    if (this.disposed) return;

    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    const gain = ctx.createGain();
    gain.gain.value = this.muted ? 0 : this.volume;
    gain.connect(ctx.destination);

    let worklet: AudioWorkletNode | null = null;
    if (ctx.audioWorklet) {
      // Try Blob URL first, then base64 data URL (extra resilience under packaged Electron file:// app.asar)
      let loaded = false;
      try {
        const blob = new Blob([WORKLET_PROCESSOR_CODE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        try {
          await ctx.audioWorklet.addModule(url);
          loaded = true;
        } finally {
          URL.revokeObjectURL(url);
        }
      } catch {
        try {
          const dataUrl = `data:application/javascript;base64,${btoa(WORKLET_PROCESSOR_CODE)}`;
          await ctx.audioWorklet.addModule(dataUrl);
          loaded = true;
        } catch {
          loaded = false;
        }
      }

      if (loaded && !this.disposed) {
        try {
          worklet = new AudioWorkletNode(ctx, 'wang-audio-jitter-processor', {
            numberOfInputs: 0,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          worklet.connect(gain);
        } catch {
          worklet = null;
        }
      }
    }

    if (this.disposed) {
      await ctx.close().catch(() => undefined);
      return;
    }

    this.ctx = ctx;
    this.gainNode = gain;
    this.workletNode = worklet;
    this.useScheduledFallback = !worklet;
    this.nextScheduledTime = 0;
    this.applyTargetLatency();

    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => undefined);
    }
  }

  public setVolume(vol: number): void {
    this.volume = Math.max(0, Math.min(1, vol));
    if (this.gainNode && this.ctx && !this.muted) {
      this.gainNode.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
    }
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setTargetAtTime(muted ? 0 : this.volume, this.ctx.currentTime, 0.015);
    }
    if (muted) {
      this.clearBuffer();
    }
  }

  /** Adjust jitter buffer target according to transport path (LAN ~45ms, WAN/Relay ~95ms). */
  public setNetworkProfile(isLan: boolean): void {
    this.targetMs = isLan ? 45 : 95;
    this.applyTargetLatency();
  }

  private applyTargetLatency(): void {
    if (!this.workletNode) return;
    const sr = this.ctx?.sampleRate || 48000;
    this.workletNode.port.postMessage({
      type: 'config',
      targetSamples: Math.round((sr * this.targetMs) / 1000),
    });
  }

  public clearBuffer(): void {
    this.workletNode?.port.postMessage({ type: 'clear' });
    this.nextScheduledTime = 0;
  }

  public getLastCodec(): number | null {
    return this.lastCodecSeen;
  }

  private pushPlanar(l: Float32Array, r: Float32Array, sampleRate = 48000): void {
    if (this.muted || this.disposed) return;
    if (this.workletNode) {
      this.workletNode.port.postMessage({ type: 'pcm', l, r }, [l.buffer, r.buffer]);
      return;
    }
    // Zero-dependency scheduled AudioBufferSourceNode fallback if AudioWorklet was unavailable
    if (this.useScheduledFallback && this.ctx && this.gainNode) {
      const frames = Math.min(l.length, r.length);
      if (frames <= 0) return;
      const sr = sampleRate || this.ctx.sampleRate || 48000;
      const ab = this.ctx.createBuffer(2, frames, sr);
      ab.getChannelData(0).set(l.subarray(0, frames));
      ab.getChannelData(1).set(r.subarray(0, frames));
      const src = this.ctx.createBufferSource();
      src.buffer = ab;
      src.connect(this.gainNode);

      const now = this.ctx.currentTime;
      const targetLead = this.targetMs / 1000;
      const maxLead = targetLead + 0.16;
      if (this.nextScheduledTime < now + 0.005 || this.nextScheduledTime > now + maxLead) {
        this.nextScheduledTime = now + targetLead;
      }
      src.start(this.nextScheduledTime);
      this.nextScheduledTime += frames / sr;
    }
  }

  private handleAACDecodeError(): void {
    this.aacErrorCount += 1;
    this.closeDecoder();
    // If raw AAC-LC (with AudioSpecificConfig) failed on this OS decoder, try ADTS-framed AAC first!
    if (this.aacMode === 'raw' && !this.triedAdtsFallback && this.aacErrorCount >= 2) {
      this.triedAdtsFallback = true;
      this.aacMode = 'adts';
      this.aacErrorCount = 0;
      return;
    }
    if (this.aacErrorCount >= 4) {
      this.aacMode = null;
      this.onAACFallback?.();
    }
  }

  private ensureAACDecoder(sampleRate: number, channels: number): boolean {
    if (!this.aacMode) return false;
    const key = `${this.aacMode}:${sampleRate}:${channels}`;
    if (this.decoder && this.decoder.state === 'configured' && this.decoderConfigKey === key) {
      return true;
    }
    this.closeDecoder();
    try {
      const dec = new AudioDecoder({
        output: (audioData: AudioData) => {
          try {
            const planar = extractPlanarFromAudioData(audioData);
            if (planar) {
              this.aacErrorCount = 0;
              this.pushPlanar(planar.l, planar.r, audioData.sampleRate || sampleRate);
            }
          } finally {
            audioData.close();
          }
        },
        error: () => {
          this.handleAACDecodeError();
        },
      });
      const cfg: AudioDecoderConfig = {
        codec: 'mp4a.40.2',
        sampleRate: sampleRate || 48000,
        numberOfChannels: channels || 2,
      };
      if (this.aacMode === 'raw') {
        cfg.description = AAC_LC_48K_STEREO_DESC;
      }
      dec.configure(cfg);
      this.decoder = dec;
      this.decoderConfigKey = key;
      return true;
    } catch {
      this.handleAACDecodeError();
      return false;
    }
  }

  public feedPacket(pkt: AudioFramePacket): void {
    if (this.disposed || this.muted || (!this.workletNode && !this.useScheduledFallback)) return;
    if (this.ctx && this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => undefined);
    }
    this.lastCodecSeen = pkt.codec;

    if (pkt.codec === AudioCodec.AAC) {
      if (!this.ensureAACDecoder(pkt.sampleRate, pkt.channels) || !this.decoder) {
        return;
      }
      try {
        const chunkBytes =
          this.aacMode === 'adts'
            ? wrapRawAACWithADTS(pkt.data, pkt.sampleRate, pkt.channels)
            : pkt.data;
        const chunk = new EncodedAudioChunk({
          type: 'key',
          timestamp: pkt.timestampMs * 1000,
          data: chunkBytes,
        });
        this.decoder.decode(chunk);
      } catch {
        this.handleAACDecodeError();
      }
      return;
    }

    if (pkt.codec === AudioCodec.ADPCM) {
      const planar = decodeIMAADPCMBlockToPlanar(pkt.data);
      if (planar) this.pushPlanar(planar.l, planar.r, pkt.sampleRate);
      return;
    }

    if (pkt.codec === AudioCodec.PCM16) {
      const planar = decodePCM16ToPlanar(pkt.data, pkt.channels);
      if (planar) this.pushPlanar(planar.l, planar.r, pkt.sampleRate);
    }
  }

  private closeDecoder(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // ignore
      }
      this.decoder = null;
      this.decoderConfigKey = '';
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.closeDecoder();
    if (this.workletNode) {
      try {
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.gainNode) {
      try {
        this.gainNode.disconnect();
      } catch {
        // ignore
      }
      this.gainNode = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
