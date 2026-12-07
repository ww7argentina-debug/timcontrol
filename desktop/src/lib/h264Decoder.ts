// Hardware-accelerated H.264 Annex-B decoder using Electron/Chromium native WebCodecs VideoDecoder
// (uses Apple VideoToolbox on macOS Silicon/Intel and DXVA/D3D11 on Windows).

type AnnexBDecoderConfig = VideoDecoderConfig & {
  avc?: { format: 'annexb' | 'avc' };
};

export class WebCodecsH264Decoder {
  private decoder: VideoDecoder | null = null;
  private configuredKey = '';
  private timestampUs = 0;
  private awaitingKeyframe = true;
  private preferSoftware = false;
  private consecutiveErrors = 0;
  private fallbackTriggered = false;

  public static isSupported(): boolean {
    return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
  }

  constructor(
    private readonly onFrame: (frame: VideoFrame) => void,
    private readonly onFatalFallback?: (reason: string) => void
  ) {}

  private extractCodecString(annexB: Uint8Array): string | null {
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
          const p = annexB[i + scLen + 1].toString(16).padStart(2, '0');
          const c = annexB[i + scLen + 2].toString(16).padStart(2, '0');
          const l = annexB[i + scLen + 3].toString(16).padStart(2, '0');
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
    // First error: drop prefer-hardware and retry with software/auto acceleration on next keyframe
    if (this.consecutiveErrors === 1 && !this.preferSoftware) {
      this.preferSoftware = true;
      this.configuredKey = '';
      return;
    }
    // Persistent decode failures: trigger automatic JPEG fallback so the screen can never stay frozen
    if (this.consecutiveErrors >= 3 && !this.fallbackTriggered) {
      this.fallbackTriggered = true;
      this.onFatalFallback?.(reason);
    }
  }

  private ensureConfigured(width: number, height: number, annexB: Uint8Array): boolean {
    const parsedCodec = this.extractCodecString(annexB);
    // If already configured and this IDR lacks inline SPS, keep existing config intact
    if (!parsedCodec && this.decoder && this.decoder.state === 'configured') {
      return true;
    }
    const codec = parsedCodec || 'avc1.42E028';
    const accel = this.preferSoftware ? 'no-preference' : 'prefer-hardware';
    const key = `${codec}:${width}x${height}:${accel}`;
    if (this.decoder && this.decoder.state === 'configured' && this.configuredKey === key) {
      return true;
    }
    this.closeDecoderOnly();
    try {
      this.decoder = new VideoDecoder({
        output: (frame) => {
          this.consecutiveErrors = 0;
          try {
            this.onFrame(frame);
          } finally {
            frame.close();
          }
        },
        error: (err) => {
          console.warn('[wangcontrol] WebCodecs H.264 error:', err);
          this.handleDecoderError(err instanceof Error ? err.message : String(err));
        },
      });
      const cfg: AnnexBDecoderConfig = {
        codec,
        codedWidth: width,
        codedHeight: height,
        optimizeForLatency: true,
        hardwareAcceleration: accel,
        avc: { format: 'annexb' },
      };
      this.decoder.configure(cfg);
      this.configuredKey = key;
      this.awaitingKeyframe = true;
      return true;
    } catch (err) {
      console.warn('[wangcontrol] WebCodecs configure failed:', err);
      this.handleDecoderError(`${codec}: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }

  public decode(width: number, height: number, isKeyframe: boolean, annexB: Uint8Array): void {
    if (!WebCodecsH264Decoder.isSupported() || annexB.byteLength === 0) return;
    if (isKeyframe) {
      if (!this.ensureConfigured(width, height, annexB)) return;
      this.awaitingKeyframe = false;
    }
    if (!this.decoder || this.decoder.state !== 'configured' || this.awaitingKeyframe) {
      return;
    }
    try {
      const chunk = new EncodedVideoChunk({
        type: isKeyframe ? 'key' : 'delta',
        timestamp: this.timestampUs,
        data: annexB,
      });
      this.timestampUs += 33333;
      this.decoder.decode(chunk);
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

  public reset(): void {
    this.closeDecoderOnly();
    this.awaitingKeyframe = true;
    this.consecutiveErrors = 0;
    this.fallbackTriggered = false;
  }
}
