import { DeviceInfo } from './protocol';

export class RelaySubscriber {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private stopped = false;

  constructor(
    private relayUrl: string,
    private relaySecret: string,
    private onDevices: (devices: DeviceInfo[]) => void,
    private onStatus: (connected: boolean, info: string) => void
  ) {}

  public start(): void {
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  private connect(): void {
    if (this.stopped || !this.relayUrl.trim()) {
      this.onStatus(false, '未配置 VPS 中继');
      return;
    }
    let base = this.relayUrl.trim().replace(/\/+$/, '');
    if (base.startsWith('https://')) base = 'wss://' + base.slice(8);
    else if (base.startsWith('http://')) base = 'ws://' + base.slice(7);
    else if (!base.startsWith('ws://') && !base.startsWith('wss://')) base = 'ws://' + base;

    const url = `${base}/ws/client?secret=${encodeURIComponent(this.relaySecret)}`;
    this.onStatus(false, '正在连接 VPS 中继...');

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        this.onStatus(true, 'VPS 中继已连接');
      };

      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(String(ev.data)) as { type: string; devices?: DeviceInfo[] };
          if (msg.type === 'device_list' && Array.isArray(msg.devices)) {
            this.onDevices(msg.devices.map((d) => ({ ...d, source: 'relay' })));
          }
        } catch {
          // ignore
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.onStatus(false, 'VPS 中继断开，自动重连中...');
        if (!this.stopped) {
          this.reconnectTimer = window.setTimeout(() => this.connect(), 3000);
        }
      };

      ws.onerror = () => {
        // handled by onclose
      };
    } catch {
      this.onStatus(false, '中继地址格式无效');
    }
  }
}
