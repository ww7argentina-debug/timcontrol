import { completeClientHandshake, createClientAuthInit, E2EECipher, AuthRespMsg } from './e2ee';
import {
  ControlResp,
  decodeFramePacket,
  decodeJSONPayload,
  encodeFrameAck,
  encodeJSONMessage,
  FileResp,
  FramePacket,
  HostInfo,
  InputEvent,
  MsgType,
  SessionConfig,
  DeviceInfo,
} from './protocol';
import { RouteMode } from '../types';

export type SessionStatus = 'connecting' | 'authenticating' | 'connected' | 'reconnecting' | 'error' | 'closed';

export interface SessionCallbacks {
  onStatus?: (status: SessionStatus, detail?: string, transport?: 'LAN' | 'Relay') => void;
  onHostInfo?: (info: HostInfo) => void;
  onFrame?: (frame: FramePacket) => void;
  onClipboard?: (text: string) => void;
  onTermData?: (id: string, dataBase64: string) => void;
  onTermClose?: (id: string, reason: string) => void;
  onFileResp?: (resp: FileResp) => void;
  onControlResp?: (resp: ControlResp) => void;
  onLatency?: (ms: number) => void;
}

export interface ConnectParams {
  device: DeviceInfo;
  accessSecret: string;
  relayUrl: string;
  relaySecret: string;
  routeMode: RouteMode;
}

function toWSBase(base: string): string {
  const trimmed = base.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('https://')) return 'wss://' + trimmed.slice('https://'.length);
  if (trimmed.startsWith('http://')) return 'ws://' + trimmed.slice('http://'.length);
  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) return trimmed;
  return 'ws://' + trimmed;
}

function toHTTPBase(base: string): string {
  const trimmed = base.trim().replace(/\/+$/, '');
  if (trimmed.startsWith('wss://')) return 'https://' + trimmed.slice('wss://'.length);
  if (trimmed.startsWith('ws://')) return 'http://' + trimmed.slice('ws://'.length);
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed;
  return 'http://' + trimmed;
}

function openWSWithTimeout(url: string, timeoutMs: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    const timer = window.setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new Error(`连接超时 (${url})`));
      }
    }, timeoutMs);

    ws.onopen = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(ws);
      }
    };
    ws.onerror = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`无法连接 ${url}`));
      }
    };
    ws.onclose = () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(new Error(`连接被关闭 ${url}`));
      }
    };
  });
}

export class TimControlSession {
  private ws: WebSocket | null = null;
  private cipher: E2EECipher | null = null;
  private recvChain: Promise<void> = Promise.resolve();
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private closedByUser = false;
  private transport: 'LAN' | 'Relay' = 'LAN';
  private reconnectAttempts = 0;

  constructor(
    private readonly params: ConnectParams,
    private readonly cb: SessionCallbacks
  ) {}

  public async connect(): Promise<void> {
    this.closedByUser = false;
    this.clearTimers();
    this.cb.onStatus?.('connecting', '正在探测最佳线路...');

    try {
      const { ws, transport } = await this.dialBestTransport();
      if (this.closedByUser) {
        ws.close();
        return;
      }
      this.ws = ws;
      this.transport = transport;
      this.cb.onStatus?.('authenticating', `${transport === 'LAN' ? '局域网直连' : 'VPS 中继'}已建立，正在进行端到端加密握手...`, transport);

      const { cipher, earlyPackets } = await this.performHandshake(ws);
      if (this.closedByUser) {
        ws.close();
        return;
      }
      this.cipher = cipher;
      this.reconnectAttempts = 0;
      this.attachRuntimeHandlers(ws, earlyPackets);
      this.cb.onStatus?.('connected', transport === 'LAN' ? '局域网直连 (E2EE)' : 'VPS 加密中继 (E2EE)', transport);
      this.startPingLoop();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Do not infinite-retry on explicit secret mismatch
      if (msg.includes('invalid access secret') || msg.includes('认证失败') || msg.includes('访问密钥')) {
        this.cb.onStatus?.('error', msg);
        return;
      }
      if (!this.closedByUser) {
        this.scheduleReconnect(msg);
      }
    }
  }

  public disconnect(): void {
    this.closedByUser = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.cipher = null;
    this.cb.onStatus?.('closed', '已断开');
  }

  public reconnectNow(): void {
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.cipher = null;
    void this.connect();
  }

  private scheduleReconnect(reason: string): void {
    this.reconnectAttempts += 1;
    const delay = Math.min(1500 * Math.pow(1.6, this.reconnectAttempts - 1), 10000);
    this.cb.onStatus?.('reconnecting', `${reason}，${(delay / 1000).toFixed(1)}s 后自动重连...`, this.transport);
    this.reconnectTimer = window.setTimeout(() => {
      if (!this.closedByUser) {
        void this.connect();
      }
    }, delay);
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async dialBestTransport(): Promise<{ ws: WebSocket; transport: 'LAN' | 'Relay' }> {
    const { device, routeMode, relayUrl, relaySecret } = this.params;
    const port = device.lan_port || 17890;
    const lanIPs = (device.lan_ips || []).filter(Boolean);

    // 1. Try ultra-low-latency direct LAN connection first (when routeMode is 'auto' or 'lan')
    if ((routeMode === 'auto' || routeMode === 'lan') && lanIPs.length > 0) {
      this.cb.onStatus?.('connecting', `尝试局域网直连 (${lanIPs[0]}:${port})...`);
      const lanTimeout = routeMode === 'lan' ? 4000 : 900;
      try {
        const ws = await Promise.any(
          lanIPs.map((ip) => openWSWithTimeout(`ws://${ip}:${port}/ws/direct`, lanTimeout))
        );
        return { ws, transport: 'LAN' };
      } catch {
        if (routeMode === 'lan') {
          throw new Error(`局域网直连失败 (${lanIPs.join(', ')}:${port})`);
        }
      }
    }

    // 2. Fallback to VPS Encrypted Relay tunnel (works from anywhere outside home!)
    if (!relayUrl) {
      throw new Error('局域网无法直连，且尚未配置 VPS 中继服务器地址');
    }
    this.cb.onStatus?.('connecting', '正在通过海外 VPS 中继建立加密隧道...');
    const httpBase = toHTTPBase(relayUrl);
    const resp = await fetch(`${httpBase}/api/tunnels`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(relaySecret ? { Authorization: `Bearer ${relaySecret}` } : {}),
      },
      body: JSON.stringify({ device_id: device.id }),
    });
    if (!resp.ok) {
      const txt = await resp.text();
      throw new Error(`VPS 中继创建隧道失败 (${resp.status}): ${txt || '目标设备离线'}`);
    }
    const { session_id } = (await resp.json()) as { session_id: string };
    const wsBase = toWSBase(relayUrl);
    const ws = await openWSWithTimeout(
      `${wsBase}/ws/tunnel?sid=${encodeURIComponent(session_id)}&role=client`,
      12000
    );
    return { ws, transport: 'Relay' };
  }

  private performHandshake(ws: WebSocket): Promise<{ cipher: E2EECipher; earlyPackets: Uint8Array[] }> {
    return new Promise((resolve, reject) => {
      let done = false;
      let respReceived = false;
      const earlyPackets: Uint8Array[] = [];

      const timer = window.setTimeout(() => {
        if (!done) {
          done = true;
          reject(new Error('E2EE 握手超时'));
        }
      }, 12000);

      (async () => {
        try {
          const { initMsg, ctx } = await createClientAuthInit(this.params.accessSecret);
          ws.onmessage = async (ev) => {
            // Any encrypted binary packet arriving while WebCrypto finishes key derivation is buffered in order.
            if (respReceived) {
              if (ev.data instanceof ArrayBuffer) {
                earlyPackets.push(new Uint8Array(ev.data));
              }
              return;
            }
            respReceived = true;
            try {
              const text = typeof ev.data === 'string' ? ev.data : new TextDecoder().decode(ev.data);
              const resp = JSON.parse(text) as AuthRespMsg;
              const cipher = await completeClientHandshake(ctx, resp);
              if (!done) {
                done = true;
                clearTimeout(timer);
                resolve({ cipher, earlyPackets });
              }
            } catch (e) {
              if (!done) {
                done = true;
                clearTimeout(timer);
                reject(e);
              }
            }
          };
          ws.onerror = () => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              reject(new Error('握手期间网络中断'));
            }
          };
          ws.onclose = () => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              reject(new Error('被控端在握手阶段断开了连接'));
            }
          };
          ws.send(JSON.stringify(initMsg));
        } catch (e) {
          if (!done) {
            done = true;
            clearTimeout(timer);
            reject(e);
          }
        }
      })();
    });
  }

  private attachRuntimeHandlers(ws: WebSocket, earlyPackets: Uint8Array[] = []): void {
    this.recvChain = Promise.resolve();

    const enqueueEncrypted = (raw: Uint8Array) => {
      const cipher = this.cipher;
      if (!cipher) return;
      // Strict serial decrypt queue matching AES-GCM monotonic sequence counter
      this.recvChain = this.recvChain.then(async () => {
        if (this.ws !== ws) return;
        try {
          const pt = await cipher.decrypt(raw);
          if (pt.length > 0) {
            this.handleDecryptedMessage(pt[0], pt.subarray(1));
          }
        } catch (err) {
          console.error('[timcontrol] decrypt failed:', err);
          ws.close();
        }
      });
    };

    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      enqueueEncrypted(new Uint8Array(ev.data));
    };

    // Drain any encrypted packets that arrived immediately after AuthResp during async key derivation
    for (const pkt of earlyPackets) {
      enqueueEncrypted(pkt);
    }

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.cipher = null;
      this.clearTimers();
      if (!this.closedByUser) {
        this.scheduleReconnect('连接已断开');
      }
    };

    ws.onerror = () => {
      // onclose handles reconnect cleanly
    };
  }

  private handleDecryptedMessage(msgType: number, payload: Uint8Array): void {
    switch (msgType) {
      case MsgType.Frame: {
        const pkt = decodeFramePacket(payload);
        if (pkt) {
          this.cb.onFrame?.(pkt);
          this.sendRaw(encodeFrameAck(pkt.seq));
        }
        break;
      }
      case MsgType.HostInfo: {
        this.cb.onHostInfo?.(decodeJSONPayload<HostInfo>(payload));
        break;
      }
      case MsgType.Clipboard: {
        const msg = decodeJSONPayload<{ text: string }>(payload);
        if (msg.text) {
          this.cb.onClipboard?.(msg.text);
        }
        break;
      }
      case MsgType.TermData: {
        const msg = decodeJSONPayload<{ id: string; data: string }>(payload);
        this.cb.onTermData?.(msg.id, msg.data);
        break;
      }
      case MsgType.TermClose: {
        const msg = decodeJSONPayload<{ id: string; reason?: string }>(payload);
        this.cb.onTermClose?.(msg.id, msg.reason || 'closed');
        break;
      }
      case MsgType.FileResp: {
        this.cb.onFileResp?.(decodeJSONPayload<FileResp>(payload));
        break;
      }
      case MsgType.ControlResp: {
        this.cb.onControlResp?.(decodeJSONPayload<ControlResp>(payload));
        break;
      }
      case MsgType.Pong: {
        const msg = decodeJSONPayload<{ ts: number }>(payload);
        if (msg.ts) {
          this.cb.onLatency?.(Math.max(1, Date.now() - msg.ts));
        }
        break;
      }
    }
  }

  private sendRaw(plaintext: Uint8Array): void {
    const ws = this.ws;
    const cipher = this.cipher;
    if (!ws || !cipher || ws.readyState !== WebSocket.OPEN) return;
    void cipher.encryptOrdered(plaintext, (ct) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(ct);
      }
    });
  }

  private startPingLoop(): void {
    this.sendJSON(MsgType.Ping, { ts: Date.now() });
    this.pingTimer = window.setInterval(() => {
      this.sendJSON(MsgType.Ping, { ts: Date.now() });
    }, 3000);
  }

  public sendJSON(msgType: number, payload: unknown): void {
    this.sendRaw(encodeJSONMessage(msgType, payload));
  }

  public sendInput(ev: InputEvent): void {
    this.sendJSON(MsgType.Input, ev);
  }

  public sendConfig(cfg: SessionConfig): void {
    this.sendJSON(MsgType.SessionConfig, cfg);
  }

  public sendClipboard(text: string): void {
    this.sendJSON(MsgType.Clipboard, { text });
  }

  public openTerminal(id: string, cols: number, rows: number, shell = ''): void {
    this.sendJSON(MsgType.TermOpen, { id, cols, rows, shell });
  }

  public sendTermData(id: string, dataBase64: string): void {
    this.sendJSON(MsgType.TermData, { id, data: dataBase64 });
  }

  public resizeTerminal(id: string, cols: number, rows: number): void {
    this.sendJSON(MsgType.TermResize, { id, cols, rows });
  }

  public closeTerminal(id: string): void {
    this.sendJSON(MsgType.TermClose, { id });
  }

  public sendFileReq(req: Record<string, unknown>): void {
    this.sendJSON(MsgType.FileReq, req);
  }

  public requestAgentUpgrade(githubRepo: string, githubToken: string, force = false): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: `upg-${Date.now()}`,
      op: 'upgrade',
      github_repo: githubRepo,
      github_token: githubToken,
      force,
    });
  }
}
