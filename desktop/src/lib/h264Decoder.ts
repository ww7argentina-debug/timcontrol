// Hardware-accelerated H.264 Annex-B decoder using Electron/Chromium native WebCodecs VideoDecoder
// (uses Apple VideoToolbox on macOS Silicon/Intel and DXVA/D3D11 on Windows).

export class WebCodecsH264Decoder {
  private decoder: VideoDecoder | null = null;
  private configuredKey = '';
  private timestampUs = 0;
  private awaitingKeyframe = true;

  public static isSupported(): boolean {
    return typeof VideoDecoder !== 'undefined' && typeof EncodedVideoChunk !== 'undefined';
  }

  constructor(private readonly onFrame: (frame: VideoFrame) => void) {}

  private extractCodecString(annexB: Uint8Array): string {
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
          return `avc1.${p}${c}${l}`.toUpperCase();
        }
      }
    }
    return 'avc1.42E028';
  }

  private ensureConfigured(width: number, height: number, annexB: Uint8Array): void {
    const codec = this.extractCodecString(annexB);
    const key = `${codec}:${width}x${height}`;
    if (this.decoder && this.decoder.state === 'configured' && this.configuredKey === key) {
      return;
    }
    this.reset();
    this.decoder = new VideoDecoder({
      output: (frame) => {
        try {
          this.onFrame(frame);
        } finally {
          frame.close();
        }
      },
      error: (err) => {
        console.warn('[timcontrol] WebCodecs H.264 error:', err);
        this.awaitingKeyframe = true;
      },
    });
    this.decoder.configure({
      codec,
      codedWidth: width,
      codedHeight: height,
      optimizeForLatency: true,
      hardwareAcceleration: 'prefer-hardware',
    });
    this.configuredKey = key;
    this.awaitingKeyframe = true;
  }

  public decode(width: number, height: number, isKeyframe: boolean, annexB: Uint8Array): void {
    if (!WebCodecsH264Decoder.isSupported() || annexB.byteLength === 0) return;
    if (isKeyframe) {
      this.ensureConfigured(width, height, annexB);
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
      console.warn('[timcontrol] decode chunk failed:', err);
      this.awaitingKeyframe = true;
    }
  }

  public reset(): void {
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
    this.awaitingKeyframe = true;
  }
}
