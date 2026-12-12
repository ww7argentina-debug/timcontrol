// Hardware-accelerated H.264 & HEVC (H.265) Annex-B decoder using Electron/Chromium native WebCodecs VideoDecoder
// (uses Apple VideoToolbox on macOS Silicon/Intel and DXVA/D3D11 on Windows).

type AnnexBDecoderConfig = VideoDecoderConfig & {
  avc?: { format: 'annexb' | 'avc' };
  hevc?: { format: 'annexb' | 'hevc' };
};

let hevcProbePromise: Promise<string | null> | null = null;

async function probeSupportedHEVCCodec(): Promise<string | null> {
  if (typeof VideoDecoder === 'undefined' || typeof VideoDecoder.isConfigSupported !== 'function') {
    return null;
  }
  const candidates = [
    'hvc1.1.6.L156.B0', // HEVC Main Level 5.2 (4K 120fps native Apple Silicon VideoToolbox!)
    'hev1.1.6.L156.B0',
    'hvc1.1.6.L153.B0', // HEVC Main Level 5.1 (4K 60fps)
    'hev1.1.6.L153.B0',
    'hvc1.1.6.L120.90', // HEVC Main Level 4.0
    'hev1.1.6.L120.90',
  ];
  for (const codec of candidates) {
    try {
      const cfg: AnnexBDecoderConfig = {
        codec,
        codedWidth: 3840,
        codedHeight: 2160,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-hardware',
        hevc: { format: 'annexb' },
      };
      const res = await VideoDecoder.isConfigSupported(cfg);
      if (res?.supported) {
        return codec;
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

export class WebCodecsH264Decoder {
  private decoder: VideoDecoder | null = null;
  private configuredKey = '';
  private lastTimestampUs = 0;
  private awaitingKeyframe = true;
  private preferSoftware = false;
  private activeHEVC = false;
  private hevcCodecString = 'hvc1.1.6.L156.B0';
  private consecutiveErrors = 0;
  private fallbackTriggered = false;
  private lastNeedKeyAt = 0;
  private skippedWhileAwaitingKey = 0;
  private chunksSinceOutput = 0;
  private firstInputSinceOutputAt = 0;
  private silentStallCount = 0;

  public static isSupported(): boolean {
    return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
  }

  public static async getSupportedHEVCCodec(): Promise<string | null> {
    if (!WebCodecsH264Decoder.isSupported()) return null;
    if (!hevcProbePromise) {
      hevcProbePromise = probeSupportedHEVCCodec();
    }
    return hevcProbePromise;
  }

  public static async isHEVCSupported(): Promise<boolean> {
    return (await WebCodecsH264Decoder.getSupportedHEVCCodec()) !== null;
  }

  // Ownership of each decoded VideoFrame transfers to `onFrame`, which MUST call `frame.close()`.
  // Passes live `decodeQueueSize` so the renderer can blit immediately onto a desynchronized GPU
  // canvas without requestAnimationFrame VSync beat drops or macOS ProMotion 48Hz idle throttling.
  constructor(
    private readonly onFrame: (frame: VideoFrame, decodeQueueSize: number) => void,
    private readonly onFatalFallback?: (reason: string) => void,
    private readonly onHEVCFallback?: (reason: string) => void,
    private readonly onNeedKeyframe?: () => void
  ) {
    void WebCodecsH264Decoder.getSupportedHEVCCodec().then((c) => {
      if (c) this.hevcCodecString = c;
    });
  }

  private extractH264CodecString(annexB: Uint8Array): string | null {
    // Parse SPS NAL unit (type 7) for exact profile_idc / constraints / level_idc -> avc1.PPCCLL
    for (let i = 0; i + 6 < annexB.length; i++) {
      let scLen = 0;
      if (annexB[i] === 0 && annexB[i + 1] === 0) {
        if (annexB[i + 2] === 1) scLen = 3;
        else if (annexB[i + 2] === 0 && annexB[i + 3] === 1) scLen = 4;
      }
      if (scLen > 0 && i + scLen + 3 < annexB.length) {
        const nalType = annexB[i + scLen] & 0x1f;
        if (nalType === 7) {
          const pByte = annexB[i + scLen + 1];
          let cByte = annexB[i + scLen + 2];
          const lByte = annexB[i + scLen + 3];
          // Canonicalize non-standard constraint_set5 (0x04) emitted by AMD AMF RDNA/RDNA4
          // (e.g. avc1.4D0434 / avc1.640434) into RFC 6381 strings universally accepted by
          // Apple VideoToolbox & Chromium WebCodecs (actual SPS is still read from Annex-B!).
          if (pByte === 0x64) {
            cByte = 0x00;
          } else if (pByte === 0x4d || pByte === 0x42) {
            cByte = cByte & 0xe0;
          }
          const p = pByte.toString(16).padStart(2, '0');
          const c = cByte.toString(16).padStart(2, '0');
          const l = lByte.toString(16).padStart(2, '0');
          // RFC 6381 / WebCodecs requires lowercase "avc1." prefix; only hex profile/level bytes are uppercased!
          return `avc1.${(p + c + l).toUpperCase()}`;
        }
      }
    }
    return null;
  }

  private handleDecoderError(reason: string): void {
    this.consecutiveErrors += 1;
    this.awaitingKeyframe = true;
    // If HEVC encounters an error, gracefully downgrade to H.264 first instead of JPEG!
    if (this.activeHEVC && this.consecutiveErrors >= 2 && this.onHEVCFallback) {
      this.closeDecoderOnly();
      this.consecutiveErrors = 0;
      this.activeHEVC = false;
      this.onHEVCFallback(reason);
      return;
    }
    // First transient error (e.g. tab switch / display wake / packet drop): keep hardware decode
    // and cleanly reconfigure on the next IDR instead of permanently locking 4K into slow software decode!
    if (this.consecutiveErrors === 1) {
      this.configuredKey = '';
      return;
    }
    // Second consecutive error: drop prefer-hardware and retry with auto/software acceleration on next keyframe
    if (this.consecutiveErrors === 2 && !this.preferSoftware) {
      this.preferSoftware = true;
      this.configuredKey = '';
      return;
    }
    // Persistent decode failures: trigger automatic JPEG fallback so the screen can never stay frozen
    if (this.consecutiveErrors >= 4 && !this.fallbackTriggered) {
      this.fallbackTriggered = true;
      this.onFatalFallback?.(reason);
    }
  }

  private ensureConfigured(width: number, height: number, isHEVC: boolean, annexB: Uint8Array): boolean {
    const codec = isHEVC
      ? this.hevcCodecString
      : this.extractH264CodecString(annexB) || (this.decoder?.state === 'configured' && !this.activeHEVC ? '' : 'avc1.640033');

    // If already configured for this codec family and IDR lacks inline SPS, keep existing config intact
    if (!codec && this.decoder && this.decoder.state === 'configured' && this.activeHEVC === isHEVC) {
      return true;
    }
    const resolvedCodec = codec || 'avc1.640033';
    const accel = this.preferSoftware ? 'prefer-software' : 'prefer-hardware';
    const key = `${isHEVC ? 'hevc' : 'h264'}:${resolvedCodec}:${width}x${height}:${accel}`;
    if (this.decoder && this.decoder.state === 'configured' && this.configuredKey === key) {
      return true;
    }
    this.closeDecoderOnly();
    try {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          this.consecutiveErrors = 0;
          this.chunksSinceOutput = 0;
          this.firstInputSinceOutputAt = 0;
          this.silentStallCount = 0;
          try {
            const q = this.decoder && this.decoder.state === 'configured' ? this.decoder.decodeQueueSize : 0;
            this.onFrame(frame, q);
          } catch (err) {
            try {
              frame.close();
            } catch {
              // ignore
            }
            console.warn('[wangcontrol] VideoFrame render callback error:', err);
          }
        },
        error: (err) => {
          console.warn(`[wangcontrol] WebCodecs ${isHEVC ? 'HEVC' : 'H.264'} error:`, err);
          this.handleDecoderError(err instanceof Error ? err.message : String(err));
        },
      });
      const cfg: AnnexBDecoderConfig = {
        codec: resolvedCodec,
        codedWidth: width,
        codedHeight: height,
        optimizeForLatency: true,
        hardwareAcceleration: accel,
        ...(isHEVC ? { hevc: { format: 'annexb' } } : { avc: { format: 'annexb' } }),
      };
      this.decoder.configure(cfg);
      this.configuredKey = key;
      this.activeHEVC = isHEVC;
      this.awaitingKeyframe = true;
      return true;
    } catch (err) {
      console.warn(`[wangcontrol] WebCodecs ${isHEVC ? 'HEVC' : 'H.264'} configure failed:`, err);
      this.handleDecoderError(`${resolvedCodec}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  private handleSilentOutputStall(isHEVC: boolean): boolean {
    this.silentStallCount += 1;
    this.chunksSinceOutput = 0;
    this.firstInputSinceOutputAt = 0;
    console.warn(
      `[wangcontrol] WebCodecs ${isHEVC ? 'HEVC' : 'H.264'} output stalled at 0fps (attempt=${this.silentStallCount}, preferSoftware=${this.preferSoftware})`
    );
    this.closeDecoderOnly();
    this.awaitingKeyframe = true;
    if (isHEVC && this.onHEVCFallback) {
      this.consecutiveErrors = 0;
      this.activeHEVC = false;
      this.onHEVCFallback('HEVC hardware decoder output stalled (0fps)');
      return false;
    }
    if (!this.preferSoftware) {
      // Hardware D3D11VA/VideoToolbox silently wedged on this profile/resolution (e.g. 4K H.264 L5.2 on iGPU):
      // immediately switch to explicit software decoding instead of staying stuck at 0fps!
      this.preferSoftware = true;
      this.consecutiveErrors = 0;
      return true;
    }
    // Software decoder also stalled: escalate to fatal JPEG fallback so the screen never stays frozen.
    if (!this.fallbackTriggered) {
      this.fallbackTriggered = true;
      this.onFatalFallback?.('WebCodecs decoder output stalled (0fps)');
    }
    return false;
  }

  public decode(width: number, height: number, isKeyframe: boolean, annexB: Uint8Array, isHEVC = false): void {
    if (!WebCodecsH264Decoder.isSupported() || annexB.byteLength === 0) return;

    // Silent 0fps stall watchdog: some Windows D3D11VA drivers accept high-level streams (e.g. 4K H.264 L5.2)
    // without throwing an error, yet never emit a decoded VideoFrame. Detect >=14 queued inputs over >=2.5s
    // with zero outputs and recover immediately via HEVC->H.264 or hardware->software fallback.
    if (
      this.decoder &&
      this.decoder.state === 'configured' &&
      this.chunksSinceOutput >= 14 &&
      this.firstInputSinceOutputAt > 0 &&
      performance.now() - this.firstInputSinceOutputAt >= 2500
    ) {
      const canRetryHere = this.handleSilentOutputStall(this.activeHEVC);
      if (!canRetryHere) return;
      if (!isKeyframe) {
        const now = performance.now();
        if (now - this.lastNeedKeyAt > 1200) {
          this.lastNeedKeyAt = now;
          this.onNeedKeyframe?.();
        }
        return;
      }
    }

    if (isKeyframe || this.activeHEVC !== isHEVC) {
      if (!isKeyframe) {
        this.awaitingKeyframe = true;
        this.noteSkippedDeltaWhileAwaitingKey();
        return;
      }
      if (!this.ensureConfigured(width, height, isHEVC, annexB)) return;
      this.awaitingKeyframe = false;
      this.skippedWhileAwaitingKey = 0;
    }
    if (!this.decoder || this.decoder.state !== 'configured' || this.awaitingKeyframe) {
      if (!isKeyframe) {
        this.noteSkippedDeltaWhileAwaitingKey();
      }
      return;
    }
    // Backpressure guard: allow hardware decoders (e.g. Apple Silicon VideoToolbox) to absorb
    // a 150ms Wi-Fi AWDL burst at 120fps (~18 frames arriving together) without dropping the
    // entire remaining 1-second GOP; keep a tighter 10-frame guard for software fallback.
    const maxDecodeQueue = this.preferSoftware ? 10 : 22;
    if (!isKeyframe && this.decoder.decodeQueueSize >= maxDecodeQueue) {
      this.awaitingKeyframe = true;
      const now = performance.now();
      if (now - this.lastNeedKeyAt > 3000) {
        this.lastNeedKeyAt = now;
        this.onNeedKeyframe?.();
      }
      return;
    }
    try {
      // Strictly monotonic real-time microsecond timestamp for smooth 60~144Hz VideoToolbox pacing
      const nowUs = Math.round(performance.now() * 1000);
      const tsUs = nowUs > this.lastTimestampUs ? nowUs : this.lastTimestampUs + 1000;
      this.lastTimestampUs = tsUs;
      const chunk = new EncodedVideoChunk({
        type: isKeyframe ? 'key' : 'delta',
        timestamp: tsUs,
        data: annexB,
      });
      this.decoder.decode(chunk);
      this.chunksSinceOutput += 1;
      if (this.firstInputSinceOutputAt === 0) {
        this.firstInputSinceOutputAt = performance.now();
      }
    } catch (err) {
      console.warn('[wangcontrol] decode chunk failed:', err);
      this.handleDecoderError(err instanceof Error ? err.message : String(err));
    }
  }

  private closeDecoderOnly(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== 'closed') {
          this.decoder.close();
        }
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    this.configuredKey = '';
  }

  private noteSkippedDeltaWhileAwaitingKey(): void {
    this.skippedWhileAwaitingKey += 1;
    if (this.skippedWhileAwaitingKey >= 30) {
      const now = performance.now();
      if (now - this.lastNeedKeyAt > 2500) {
        this.lastNeedKeyAt = now;
        this.skippedWhileAwaitingKey = 0;
        this.onNeedKeyframe?.();
      }
    }
  }

  public reset(): void {
    this.closeDecoderOnly();
    this.awaitingKeyframe = true;
    this.skippedWhileAwaitingKey = 0;
    this.chunksSinceOutput = 0;
    this.firstInputSinceOutputAt = 0;
    this.silentStallCount = 0;
    this.preferSoftware = false;
    this.consecutiveErrors = 0;
    this.fallbackTriggered = false;
  }
}
