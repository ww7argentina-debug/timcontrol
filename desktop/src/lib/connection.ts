import { completeClientHandshake, createClientAuthInit, E2EECipher, AuthRespMsg } from './e2ee';
import {
  AudioFramePacket,
  ClipboardPayload,
  ControlResp,
  decodeAudioFrame,
  decodeFileChunkAck,
  decodeFileDownloadBin,
  decodeFramePacket,
  decodeH264FramePacket,
  decodeJSONPayload,
  decodeTunnelData,
  encodeFileChunkAck,
  encodeFileChunkBin,
  encodeFrameAck,
  encodeJSONMessage,
  encodeTunnelData,
  FileChunkAck,
  FileDownloadBin,
  FileResp,
  FramePacket,
  H264FramePacket,
  HostInfo,
  InputEvent,
  MsgType,
  ProbeTargetSpec,
  RelayEndpointRef,
  RelayEnvInfo,
  SessionConfig,
  DeviceInfo,
  TrafficConfigUpdate,
  TunnelCloseMsg,
  TunnelReadyMsg,
} from './protocol';
import { normalizeRelayKey } from './relayClient';
import { compareVersions, normalizeVersion } from './version';
import { MainWSEvent, RouteMode } from '../types';

export type SessionStatus =
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'reconnecting'
  | 'taken_over'
  | 'error'
  | 'closed';
export type TransportKind = 'LAN' | 'Direct' | 'IPv6' | 'P2P' | 'Relay';

export interface SessionCallbacks {
  onStatus?: (
    status: SessionStatus,
    detail?: string,
    transport?: TransportKind,
    relayName?: string,
    relayUrl?: string
  ) => void;
  onHostInfo?: (info: HostInfo) => void;
  onFrame?: (frame: FramePacket) => void;
  onH264Frame?: (frame: H264FramePacket) => void;
  onAudioFrame?: (frame: AudioFramePacket) => void;
  onClipboard?: (payload: ClipboardPayload) => void;
  onTermData?: (id: string, dataBase64: string) => void;
  onTermClose?: (id: string, reason: string) => void;
  onFileResp?: (resp: FileResp) => void;
  onFileChunkAck?: (ack: FileChunkAck) => void;
  onFileDownloadBin?: (pkt: FileDownloadBin) => void;
  onControlResp?: (resp: ControlResp) => void;
  onTunnelReady?: (msg: TunnelReadyMsg) => void;
  onTunnelData?: (id: number, data: Uint8Array) => void;
  onTunnelClose?: (msg: TunnelCloseMsg) => void;
  onLatency?: (ms: number, rawMs?: number) => void;
  onDualLaneChange?: (active: boolean) => void;
}

export interface ConnectParams {
  device: DeviceInfo;
  accessSecret: string;
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEndpointRef[];
  preferredRelayUrl?: string;
  preferredRelayName?: string;
  directEndpoint?: string; // Optional user-configured public IPv4 / DDNS endpoint (e.g. "home.example.com:27890")
  relayLatencyByUrl?: Record<string, number>; // Live RTT (ms) keyed by normalizeRelayKey(url) for smart relay ordering
  routeMode: RouteMode;
}

export function isPublicIPv4(ip?: string): boolean {
  const s = (ip || '').trim();
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return false;
  const [a, b, c, d] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 0 || a === 10 || a === 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a >= 224) return false;
  return true;
}

// True only when a Relay VPS is currently registered on its own colocated relay (1-hop WSS self-direct).
// Scoped Relay VPS hosts that intentionally detached their local loopback stay classified as Relay VPS
// in the sidebar while dialing directly over TCP 17890 (with other relays as failover).
export function isSelfRelayMounted(
  device: Pick<DeviceInfo, 'is_relay_host' | 'self_relay_url' | 'relay_endpoints'>
): boolean {
  if (!device.is_relay_host || !device.self_relay_url) return false;
  const selfKey = normalizeRelayKey(device.self_relay_url);
  if (!selfKey) return false;
  return (device.relay_endpoints || []).some((ep) => normalizeRelayKey(ep.url) === selfKey);
}

// Public VPS nodes (and scoped Relay VPS hosts whose own loopback is detached) with direct TCP enabled
// report lan_port > 0, no private LAN IPs (beacon off), and a routable public IPv4 or IPv6 address —
// eligible for automatic Direct-First connections.
export function canAutoPublicDirect(device: DeviceInfo): boolean {
  if (isSelfRelayMounted(device)) return false;
  const port = device.lan_port === 0 ? 0 : device.lan_port || 0;
  if (port <= 0) return false;
  if ((device.lan_ips || []).some(Boolean)) return false;
  return isPublicIPv4(device.public_ip) || (device.ipv6s || []).some(Boolean);
}

export function normalizeDirectWsUrl(raw?: string): string {
  const s = (raw || '').trim();
  if (!s) return '';
  let url = s;
  if (url.startsWith('https://')) {
    url = 'wss://' + url.slice(8);
  } else if (url.startsWith('http://')) {
    url = 'ws://' + url.slice(7);
  } else if (!url.startsWith('ws://') && !url.startsWith('wss://')) {
    url = 'ws://' + url;
  }
  try {
    const parsed = new URL(url);
    if (!parsed.pathname || parsed.pathname === '/') {
      parsed.pathname = '/ws/direct';
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(`请求超时 (${Math.round(timeoutMs / 1000)}s)`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function buildCandidateRelays(params: ConnectParams): RelayEndpointRef[] {
  const seen = new Set<string>();
  const all: RelayEndpointRef[] = [];
  const push = (ep?: RelayEndpointRef | null) => {
    if (!ep) return;
    const url = (ep.url || '').trim();
    if (!url) return;
    const key = normalizeRelayKey(url);
    if (!key || seen.has(key)) return;
    seen.add(key);
    all.push({ url, secret: ep.secret || '', name: ep.name });
  };
  for (const ep of params.device.relay_endpoints || []) push(ep);
  for (const ep of params.relays || []) push(ep);
  if (params.relayUrl && params.relayUrl.trim()) {
    for (const part of params.relayUrl.split(',')) {
      push({ url: part.trim(), secret: params.relaySecret || '' });
    }
  }

  const prefKey = params.preferredRelayUrl ? normalizeRelayKey(params.preferredRelayUrl) : '';
  if (prefKey) {
    const idx = all.findIndex((ep) => normalizeRelayKey(ep.url) === prefKey);
    const chosen: RelayEndpointRef =
      idx >= 0
        ? all[idx]
        : {
            url: params.preferredRelayUrl!.trim(),
            secret: params.relaySecret || '',
            name: params.preferredRelayName,
          };
    if (params.routeMode === 'relay') {
      return [chosen];
    }
    return [chosen, ...all.filter((_, i) => i !== idx)];
  }

  // Smart auto-sort:
  // 1. For a Relay VPS connecting to itself in 'auto' mode, ALWAYS put its own self_relay_url #1
  //    (1-hop direct straight to its own public/TLS port instead of bouncing through another relay!).
  // 2. Order remaining relays by live measured RTT so lowest-latency healthy relays win failover.
  const selfKey =
    params.routeMode === 'auto' && params.device.self_relay_url
      ? normalizeRelayKey(params.device.self_relay_url)
      : '';
  const rttMap = params.relayLatencyByUrl;
  if (all.length > 1 && (selfKey || (rttMap && Object.keys(rttMap).length > 0))) {
    return [...all].sort((a, b) => {
      if (selfKey) {
        const aSelf = normalizeRelayKey(a.url) === selfKey;
        const bSelf = normalizeRelayKey(b.url) === selfKey;
        if (aSelf && !bSelf) return -1;
        if (!aSelf && bSelf) return 1;
      }
      if (rttMap) {
        const ra = rttMap[normalizeRelayKey(a.url)];
        const rb = rttMap[normalizeRelayKey(b.url)];
        const hasA = typeof ra === 'number' && ra > 0;
        const hasB = typeof rb === 'number' && rb > 0;
        if (hasA && hasB && ra !== rb) return ra - rb;
        if (hasA && !hasB) return -1;
        if (!hasA && hasB) return 1;
      }
      return 0;
    });
  }
  return all;
}

interface ClientTransport {
  isOpen(): boolean;
  sendText(text: string): void;
  sendBinary(bytes: Uint8Array): void;
  onMessage(handler: (data: string | Uint8Array) => void): void;
  onClose(handler: () => void): void;
  close(): void;
}

class WSClientTransport implements ClientTransport {
  private msgHandler: ((data: string | Uint8Array) => void) | null = null;
  private closeHandler: (() => void) | null = null;

  constructor(private readonly ws: WebSocket) {
    ws.binaryType = 'arraybuffer';
    ws.onmessage = (ev) => {
      if (!this.msgHandler) return;
      if (typeof ev.data === 'string') {
        this.msgHandler(ev.data);
      } else if (ev.data instanceof ArrayBuffer) {
        this.msgHandler(new Uint8Array(ev.data));
      }
    };
    ws.onclose = () => {
      this.closeHandler?.();
    };
    ws.onerror = () => {
      // handled cleanly by onclose
    };
  }

  isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }
  sendText(text: string): void {
    if (this.isOpen()) this.ws.send(text);
  }
  sendBinary(bytes: Uint8Array): void {
    if (this.isOpen()) this.ws.send(bytes);
  }
  onMessage(handler: (data: string | Uint8Array) => void): void {
    this.msgHandler = handler;
  }
  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }
  close(): void {
    this.msgHandler = null;
    this.closeHandler = null;
    try {
      this.ws.onclose = null;
      this.ws.onmessage = null;
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

const ipcSocketMap = new Map<number, IPCWSClientTransport>();
let ipcEventWired = false;

function ensureIPCWSEventWiring(): void {
  if (ipcEventWired || !window.wangcontrol?.onWSEvent) return;
  ipcEventWired = true;
  window.wangcontrol.onWSEvent((ev: MainWSEvent) => {
    const tr = ipcSocketMap.get(ev.id);
    if (tr) tr.handleMainEvent(ev);
  });
}

class IPCWSClientTransport implements ClientTransport {
  private open = true;
  private msgHandler: ((data: string | Uint8Array) => void) | null = null;
  private closeHandler: (() => void) | null = null;
  private pendingMsgs: Array<string | Uint8Array> = [];

  constructor(private readonly id: number) {
    ensureIPCWSEventWiring();
    ipcSocketMap.set(id, this);
  }

  public handleMainEvent(ev: MainWSEvent): void {
    if (ev.type === 'close') {
      this.open = false;
      ipcSocketMap.delete(this.id);
      this.closeHandler?.();
      return;
    }
    const payload = ev.type === 'binary' ? ev.binary : ev.text;
    if (payload === undefined) return;
    if (this.msgHandler) {
      this.msgHandler(payload);
    } else {
      this.pendingMsgs.push(payload);
    }
  }

  isOpen(): boolean {
    return this.open;
  }
  sendText(text: string): void {
    if (this.open) window.wangcontrol?.wsSendText?.(this.id, text);
  }
  sendBinary(bytes: Uint8Array): void {
    if (this.open) window.wangcontrol?.wsSendBinary?.(this.id, bytes);
  }
  onMessage(handler: (data: string | Uint8Array) => void): void {
    this.msgHandler = handler;
    if (this.pendingMsgs.length > 0) {
      const queued = this.pendingMsgs;
      this.pendingMsgs = [];
      for (const m of queued) handler(m);
    }
  }
  onClose(handler: () => void): void {
    this.closeHandler = handler;
    if (!this.open) handler();
  }
  close(): void {
    this.msgHandler = null;
    this.closeHandler = null;
    this.pendingMsgs = [];
    if (this.open) {
      this.open = false;
      ipcSocketMap.delete(this.id);
      window.wangcontrol?.wsClose?.(this.id);
    }
  }
}

// Matches Go internal/session/transport.go DataChannelTransport 9-byte chunk header byte-for-byte.
const DC_MAX_CHUNK = 48 * 1024;
const DC_FLAG_BIN = 1 << 0;
const DC_FLAG_FIN = 1 << 1;
const textEnc = new TextEncoder();
const textDec = new TextDecoder();

class P2PClientTransport implements ClientTransport {
  private msgHandler: ((data: string | Uint8Array) => void) | null = null;
  private closeHandler: (() => void) | null = null;
  private nextId = 0;

  private curId = 0;
  private curBin = false;
  private curTotal = 0;
  private curChunks: Uint8Array[] = [];
  private curLen = 0;

  constructor(
    private readonly pc: RTCPeerConnection,
    private readonly dc: RTCDataChannel
  ) {
    dc.binaryType = 'arraybuffer';
    dc.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      this.feedChunk(new Uint8Array(ev.data));
    };
    dc.onclose = () => {
      this.closeHandler?.();
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.connectionState === 'disconnected') {
        this.closeHandler?.();
      }
    };
  }

  private feedChunk(raw: Uint8Array): void {
    if (raw.byteLength < 9) return;
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const flags = raw[0];
    const id = view.getUint32(1, false);
    const total = view.getUint32(5, false);
    const payload = raw.subarray(9);

    if (id !== this.curId) {
      this.curId = id;
      this.curBin = (flags & DC_FLAG_BIN) !== 0;
      this.curTotal = total;
      this.curChunks = [];
      this.curLen = 0;
    }
    const copy = new Uint8Array(payload.byteLength);
    copy.set(payload);
    this.curChunks.push(copy);
    this.curLen += copy.byteLength;

    if ((flags & DC_FLAG_FIN) !== 0 || this.curLen >= this.curTotal) {
      const merged = new Uint8Array(this.curLen);
      let off = 0;
      for (const c of this.curChunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      const isBin = this.curBin;
      this.curId = 0;
      this.curChunks = [];
      this.curLen = 0;
      if (this.msgHandler) {
        this.msgHandler(isBin ? merged : textDec.decode(merged));
      }
    }
  }

  private sendFramed(isBin: boolean, data: Uint8Array): void {
    if (!this.isOpen()) return;
    this.nextId = (this.nextId + 1) >>> 0;
    const id = this.nextId;
    const total = data.byteLength;
    if (total === 0) {
      const pkt = new Uint8Array(9);
      pkt[0] = DC_FLAG_FIN | (isBin ? DC_FLAG_BIN : 0);
      const v = new DataView(pkt.buffer);
      v.setUint32(1, id, false);
      v.setUint32(5, 0, false);
      this.dc.send(pkt);
      return;
    }
    for (let off = 0; off < total; off += DC_MAX_CHUNK) {
      const end = Math.min(total, off + DC_MAX_CHUNK);
      const fin = end >= total;
      const pkt = new Uint8Array(9 + (end - off));
      pkt[0] = (isBin ? DC_FLAG_BIN : 0) | (fin ? DC_FLAG_FIN : 0);
      const v = new DataView(pkt.buffer);
      v.setUint32(1, id, false);
      v.setUint32(5, total, false);
      pkt.set(data.subarray(off, end), 9);
      this.dc.send(pkt);
    }
  }

  isOpen(): boolean {
    return this.dc.readyState === 'open';
  }
  sendText(text: string): void {
    this.sendFramed(false, textEnc.encode(text));
  }
  sendBinary(bytes: Uint8Array): void {
    this.sendFramed(true, bytes);
  }
  onMessage(handler: (data: string | Uint8Array) => void): void {
    this.msgHandler = handler;
  }
  onClose(handler: () => void): void {
    this.closeHandler = handler;
  }
  close(): void {
    this.msgHandler = null;
    this.closeHandler = null;
    try {
      this.dc.onclose = null;
      this.dc.onmessage = null;
      this.dc.close();
      this.pc.close();
    } catch {
      // ignore
    }
  }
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

async function dialWebRTCP2P(
  deviceId: string,
  relayUrl: string,
  relaySecret: string,
  iceConnectTimeoutMs = 4800
): Promise<P2PClientTransport> {
  if (typeof RTCPeerConnection === 'undefined') {
    throw new Error('当前环境不支持 WebRTC P2P');
  }
  // China-first low-latency STUN servers (verified live 34~155ms from mainland China Telecom)
  // + Cloudflare global fallback; omits blocked Google STUN so ICE gathering finishes in ~200ms!
  const pc = new RTCPeerConnection({
    iceServers: [
      {
        urls: [
          'stun:stun.douyucdn.cn:18000',
          'stun:stun.chat.bilibili.com:3478',
          'stun:stun.hitv.com:3478',
          'stun:stun.miwifi.com:3478',
          'stun:stun.cloudflare.com:3478',
        ],
      },
    ],
  });

  const dc = pc.createDataChannel('wangcontrol', { ordered: true });
  let dcSettled = false;
  let resolveDcOpen!: () => void;
  let rejectDcOpen!: (err: Error) => void;
  const dcOpenPromise = new Promise<void>((resolve, reject) => {
    resolveDcOpen = () => {
      if (dcSettled) return;
      dcSettled = true;
      resolve();
    };
    rejectDcOpen = (err: Error) => {
      if (dcSettled) return;
      dcSettled = true;
      reject(err);
    };
  });
  dc.onopen = () => resolveDcOpen();
  dc.onerror = () => rejectDcOpen(new Error('P2P DataChannel 错误'));
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') {
      rejectDcOpen(new Error('P2P ICE 穿透失败'));
    }
  };

  try {
    // Fast early-return once at least one public srflx candidate arrives (350ms grace, 1.8s hard cap)
    let srflxGraceTimer: number | null = null;
    const offerGatherDone = new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        if (srflxGraceTimer !== null) clearTimeout(srflxGraceTimer);
        clearTimeout(hardTimer);
        resolve();
      };
      const hardTimer = window.setTimeout(finish, 1800);
      pc.onicecandidate = (ev) => {
        if (!ev.candidate) {
          finish();
          return;
        }
        if (ev.candidate.type === 'srflx' && srflxGraceTimer === null) {
          srflxGraceTimer = window.setTimeout(finish, 350);
        }
      };
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
    });

    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await offerGatherDone;

    const localSDP = pc.localDescription?.sdp;
    if (!localSDP) throw new Error('无法生成 P2P SDP Offer');

    const httpBase = toHTTPBase(relayUrl);
    const resp = await fetchWithTimeout(
      `${httpBase}/api/p2p/offer`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(relaySecret ? { Authorization: `Bearer ${relaySecret}` } : {}),
        },
        body: JSON.stringify({ device_id: deviceId, sdp: localSDP }),
      },
      6000
    );
    if (!resp.ok) {
      throw new Error(`P2P 信令失败 (${resp.status})`);
    }
    const { sdp: answerSDP } = (await resp.json()) as { sdp: string };
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSDP });

    // Start the ICE connectivity timeout ONLY AFTER remote answer arrives so STUN/signaling
    // round-trip time never eats up the actual UDP hole-punching window!
    const connectTimer = window.setTimeout(
      () => rejectDcOpen(new Error('P2P NAT 打洞超时')),
      iceConnectTimeoutMs
    );
    try {
      await dcOpenPromise;
    } finally {
      clearTimeout(connectTimer);
    }
    return new P2PClientTransport(pc, dc);
  } catch (err) {
    try {
      dc.close();
      pc.close();
    } catch {
      // ignore
    }
    throw err;
  }
}

function formatDirectErrorFriendly(raw: string, hostLabel?: string): string {
  const cleaned = (raw || '')
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^ws-open['"]:\s*/i, '')
    .replace(/^Error:\s*/i, '')
    .trim();
  const target = hostLabel ? `（${hostLabel}）` : '';
  if (/ECONNREFUSED/i.test(cleaned)) {
    return `目标主机已开机，但被控端服务未启动或正在重启中${target}`;
  }
  if (/EHOSTUNREACH|ENETUNREACH/i.test(cleaned)) {
    return `无法访问局域网主机${target} — 若在 macOS 上，请到「系统设置 → 隐私与安全性 → 本地网络」重新开关一次 WANG Control`;
  }
  if (/ETIMEDOUT|连接超时|timeout/i.test(cleaned)) {
    return `连接局域网主机超时${target}，主机可能正在关机/重启或被防火墙拦截`;
  }
  if (/ECONNRESET|socket hang up|连接被关闭/i.test(cleaned)) {
    return `被控端连接已重置${target}，服务可能正在重启`;
  }
  return cleaned ? `局域网直连失败：${cleaned}` : `暂时无法连接到目标主机${target}`;
}

async function openDirectWS(url: string, timeoutMs: number): Promise<ClientTransport> {
  // Prefer Electron Main-Process native Node WebSocket for direct LAN/IPv6 connections:
  // bypasses macOS System Proxy (Clash/Surge/Mihomo) and Chromium Helper Local Network restrictions.
  if (window.wangcontrol?.wsOpen && window.wangcontrol?.onWSEvent) {
    ensureIPCWSEventWiring();
    try {
      const { id } = await window.wangcontrol.wsOpen(url, timeoutMs);
      return new IPCWSClientTransport(id);
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      const cleaned = raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '');
      throw new Error(cleaned);
    }
  }
  const ws = await openWSWithTimeout(url, timeoutMs);
  return new WSClientTransport(ws);
}

function raceDirectWS(urls: string[], timeoutMs: number): Promise<{ transport: ClientTransport; url: string }> {
  return new Promise<{ transport: ClientTransport; url: string }>((resolve, reject) => {
    let won = false;
    let remaining = urls.length;
    const errors: string[] = [];
    if (remaining === 0) {
      reject(new Error('无可用直连地址'));
      return;
    }
    for (const url of urls) {
      openDirectWS(url, timeoutMs).then(
        (tr) => {
          if (!won) {
            won = true;
            resolve({ transport: tr, url });
          } else {
            tr.close();
          }
        },
        (err) => {
          errors.push(err instanceof Error ? err.message : String(err));
          remaining -= 1;
          if (remaining === 0 && !won) {
            reject(new Error(errors[0] || `无法连接 (${urls.join(', ')})`));
          }
        }
      );
    }
  });
}

function isClientPriorityMsgType(msgType: number): boolean {
  return (
    msgType === MsgType.Input ||
    msgType === MsgType.Ping ||
    msgType === MsgType.Pong ||
    msgType === MsgType.FrameAck ||
    msgType === MsgType.SessionConfig ||
    msgType === MsgType.ControlReq ||
    msgType === MsgType.TermOpen ||
    msgType === MsgType.TermData ||
    msgType === MsgType.TermResize ||
    msgType === MsgType.TermClose ||
    msgType === MsgType.Clipboard ||
    msgType === MsgType.FileChunkAck
  );
}

export class WangControlSession {
  private transportObj: ClientTransport | null = null;
  private cipher: E2EECipher | null = null;
  private recvChain: Promise<void> = Promise.resolve();
  private ctrlTransportObj: ClientTransport | null = null;
  private ctrlCipher: E2EECipher | null = null;
  private ctrlRecvChain: Promise<void> = Promise.resolve();
  private ctrlAttaching = false;
  private dialedDirectUrl: string | null = null;
  private dialedRelayEp: RelayEndpointRef | null = null;
  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private closedByUser = false;
  private transportKind: TransportKind = 'LAN';
  private reconnectAttempts = 0;
  private latencySamples: number[] = [];
  private pendingPings = new Map<number, { sentAt: number; resolve?: (rtt: number) => void }>();
  private pingSeq = 0;
  private lastActivityAt = 0;
  private missedPings = 0;

  constructor(
    private readonly params: ConnectParams,
    private readonly cb: SessionCallbacks
  ) {}

  public async connect(): Promise<void> {
    this.closedByUser = false;
    this.clearTimers();
    const initMsg =
      this.params.routeMode === 'relay' && this.params.preferredRelayName
        ? `正在通过指定中转 VPS（${this.params.preferredRelayName}）连接...`
        : this.params.routeMode === 'relay'
        ? '正在通过中转 VPS 连接...'
        : this.params.routeMode === 'lan'
        ? '正在通过局域网直连（LAN）连接...'
        : '正在竞速探测最佳线路（LAN → IPv6 → P2P → 中转）...';
    this.cb.onStatus?.('connecting', initMsg);

    try {
      this.closeCtrlLane();
      this.dialedDirectUrl = null;
      this.dialedRelayEp = null;
      let dialed = await this.dialBestTransport();
      if (this.closedByUser) {
        dialed.transport.close();
        return;
      }
      this.transportObj = dialed.transport;
      this.transportKind = dialed.kind;
      this.dialedDirectUrl = dialed.directUrl || null;
      this.dialedRelayEp = dialed.relayEp || null;
      let connLabel =
        dialed.kind === 'Relay' && dialed.relayName
          ? `${this.kindLabel(dialed.kind)} (${dialed.relayName})`
          : this.kindLabel(dialed.kind);
      this.cb.onStatus?.(
        'authenticating',
        `${connLabel}已连通，正在进行端到端加密握手...`,
        dialed.kind,
        dialed.relayName,
        dialed.relayUrl
      );

      let handshakeRes: { cipher: E2EECipher; earlyPackets: Uint8Array[] };
      try {
        handshakeRes = await this.performHandshake(dialed.transport, dialed.kind);
      } catch (hsErr) {
        const hsMsg = hsErr instanceof Error ? hsErr.message : String(hsErr);
        const isAuthFail =
          hsMsg.includes('invalid access secret') || hsMsg.includes('认证失败') || hsMsg.includes('访问密钥');
        // If P2P / Direct / IPv6 opened a transport but E2EE handshake stalled or dropped
        // (e.g. legacy agent P2P OnOpen race or asymmetric UDP drop), immediately fall back
        // to VPS Relay inside this same connect() call instead of retrying the broken P2P path!
        if (
          !isAuthFail &&
          !this.closedByUser &&
          this.params.routeMode === 'auto' &&
          dialed.kind !== 'Relay'
        ) {
          const failedKey = dialed.relayUrl ? normalizeRelayKey(dialed.relayUrl) : '';
          const fallbackRelays = buildCandidateRelays(this.params).filter(
            (ep) => !failedKey || normalizeRelayKey(ep.url) !== failedKey
          );
          if (fallbackRelays.length > 0) {
            console.warn(`[wangcontrol] ${dialed.kind} handshake failed (${hsMsg}), falling back to Relay...`);
            dialed.transport.close();
            dialed = await this.dialRelayTransport(fallbackRelays);
            if (this.closedByUser) {
              dialed.transport.close();
              return;
            }
            this.transportObj = dialed.transport;
            this.transportKind = dialed.kind;
            this.dialedDirectUrl = dialed.directUrl || null;
            this.dialedRelayEp = dialed.relayEp || null;
            connLabel =
              dialed.relayName ? `${this.kindLabel(dialed.kind)} (${dialed.relayName})` : this.kindLabel(dialed.kind);
            this.cb.onStatus?.(
              'authenticating',
              `${connLabel}已连通，正在进行端到端加密握手...`,
              dialed.kind,
              dialed.relayName,
              dialed.relayUrl
            );
            handshakeRes = await this.performHandshake(dialed.transport, dialed.kind);
          } else {
            dialed.transport.close();
            throw hsErr;
          }
        } else {
          dialed.transport.close();
          throw hsErr;
        }
      }

      if (this.closedByUser) {
        dialed.transport.close();
        return;
      }
      this.cipher = handshakeRes.cipher;
      this.reconnectAttempts = 0;
      this.lastActivityAt = Date.now();
      this.missedPings = 0;
      this.attachRuntimeHandlers(dialed.transport, handshakeRes.earlyPackets);
      this.cb.onStatus?.('connected', `${connLabel} (E2EE)`, dialed.kind, dialed.relayName, dialed.relayUrl);
      this.startPingLoop();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('invalid access secret') || msg.includes('认证失败') || msg.includes('访问密钥')) {
        this.cb.onStatus?.('error', msg);
        return;
      }
      if (!this.closedByUser) {
        this.scheduleReconnect(msg);
      }
    }
  }

  private kindLabel(kind: TransportKind): string {
    switch (kind) {
      case 'LAN':
        return '局域网直连';
      case 'Direct':
        return '公网 IPv4 / DDNS 直连';
      case 'IPv6':
        return '公网 IPv6 直连';
      case 'P2P':
        return 'WebRTC P2P 打洞直连';
      case 'Relay':
        return 'VPS 加密中转';
    }
  }

  private closeCtrlLane(): void {
    const wasActive = Boolean(this.ctrlTransportObj);
    this.ctrlAttaching = false;
    if (this.ctrlTransportObj) {
      try {
        this.ctrlTransportObj.close();
      } catch {
        // ignore
      }
      this.ctrlTransportObj = null;
    }
    this.ctrlCipher = null;
    this.ctrlRecvChain = Promise.resolve();
    if (wasActive) {
      this.cb.onDualLaneChange?.(false);
    }
  }

  public disconnect(): void {
    this.closedByUser = true;
    this.clearTimers();
    this.closeCtrlLane();
    if (this.transportObj) {
      this.transportObj.close();
      this.transportObj = null;
    }
    this.cipher = null;
    this.cb.onStatus?.('closed', '已断开');
  }

  public reconnectNow(): void {
    this.clearTimers();
    this.closeCtrlLane();
    if (this.transportObj) {
      this.transportObj.close();
      this.transportObj = null;
    }
    this.cipher = null;
    void this.connect();
  }

  private dropTransportAndReconnect(tr: ClientTransport, reason: string): void {
    if (this.transportObj !== tr) return;
    this.transportObj = null;
    this.cipher = null;
    this.clearTimers();
    this.closeCtrlLane();
    tr.close();
    if (!this.closedByUser) {
      this.scheduleReconnect(reason);
    }
  }

  // Fast active health probe (used immediately on OS Wi-Fi/Hotspot network change):
  // detects half-open dead TCP sockets in ~1.5s instead of waiting for multiple ping cycles!
  public probeHealthNow(): void {
    const tr = this.transportObj;
    if (!tr || !tr.isOpen() || this.closedByUser) return;
    void this.sendSinglePing(1500).then((rtt) => {
      if (this.transportObj !== tr || this.closedByUser) return;
      if (rtt !== null) {
        this.missedPings = 0;
        return;
      }
      if (Date.now() - this.lastActivityAt < 1500) {
        return;
      }
      this.dropTransportAndReconnect(tr, '网络切换导致连接超时');
    });
  }

  private scheduleReconnect(reason: string): void {
    this.reconnectAttempts += 1;
    const delay =
      this.reconnectAttempts === 1
        ? 600
        : Math.min(1500 * Math.pow(1.6, this.reconnectAttempts - 2), 10000);
    this.cb.onStatus?.('reconnecting', `${reason}，${(delay / 1000).toFixed(1)}s 后自动重连...`, this.transportKind);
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
    this.latencySamples = [];
    this.pendingPings.clear();
    this.missedPings = 0;
  }

  // Happy-Eyeballs Multi-Path Direct-First Racing:
  //   - Relay VPS (self_relay_url): 1-hop direct straight to its own public/TLS port (other relays = backup)
  //   - Public VPS (lan_port > 0, no LAN IPs): parallel Public IPv4 + IPv6 Direct race -> P2P -> Relay fallback
  //   - Home LAN / Unraid: LAN IPv4 (<5ms) -> Manual DDNS -> IPv6 -> P2P -> Relay fallback
  private async dialBestTransport(): Promise<{
    transport: ClientTransport;
    kind: TransportKind;
    relayName?: string;
    relayUrl?: string;
    directUrl?: string;
    relayEp?: RelayEndpointRef;
  }> {
    const { device, routeMode } = this.params;
    const port = device.lan_port === 0 ? 0 : device.lan_port || 17890;
    const lanIPs = port > 0 ? (device.lan_ips || []).filter(Boolean) : [];
    const ipv6s = port > 0 ? (device.ipv6s || []).filter(Boolean) : [];
    const candidateRelays = buildCandidateRelays(this.params);
    const selfRelayMounted = isSelfRelayMounted(device);
    let lastDirectErr = '';

    // Fast Path for Relay VPS in 'auto' mode (when mounted on its own loopback relay):
    // connect 1-hop straight to its own public/TLS port (skipping 4.8s P2P wait!) and fail over
    // to backup relays automatically if unreachable. Scoped relays with loopback detached fall
    // through to Stage 1.5 Public IPv4/IPv6 direct TCP first!
    if (
      routeMode === 'auto' &&
      !this.params.preferredRelayUrl &&
      selfRelayMounted &&
      !this.params.directEndpoint &&
      candidateRelays.length > 0
    ) {
      return this.dialRelayTransport(candidateRelays);
    }

    // Stage 1: Home LAN IPv4 Direct
    if ((routeMode === 'auto' || routeMode === 'lan') && lanIPs.length > 0) {
      this.cb.onStatus?.('connecting', `[1/4] 尝试局域网直连 (${lanIPs[0]}:${port})...`);
      const lanTimeout = routeMode === 'lan' || candidateRelays.length === 0 ? 4000 : 1800;
      try {
        const won = await raceDirectWS(
          lanIPs.map((ip) => `ws://${ip}:${port}/ws/direct`),
          lanTimeout
        );
        return { transport: won.transport, kind: 'LAN', directUrl: won.url };
      } catch (e) {
        lastDirectErr = e instanceof Error ? e.message : String(e);
        if (routeMode === 'lan') {
          throw new Error(formatDirectErrorFriendly(lastDirectErr, `${lanIPs[0]}:${port}`));
        }
      }
    }

    // Stage 1.5: Public Direct IPv4 / DDNS (manual endpoint OR automatic Public VPS IPv4:port!)
    const directWsUrl = normalizeDirectWsUrl(this.params.directEndpoint);
    const autoPublicV4 =
      !selfRelayMounted && lanIPs.length === 0 && port > 0 && isPublicIPv4(device.public_ip)
        ? `ws://${device.public_ip!.trim()}:${port}/ws/direct`
        : '';

    if (routeMode === 'auto' || routeMode === 'p2p') {
      const publicDirectUrls: string[] = [];
      if (directWsUrl) publicDirectUrls.push(directWsUrl);
      if (autoPublicV4 && !publicDirectUrls.includes(autoPublicV4)) {
        publicDirectUrls.push(autoPublicV4);
      }
      // On Public VPS (no LAN IPs), race IPv4 + IPv6 direct simultaneously for instant direct connect!
      if (lanIPs.length === 0 && ipv6s.length > 0) {
        for (const ip6 of ipv6s) {
          publicDirectUrls.push(`ws://[${ip6}]:${port}/ws/direct`);
        }
      }
      if (publicDirectUrls.length > 0) {
        const labelHint = this.params.directEndpoint?.trim() || (autoPublicV4 ? `${device.public_ip}:${port}` : `[${ipv6s[0]}]:${port}`);
        this.cb.onStatus?.('connecting', `尝试公网直连 (${labelHint})...`);
        try {
          const won = await raceDirectWS(publicDirectUrls, directWsUrl ? 3000 : 2200);
          return {
            transport: won.transport,
            kind: !directWsUrl && !autoPublicV4 && ipv6s.length > 0 ? 'IPv6' : 'Direct',
            directUrl: won.url,
          };
        } catch (e) {
          if (!lastDirectErr) {
            lastDirectErr = e instanceof Error ? e.message : String(e);
          }
        }
      }
    }

    // Stage 2: Public IPv6 Direct for Home LAN hosts when away from home
    if ((routeMode === 'auto' || routeMode === 'p2p') && lanIPs.length > 0 && ipv6s.length > 0) {
      this.cb.onStatus?.('connecting', `[2/4] 尝试公网 IPv6 直连 ([${ipv6s[0]}]:${port})...`);
      try {
        const won = await raceDirectWS(
          ipv6s.map((ip6) => `ws://[${ip6}]:${port}/ws/direct`),
          2500
        );
        return { transport: won.transport, kind: 'IPv6', directUrl: won.url };
      } catch (e) {
        if (!lastDirectErr) {
          lastDirectErr = e instanceof Error ? e.message : String(e);
        }
      }
    }

    if (candidateRelays.length === 0) {
      const hostHint = lanIPs[0]
        ? `${lanIPs[0]}:${port}`
        : autoPublicV4
        ? `${device.public_ip}:${port}`
        : ipv6s[0]
        ? `[${ipv6s[0]}]:${port}`
        : undefined;
      throw new Error(formatDirectErrorFriendly(lastDirectErr, hostHint));
    }

    // Stage 3: WebRTC P2P NAT Traversal Direct (tries up to 2 lowest-RTT online relays for signaling)
    if (routeMode === 'auto' || routeMode === 'p2p') {
      const p2pTargets = routeMode === 'p2p' ? candidateRelays : candidateRelays.slice(0, 2);
      const p2pTimeout = routeMode === 'p2p' ? 7000 : autoPublicV4 ? 3000 : 4800;
      let lastP2PErr = '';
      for (let i = 0; i < p2pTargets.length; i++) {
        const ep = p2pTargets[i];
        const label = ep.name?.trim() || ep.url.replace(/^wss?:\/\//i, '');
        this.cb.onStatus?.(
          'connecting',
          p2pTargets.length > 1
            ? `[3/4] 正在尝试 WebRTC P2P 打洞 (${i + 1}/${p2pTargets.length} · ${label})...`
            : '[3/4] 正在尝试 WebRTC P2P 打洞直连...'
        );
        try {
          const p2p = await dialWebRTCP2P(device.id, ep.url, ep.secret, p2pTimeout);
          return { transport: p2p, kind: 'P2P' };
        } catch (e) {
          lastP2PErr = e instanceof Error ? e.message : String(e);
        }
      }
      if (routeMode === 'p2p') {
        throw new Error(`P2P 打洞失败: ${lastP2PErr}`);
      }
    }

    // Stage 4: Guaranteed Overseas VPS Encrypted Relay Fallback with Multi-Relay Failover
    return this.dialRelayTransport(candidateRelays);
  }

  private async dialRelayTransport(candidateRelays: RelayEndpointRef[]): Promise<{
    transport: ClientTransport;
    kind: TransportKind;
    relayName?: string;
    relayUrl?: string;
    directUrl?: string;
    relayEp?: RelayEndpointRef;
  }> {
    const { device, routeMode } = this.params;
    const selfRelayKey = device.self_relay_url ? normalizeRelayKey(device.self_relay_url) : '';
    const relayErrors: string[] = [];
    for (let i = 0; i < candidateRelays.length; i++) {
      const ep = candidateRelays[i];
      const label = ep.name?.trim() || ep.url.replace(/^wss?:\/\//i, '');
      const isSelfDirect = Boolean(selfRelayKey && normalizeRelayKey(ep.url) === selfRelayKey && routeMode !== 'relay');
      this.cb.onStatus?.(
        'connecting',
        isSelfDirect
          ? `正在直连本机节点（${label}）...`
          : candidateRelays.length > 1
          ? `[4/4] 尝试中转 VPS (${i + 1}/${candidateRelays.length} · ${label})...`
          : '[4/4] 切换至海外中转 VPS 加密保底通道...'
      );
      try {
        const httpBase = toHTTPBase(ep.url);
        const resp = await fetchWithTimeout(
          `${httpBase}/api/tunnels`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(ep.secret ? { Authorization: `Bearer ${ep.secret}` } : {}),
            },
            body: JSON.stringify({ device_id: device.id }),
          },
          8000
        );
        if (!resp.ok) {
          const txt = await resp.text();
          throw new Error(`创建隧道失败 (${resp.status}): ${txt || '目标设备离线'}`);
        }
        const { session_id } = (await resp.json()) as { session_id: string };
        const wsBase = toWSBase(ep.url);
        const ws = await openWSWithTimeout(
          `${wsBase}/ws/tunnel?sid=${encodeURIComponent(session_id)}&role=client`,
          10000
        );
        // Connecting to a Relay VPS's own public/TLS endpoint is a direct 1-hop connection (no external hop)!
        return {
          transport: new WSClientTransport(ws),
          kind: isSelfDirect ? 'Direct' : 'Relay',
          relayName: label,
          relayUrl: ep.url,
          relayEp: ep,
        };
      } catch (e) {
        const reason = e instanceof Error ? e.message : String(e);
        relayErrors.push(candidateRelays.length > 1 ? `${label}: ${reason}` : `中转 VPS ${reason}`);
      }
    }

    if (candidateRelays.length === 1) {
      throw new Error(relayErrors[0] || '中转 VPS 连接失败');
    }
    throw new Error(`全部 ${candidateRelays.length} 台中转 VPS 均连接失败（${relayErrors.join('；')}）`);
  }

  private performHandshake(
    transport: ClientTransport,
    kind: TransportKind = 'Relay'
  ): Promise<{ cipher: E2EECipher; earlyPackets: Uint8Array[] }> {
    return new Promise((resolve, reject) => {
      let done = false;
      let respReceived = false;
      const earlyPackets: Uint8Array[] = [];
      const timeoutMs = kind === 'P2P' ? 6000 : 12000;

      const timer = window.setTimeout(() => {
        if (!done) {
          done = true;
          reject(new Error('E2EE 握手超时'));
        }
      }, timeoutMs);

      (async () => {
        try {
          const { initMsg, ctx } = await createClientAuthInit(this.params.accessSecret);
          transport.onMessage(async (data) => {
            if (respReceived) {
              if (data instanceof Uint8Array) {
                earlyPackets.push(data);
              }
              return;
            }
            respReceived = true;
            try {
              const text = typeof data === 'string' ? data : textDec.decode(data);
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
          });
          transport.onClose(() => {
            if (!done) {
              done = true;
              clearTimeout(timer);
              reject(new Error('被控端在握手阶段断开了连接'));
            }
          });
          // Brief 60ms grace on WebRTC P2P so legacy agents (< v1.0.13) finish dc.OnOpen before AuthInit arrives!
          if (kind === 'P2P') {
            await new Promise((r) => window.setTimeout(r, 60));
            if (done || !transport.isOpen()) return;
          }
          transport.sendText(JSON.stringify(initMsg));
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

  private attachRuntimeHandlers(transport: ClientTransport, earlyPackets: Uint8Array[] = []): void {
    this.recvChain = Promise.resolve();

    const enqueueEncrypted = (raw: Uint8Array) => {
      const cipher = this.cipher;
      if (!cipher) return;
      this.recvChain = this.recvChain.then(async () => {
        if (this.transportObj !== transport) return;
        try {
          const pt = await cipher.decrypt(raw);
          if (pt.length > 0) {
            this.handleDecryptedMessage(pt[0], pt.subarray(1));
          }
        } catch (err) {
          console.error('[wangcontrol] decrypt failed:', err);
          this.dropTransportAndReconnect(transport, '加密会话校验异常');
        }
      });
    };

    transport.onMessage((data) => {
      if (data instanceof Uint8Array) {
        enqueueEncrypted(data);
      }
    });

    for (const pkt of earlyPackets) {
      enqueueEncrypted(pkt);
    }

    transport.onClose(() => {
      if (this.transportObj !== transport) return;
      this.transportObj = null;
      this.cipher = null;
      this.clearTimers();
      this.closeCtrlLane();
      if (!this.closedByUser) {
        this.scheduleReconnect('连接已断开');
      }
    });
  }

  private async attachPriorityCtrlLane(ctrlToken: string): Promise<void> {
    if (!ctrlToken || this.ctrlAttaching || this.ctrlTransportObj || this.closedByUser) return;
    const primaryTr = this.transportObj;
    const primaryCipher = this.cipher;
    if (!primaryTr || !primaryCipher || this.transportKind === 'P2P') return;
    if (!this.dialedDirectUrl && !this.dialedRelayEp) return;

    this.ctrlAttaching = true;
    let ctrlTr: ClientTransport | null = null;
    try {
      if (this.dialedDirectUrl) {
        ctrlTr = await openDirectWS(this.dialedDirectUrl, 4500);
      } else if (this.dialedRelayEp) {
        const ep = this.dialedRelayEp;
        const httpBase = toHTTPBase(ep.url);
        const resp = await fetchWithTimeout(
          `${httpBase}/api/tunnels`,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(ep.secret ? { Authorization: `Bearer ${ep.secret}` } : {}),
            },
            body: JSON.stringify({ device_id: this.params.device.id }),
          },
          6000
        );
        if (!resp.ok) {
          throw new Error(`ctrl tunnel create status ${resp.status}`);
        }
        const { session_id } = (await resp.json()) as { session_id: string };
        const wsBase = toWSBase(ep.url);
        const ws = await openWSWithTimeout(
          `${wsBase}/ws/tunnel?sid=${encodeURIComponent(session_id)}&role=client`,
          7000
        );
        ctrlTr = new WSClientTransport(ws);
      }

      if (!ctrlTr || this.closedByUser || this.transportObj !== primaryTr || this.cipher !== primaryCipher) {
        ctrlTr?.close();
        return;
      }

      const subCipher = await primaryCipher.deriveSubCipher('ctrl');
      const earlyPackets: Uint8Array[] = [];
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timer = window.setTimeout(() => {
          if (!settled) {
            settled = true;
            reject(new Error('ctrl attach timeout'));
          }
        }, 6000);
        ctrlTr!.onClose(() => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(new Error('ctrl lane closed during attach'));
          }
        });
        ctrlTr!.onMessage((data) => {
          if (typeof data === 'string' && !settled) {
            try {
              const msg = JSON.parse(data) as { type?: string; ok?: boolean; error?: string };
              if (msg.type === 'ctrl_attached') {
                settled = true;
                clearTimeout(timer);
                if (msg.ok) resolve();
                else reject(new Error(msg.error || 'ctrl attach rejected'));
              }
            } catch {
              // ignore non-json
            }
          } else if (data instanceof Uint8Array) {
            earlyPackets.push(data);
          }
        });
        ctrlTr!.sendText(JSON.stringify({ type: 'ctrl_attach', token: ctrlToken }));
      });

      if (this.closedByUser || this.transportObj !== primaryTr || this.cipher !== primaryCipher || !ctrlTr.isOpen()) {
        ctrlTr.close();
        return;
      }

      const attachedTr = ctrlTr;
      this.ctrlTransportObj = attachedTr;
      this.ctrlCipher = subCipher;
      this.ctrlRecvChain = Promise.resolve();
      this.cb.onDualLaneChange?.(true);

      const enqueueCtrl = (raw: Uint8Array) => {
        this.ctrlRecvChain = this.ctrlRecvChain.then(async () => {
          if (this.ctrlTransportObj !== attachedTr) return;
          try {
            const pt = await subCipher.decrypt(raw);
            if (pt.length > 0) {
              this.handleDecryptedMessage(pt[0], pt.subarray(1));
            }
          } catch (err) {
            console.warn('[wangcontrol] ctrl lane decrypt failed (falling back to primary):', err);
            if (this.ctrlTransportObj === attachedTr) {
              this.closeCtrlLane();
            }
          }
        });
      };

      attachedTr.onMessage((data) => {
        if (data instanceof Uint8Array) {
          enqueueCtrl(data);
        }
      });
      attachedTr.onClose(() => {
        if (this.ctrlTransportObj === attachedTr) {
          this.closeCtrlLane();
        }
      });
      for (const pkt of earlyPackets) {
        enqueueCtrl(pkt);
      }
    } catch {
      try {
        ctrlTr?.close();
      } catch {
        // ignore
      }
    } finally {
      this.ctrlAttaching = false;
    }
  }

  private handleDecryptedMessage(msgType: number, payload: Uint8Array): void {
    this.lastActivityAt = Date.now();
    this.missedPings = 0;
    switch (msgType) {
      case MsgType.Frame: {
        const pkt = decodeFramePacket(payload);
        if (pkt) {
          this.cb.onFrame?.(pkt);
          this.sendRaw(encodeFrameAck(pkt.seq));
        }
        break;
      }
      case MsgType.H264Frame: {
        const pkt = decodeH264FramePacket(payload);
        if (pkt) {
          this.cb.onH264Frame?.(pkt);
          this.sendRaw(encodeFrameAck(pkt.seq));
        }
        break;
      }
      case MsgType.AudioFrame: {
        const pkt = decodeAudioFrame(payload);
        if (pkt) {
          this.cb.onAudioFrame?.(pkt);
        }
        break;
      }
      case MsgType.HostInfo: {
        const info = decodeJSONPayload<HostInfo>(payload);
        if (info.ctrl_token && (this.cb.onFrame || this.cb.onH264Frame || this.cb.onTermData)) {
          void this.attachPriorityCtrlLane(info.ctrl_token);
        }
        this.cb.onHostInfo?.(info);
        break;
      }
      case MsgType.Clipboard: {
        const msg = decodeJSONPayload<ClipboardPayload>(payload);
        if (msg.text || msg.image_base64 || (msg.files && msg.files.length > 0)) {
          this.cb.onClipboard?.(msg);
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
      case MsgType.FileChunkAck: {
        const ack = decodeFileChunkAck(payload);
        if (ack) {
          this.cb.onFileChunkAck?.(ack);
        }
        break;
      }
      case MsgType.FileDownloadBin: {
        const pkt = decodeFileDownloadBin(payload);
        if (pkt) {
          this.cb.onFileDownloadBin?.(pkt);
        }
        break;
      }
      case MsgType.ControlResp: {
        const resp = decodeJSONPayload<ControlResp>(payload);
        if (resp.op === 'session_taken_over') {
          this.closedByUser = true;
          this.clearTimers();
          this.closeCtrlLane();
          if (this.transportObj) {
            this.transportObj.close();
            this.transportObj = null;
          }
          this.cipher = null;
          this.cb.onStatus?.('taken_over', resp.message || '此主机已由另一台控制端接管', this.transportKind);
          return;
        }
        this.cb.onControlResp?.(resp);
        break;
      }
      case MsgType.Pong: {
        const msg = decodeJSONPayload<{ ts: number }>(payload);
        if (msg.ts) {
          const entry = this.pendingPings.get(msg.ts);
          this.pendingPings.delete(msg.ts);
          const rawRtt =
            entry !== undefined
              ? Math.max(1, Math.round(performance.now() - entry.sentAt))
              : Math.max(1, Date.now() - msg.ts);
          entry?.resolve?.(rawRtt);
          this.latencySamples.push(rawRtt);
          if (this.latencySamples.length > 3) {
            this.latencySamples.shift();
          }
          const sorted = [...this.latencySamples].sort((a, b) => a - b);
          const medianRtt = sorted[Math.floor(sorted.length / 2)];
          this.cb.onLatency?.(medianRtt, rawRtt);
        }
        break;
      }
      case MsgType.TunnelReady: {
        this.cb.onTunnelReady?.(decodeJSONPayload<TunnelReadyMsg>(payload));
        break;
      }
      case MsgType.TunnelData: {
        const decoded = decodeTunnelData(payload);
        if (decoded) {
          this.cb.onTunnelData?.(decoded.id, decoded.data);
        }
        break;
      }
      case MsgType.TunnelClose: {
        this.cb.onTunnelClose?.(decodeJSONPayload<TunnelCloseMsg>(payload));
        break;
      }
    }
  }

  private sendRaw(plaintext: Uint8Array): void {
    if (
      plaintext.length > 0 &&
      isClientPriorityMsgType(plaintext[0]) &&
      this.ctrlTransportObj &&
      this.ctrlCipher &&
      this.ctrlTransportObj.isOpen()
    ) {
      const ctrlTr = this.ctrlTransportObj;
      const ctrlCipher = this.ctrlCipher;
      void ctrlCipher.encryptOrdered(plaintext, (ct) => {
        if (ctrlTr.isOpen()) {
          ctrlTr.sendBinary(ct);
        } else if (this.transportObj && this.cipher && this.transportObj.isOpen()) {
          // Ctrl lane closed mid-encryption: resend seamlessly over primary lane
          const fallbackTr = this.transportObj;
          const fallbackCipher = this.cipher;
          void fallbackCipher.encryptOrdered(plaintext, (fct) => {
            if (fallbackTr.isOpen()) {
              fallbackTr.sendBinary(fct);
            }
          });
        }
      });
      return;
    }
    const tr = this.transportObj;
    const cipher = this.cipher;
    if (!tr || !cipher || !tr.isOpen()) return;
    void cipher.encryptOrdered(plaintext, (ct) => {
      if (tr.isOpen()) {
        tr.sendBinary(ct);
      }
    });
  }

  private sendSinglePing(timeoutMs = 2500): Promise<number | null> {
    if (!this.transportObj || !this.cipher || !this.transportObj.isOpen()) {
      return Promise.resolve(null);
    }
    const id = Date.now() * 100 + (++this.pingSeq % 100);
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.pendingPings.delete(id);
        resolve(null);
      }, timeoutMs);
      this.pendingPings.set(id, {
        sentAt: performance.now(),
        resolve: (rtt) => {
          clearTimeout(timer);
          resolve(rtt);
        },
      });
      if (this.pendingPings.size > 16) {
        const oldest = this.pendingPings.keys().next().value;
        if (oldest !== undefined) this.pendingPings.delete(oldest);
      }
      this.sendJSON(MsgType.Ping, { ts: id });
    });
  }

  private startPingLoop(): void {
    const sendPing = () => {
      const tr = this.transportObj;
      if (!tr || !tr.isOpen()) return;
      void this.sendSinglePing(2500).then((rtt) => {
        if (this.transportObj !== tr || this.closedByUser) return;
        if (rtt !== null) {
          this.missedPings = 0;
          return;
        }
        // If frames or other encrypted packets arrived recently, don't treat a single slow pong as dead
        if (Date.now() - this.lastActivityAt < 3500) {
          this.missedPings = 0;
          return;
        }
        this.missedPings += 1;
        if (this.missedPings >= 2) {
          // Half-open dead socket (e.g. Wi-Fi -> 5G hotspot or Mac sleep/wake):
          // force close & explicitly trigger auto-reconnect so it immediately fails over!
          this.dropTransportAndReconnect(tr, '连接心跳超时');
        }
      });
    };
    sendPing();
    this.pingTimer = window.setInterval(sendPing, 2000);
  }

  public async measureLatencyBurst(count = 3): Promise<{
    min: number;
    avg: number;
    median: number;
    max: number;
    samples: number[];
  } | null> {
    const samples: number[] = [];
    for (let i = 0; i < count; i++) {
      const rtt = await this.sendSinglePing(2000);
      if (rtt !== null) {
        samples.push(rtt);
      }
      if (i < count - 1) {
        await new Promise((r) => window.setTimeout(r, 90));
      }
    }
    if (samples.length === 0) return null;
    this.latencySamples = samples.slice(-3);
    const sorted = [...samples].sort((a, b) => a - b);
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    const median = sorted[Math.floor(sorted.length / 2)];
    const avg = Math.max(1, Math.round(samples.reduce((a, b) => a + b, 0) / samples.length));
    this.cb.onLatency?.(median, samples[samples.length - 1]);
    return { min, avg, median, max, samples };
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

  public sendClipboard(payload: ClipboardPayload | string): void {
    if (typeof payload === 'string') {
      this.sendJSON(MsgType.Clipboard, { text: payload });
    } else {
      this.sendJSON(MsgType.Clipboard, payload);
    }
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

  public sendFileChunkBin(seq: number, transferId: string, chunk: Uint8Array): void {
    this.sendRaw(encodeFileChunkBin(seq, transferId, chunk));
  }

  public sendFileChunkAck(seq: number, ok: boolean, transferId: string, errMsg = ''): void {
    this.sendRaw(encodeFileChunkAck(seq, ok, transferId, errMsg));
  }

  public updateAccessSecret(secret: string): void {
    this.params.accessSecret = secret;
  }

  public updateDevice(device: DeviceInfo): void {
    this.params.device = device;
  }

  public requestRotateSecret(reqId: string, newSecret: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'rotate_secret',
      new_secret: newSecret,
    });
  }

  public requestRenameDevice(reqId: string, newName: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'rename_device',
      new_name: newName,
    });
  }

  public requestSelfUninstall(reqId: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'self_uninstall',
    });
  }

  public requestSyncRelays(
    reqId: string,
    relays: Array<{ url: string; secret: string }>,
    keepLoopback = true
  ): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'sync_relays',
      relays,
      keep_loopback: keepLoopback,
    });
  }

  public requestAgentUpgrade(githubRepo: string, githubToken: string, force = false, reqId?: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId || `upg-${Date.now()}`,
      op: 'upgrade',
      github_repo: githubRepo,
      github_token: githubToken,
      force,
    });
  }

  public requestGetDisplayScale(reqId: string, displayIndex: number): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'get_display_scale',
      display_index: displayIndex,
    });
  }

  public requestSysStats(reqId: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'sys_stats',
    });
  }

  public requestLanNetworkInfo(reqId: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'lan_network_info',
    });
  }

  public sendTunnelOpen(id: number, target: string): void {
    this.sendJSON(MsgType.TunnelOpen, { id, target });
  }

  public sendTunnelData(id: number, data: Uint8Array): void {
    this.sendRaw(encodeTunnelData(id, data));
  }

  public sendTunnelClose(id: number, reason = 'client_closed'): void {
    this.sendJSON(MsgType.TunnelClose, { id, reason });
  }

  public requestSetTrafficConfig(reqId: string, cfg: TrafficConfigUpdate): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'set_traffic_config',
      traffic_config: cfg,
    });
  }

  public requestTrafficReport(reqId: string, year?: number, iface?: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'traffic_report',
      traffic_year: year || 0,
      traffic_interface: iface || '',
    });
  }

  public requestSetProbeTargets(reqId: string, targets: ProbeTargetSpec[]): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'set_probe_targets',
      probe_targets: targets,
    });
  }

  public requestSetDisplayScale(reqId: string, displayIndex: number, scalePercent: number): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'set_display_scale',
      display_index: displayIndex,
      scale_percent: scalePercent,
    });
  }

  public requestInspectRelayEnv(reqId: string): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'inspect_relay_env',
    });
  }

  public requestPromoteRelay(
    reqId: string,
    opts: {
      domain?: string;
      relayPort?: number;
      tlsPort?: number;
      relaySecret?: string;
      certPath?: string;
      keyPath?: string;
      githubRepo?: string;
      githubToken?: string;
    }
  ): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'promote_relay',
      relay_domain: (opts.domain || '').trim(),
      relay_port: opts.relayPort || 0,
      tls_port: opts.tlsPort || 0,
      relay_secret: (opts.relaySecret || '').trim(),
      tls_cert_path: (opts.certPath || '').trim(),
      tls_key_path: (opts.keyPath || '').trim(),
      github_repo: (opts.githubRepo || '').trim(),
      github_token: (opts.githubToken || '').trim(),
    });
  }

  public requestDemoteRelay(reqId: string, fallbackRelays: Array<{ url: string; secret: string }>): void {
    this.sendJSON(MsgType.ControlReq, {
      req_id: reqId,
      op: 'demote_relay',
      relays: fallbackRelays,
    });
  }
}

export interface AgentUpgradeOutcome {
  ok: boolean;
  updated?: boolean;
  restarting?: boolean;
  version?: string;
  message?: string;
  error?: string;
}

// runHeadlessAgentUpgrade opens a silent, video-paused E2EE control session to an
// offline-tab host (using its saved access secret), triggers remote self-upgrade,
// waits for the agent's confirmation, and cleanly disconnects without opening a UI tab.
export function runHeadlessAgentUpgrade(params: {
  device: DeviceInfo;
  accessSecret: string;
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEndpointRef[];
  directEndpoint?: string;
  relayLatencyByUrl?: Record<string, number>;
  githubRepo: string;
  githubToken: string;
  force?: boolean;
  targetVersion?: string;
  getLiveVersion?: () => string;
  onStage?: (stage: 'connecting' | 'upgrading') => void;
}): Promise<AgentUpgradeOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let upgradeSent = false;
    let reconnectRetries = 0;
    const reqId = `bupg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let sess: WangControlSession | null = null;
    let versionPollTimer: number | null = null;
    let postSendGraceTimer: number | null = null;
    const initialVer = normalizeVersion(params.device.version);
    const targetVer = normalizeVersion(params.targetVersion);

    const checkConfirmedVersion = (candidate?: string): string | null => {
      const norm = normalizeVersion(candidate);
      if (!norm) return null;
      if (targetVer) {
        return compareVersions(norm, targetVer) >= 0 ? norm : null;
      }
      if (initialVer) {
        return compareVersions(norm, initialVer) > 0 ? norm : null;
      }
      return null;
    };

    const finish = (outcome: AgentUpgradeOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (postSendGraceTimer !== null) {
        window.clearTimeout(postSendGraceTimer);
        postSendGraceTimer = null;
      }
      if (versionPollTimer !== null) {
        window.clearInterval(versionPollTimer);
        versionPollTimer = null;
      }
      try {
        sess?.disconnect();
      } catch {
        // ignore
      }
      sess = null;
      resolve(outcome);
    };

    const startVersionWatcher = () => {
      if (versionPollTimer !== null || !params.getLiveVersion) return;
      versionPollTimer = window.setInterval(() => {
        if (settled) return;
        const confirmed = checkConfirmedVersion(params.getLiveVersion?.());
        if (confirmed) {
          finish({
            ok: true,
            updated: true,
            restarting: false,
            version: confirmed,
            message: `已确认升级至 v${confirmed}`,
          });
        }
      }, 1500);
    };

    const timer = window.setTimeout(() => {
      const confirmed = checkConfirmedVersion(params.getLiveVersion?.());
      if (confirmed) {
        finish({
          ok: true,
          updated: true,
          restarting: false,
          version: confirmed,
          message: `已确认升级至 v${confirmed}`,
        });
        return;
      }
      finish({ ok: false, error: '等待远程主机升级超时（150s）' });
    }, 150000);

    params.onStage?.('connecting');
    sess = new WangControlSession(
      {
        device: params.device,
        accessSecret: params.accessSecret,
        relayUrl: params.relayUrl,
        relaySecret: params.relaySecret,
        relays: params.relays,
        directEndpoint: params.directEndpoint,
        relayLatencyByUrl: params.relayLatencyByUrl,
        routeMode: 'auto',
      },
      {
        onStatus: (st, detail) => {
          if (settled) return;
          if (st === 'connected' && !upgradeSent) {
            upgradeSent = true;
            params.onStage?.('upgrading');
            startVersionWatcher();
            sess?.sendConfig({
              display_index: 0,
              quality: 48,
              max_fps: 1,
              scale: 1,
              pause_video: true,
            });
            sess?.requestAgentUpgrade(params.githubRepo, params.githubToken, Boolean(params.force), reqId);
            return;
          }
          if (st === 'error') {
            const confirmed = upgradeSent ? checkConfirmedVersion(params.getLiveVersion?.()) : null;
            if (confirmed) {
              finish({
                ok: true,
                updated: true,
                restarting: false,
                version: confirmed,
                message: `已确认升级至 v${confirmed}`,
              });
              return;
            }
            const isAuthErr = /密钥|密码|auth|secret|denied/i.test(detail || '');
            // If the upgrade command was already sent and the link errored (e.g. relay restarted while
            // the remote agent was applying the binary), hold a 40s grace window for live heartbeat
            // version confirmation instead of flashing a false failure!
            if (upgradeSent && !isAuthErr && params.getLiveVersion) {
              if (postSendGraceTimer === null) {
                postSendGraceTimer = window.setTimeout(() => {
                  const lateVer = checkConfirmedVersion(params.getLiveVersion?.());
                  if (lateVer) {
                    finish({
                      ok: true,
                      updated: true,
                      restarting: false,
                      version: lateVer,
                      message: `已确认升级至 v${lateVer}`,
                    });
                  } else {
                    finish({ ok: false, error: detail || '远程主机连接中断，未检测到新版本上线' });
                  }
                }, 40000);
              }
              return;
            }
            finish({ ok: false, error: detail || '连接远程主机失败' });
            return;
          }
          if (st === 'reconnecting' && !upgradeSent) {
            // Allow up to 2 automatic reconnect / relay-failover attempts before giving up
            // so a transient relay restart never aborts a pending upgrade handshake.
            reconnectRetries += 1;
            if (reconnectRetries >= 3) {
              finish({ ok: false, error: detail || '无法连接到远程主机' });
            }
          }
        },
        onHostInfo: (info) => {
          if (settled || !upgradeSent) return;
          const confirmed = checkConfirmedVersion(info?.agent_version);
          if (confirmed) {
            finish({
              ok: true,
              updated: true,
              restarting: false,
              version: confirmed,
              message: `已确认升级至 v${confirmed}`,
            });
          }
        },
        onControlResp: (resp) => {
          if (settled) return;
          if (resp.req_id === reqId || resp.op === 'upgrade') {
            finish({
              ok: resp.ok,
              updated: resp.updated,
              restarting: resp.restarting,
              version: resp.version,
              message: resp.message,
              error: resp.error,
            });
          }
        },
      }
    );
    void sess.connect();
  });
}

export interface AgentRenameOutcome {
  ok: boolean;
  deviceName?: string;
  message?: string;
  error?: string;
  unsupported?: boolean;
}

// runHeadlessAgentRename opens a short-lived, video-paused E2EE control session to a host
// whose tab is not currently open, sends `rename_device`, waits for confirmation, and closes cleanly.
export function runHeadlessAgentRename(params: {
  device: DeviceInfo;
  accessSecret: string;
  newName: string;
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEndpointRef[];
}): Promise<AgentRenameOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let sent = false;
    const reqId = `bren-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let sess: WangControlSession | null = null;

    const finish = (outcome: AgentRenameOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        sess?.disconnect();
      } catch {
        // ignore
      }
      sess = null;
      resolve(outcome);
    };

    const timer = window.setTimeout(() => {
      finish({ ok: false, error: '连接远程主机重命名超时（15s）' });
    }, 15000);

    sess = new WangControlSession(
      {
        device: params.device,
        accessSecret: params.accessSecret,
        relayUrl: params.relayUrl,
        relaySecret: params.relaySecret,
        relays: params.relays,
        routeMode: 'auto',
      },
      {
        onStatus: (st, detail) => {
          if (settled) return;
          if (st === 'connected' && !sent) {
            sent = true;
            sess?.sendConfig({
              display_index: 0,
              quality: 48,
              max_fps: 1,
              scale: 1,
              pause_video: true,
            });
            sess?.requestRenameDevice(reqId, params.newName);
            return;
          }
          if (st === 'error') {
            finish({ ok: false, error: detail || '连接远程主机失败（请检查访问密钥是否正确）' });
            return;
          }
          if (st === 'reconnecting' && !sent) {
            finish({ ok: false, error: detail || '无法连接到远程主机' });
          }
        },
        onControlResp: (resp) => {
          if (settled) return;
          if (resp.req_id === reqId || resp.op === 'rename_device') {
            const rawErr = resp.error || '';
            if (!resp.ok && rawErr.includes('unsupported control op')) {
              finish({
                ok: false,
                unsupported: true,
                error: '该主机被控端版本较旧，请先在「设置 → 软件更新」一键升级后再远程改名',
              });
              return;
            }
            finish({
              ok: resp.ok,
              deviceName: resp.device_name,
              message: resp.message,
              error: rawErr || undefined,
            });
          }
        },
      }
    );
    void sess.connect();
  });
}

export interface HeadlessRelaySyncOutcome {
  ok: boolean;
  message?: string;
  error?: string;
}

// runHeadlessRelaySync opens a brief, video-paused E2EE control session to an online host whose tab
// is not currently open, pushes its exact allowed relay list (and keep_loopback policy), waits for
// hot-reload confirmation, and disconnects cleanly.
export function runHeadlessRelaySync(params: {
  device: DeviceInfo;
  accessSecret: string;
  dialRelayUrl: string;
  dialRelaySecret: string;
  dialRelays?: RelayEndpointRef[];
  directEndpoint?: string;
  relayLatencyByUrl?: Record<string, number>;
  targetRelays: Array<{ url: string; secret: string }>;
  keepLoopback?: boolean;
}): Promise<HeadlessRelaySyncOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let sent = false;
    const reqId = `bsync-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let sess: WangControlSession | null = null;

    const finish = (outcome: HeadlessRelaySyncOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        sess?.disconnect();
      } catch {
        // ignore
      }
      sess = null;
      resolve(outcome);
    };

    const timer = window.setTimeout(() => {
      finish({ ok: false, error: '连接超时（15s）' });
    }, 15000);

    sess = new WangControlSession(
      {
        device: params.device,
        accessSecret: params.accessSecret,
        relayUrl: params.dialRelayUrl,
        relaySecret: params.dialRelaySecret,
        relays: params.dialRelays,
        directEndpoint: params.directEndpoint,
        relayLatencyByUrl: params.relayLatencyByUrl,
        routeMode: 'auto',
      },
      {
        onStatus: (st, detail) => {
          if (settled) return;
          if (st === 'connected' && !sent) {
            sent = true;
            sess?.sendConfig({
              display_index: 0,
              quality: 48,
              max_fps: 1,
              scale: 1,
              pause_video: true,
            });
            sess?.requestSyncRelays(reqId, params.targetRelays, params.keepLoopback ?? true);
            return;
          }
          if (st === 'error') {
            finish({ ok: false, error: detail || '认证或连接失败（请核对访问密钥）' });
            return;
          }
          if (st === 'reconnecting' && !sent) {
            finish({ ok: false, error: detail || '无法连接到该主机' });
          }
        },
        onControlResp: (resp) => {
          if (settled) return;
          if (resp.req_id === reqId || resp.op === 'sync_relays') {
            const rawErr = resp.error || '';
            const friendlyErr = rawErr.includes('unsupported control op')
              ? '被控端版本较旧，请先升级'
              : rawErr;
            finish({
              ok: resp.ok,
              message: resp.message,
              error: friendlyErr || undefined,
            });
          }
        },
      }
    );
    void sess.connect();
  });
}

export interface RelayEnvInspectOutcome {
  ok: boolean;
  env?: RelayEnvInfo;
  error?: string;
  unsupported?: boolean;
}

export function runHeadlessInspectRelayEnv(params: {
  device: DeviceInfo;
  accessSecret: string;
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEndpointRef[];
  directEndpoint?: string;
  signal?: AbortSignal;
}): Promise<RelayEnvInspectOutcome> {
  return new Promise((resolve) => {
    if (params.signal?.aborted) {
      resolve({ ok: false, error: '已取消检测' });
      return;
    }
    let settled = false;
    let sent = false;
    const reqId = `benv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let sess: WangControlSession | null = null;

    const onAbort = () => {
      finish({ ok: false, error: '已取消检测' });
    };

    const finish = (outcome: RelayEnvInspectOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      params.signal?.removeEventListener('abort', onAbort);
      try {
        sess?.disconnect();
      } catch {
        // ignore
      }
      sess = null;
      resolve(outcome);
    };

    params.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = window.setTimeout(() => {
      finish({ ok: false, error: '检测本机证书环境超时' });
    }, 15000);

    sess = new WangControlSession(
      {
        device: params.device,
        accessSecret: params.accessSecret,
        relayUrl: params.relayUrl,
        relaySecret: params.relaySecret,
        relays: params.relays,
        directEndpoint: params.directEndpoint,
        routeMode: 'auto',
      },
      {
        onStatus: (st, detail) => {
          if (settled) return;
          if (st === 'connected' && !sent) {
            sent = true;
            sess?.sendConfig({
              display_index: 0,
              quality: 48,
              max_fps: 1,
              scale: 1,
              pause_video: true,
            });
            sess?.requestInspectRelayEnv(reqId);
            return;
          }
          if (st === 'error') {
            finish({ ok: false, error: detail || '连接远程主机失败' });
            return;
          }
          if (st === 'reconnecting' && !sent) {
            finish({ ok: false, error: detail || '无法连接到远程主机' });
          }
        },
        onControlResp: (resp) => {
          if (settled) return;
          if (resp.req_id === reqId || resp.op === 'inspect_relay_env') {
            const rawErr = resp.error || '';
            if (!resp.ok && rawErr.includes('unsupported control op')) {
              finish({ ok: false, unsupported: true, error: rawErr });
              return;
            }
            finish({
              ok: Boolean(resp.ok && resp.relay_env),
              env: resp.relay_env,
              error: rawErr || undefined,
            });
          }
        },
      }
    );
    void sess.connect();
  });
}

export interface RelayRoleSwitchOutcome {
  ok: boolean;
  relayUrl?: string;
  relaySecret?: string;
  isRelayHost?: boolean;
  tlsEnabled?: boolean;
  relayCount?: number;
  message?: string;
  error?: string;
  unsupported?: boolean;
}

export function runHeadlessRelayRoleSwitch(params: {
  device: DeviceInfo;
  accessSecret: string;
  action: 'promote' | 'demote';
  domain?: string;
  relayPort?: number;
  tlsPort?: number;
  relaySecretForNew?: string;
  certPath?: string;
  keyPath?: string;
  fallbackRelays?: Array<{ url: string; secret: string }>;
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEndpointRef[];
  directEndpoint?: string;
  githubRepo?: string;
  githubToken?: string;
  onStage?: (stage: 'connecting' | 'working') => void;
}): Promise<RelayRoleSwitchOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let sent = false;
    const reqId = `brole-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let sess: WangControlSession | null = null;
    const wantOp = params.action === 'promote' ? 'promote_relay' : 'demote_relay';
    const timeoutMs = params.action === 'promote' ? 100000 : 25000;

    const finish = (outcome: RelayRoleSwitchOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        sess?.disconnect();
      } catch {
        // ignore
      }
      sess = null;
      resolve(outcome);
    };

    const timer = window.setTimeout(() => {
      finish({
        ok: false,
        error:
          params.action === 'promote'
            ? '部署中转服务超时（100s），请检查主机网络或稍后重试'
            : '取消中转服务超时（25s），请稍后重试',
      });
    }, timeoutMs);

    params.onStage?.('connecting');
    sess = new WangControlSession(
      {
        device: params.device,
        accessSecret: params.accessSecret,
        relayUrl: params.relayUrl,
        relaySecret: params.relaySecret,
        relays: params.relays,
        directEndpoint: params.directEndpoint,
        routeMode: 'auto',
      },
      {
        onStatus: (st, detail) => {
          if (settled) return;
          if (st === 'connected' && !sent) {
            sent = true;
            params.onStage?.('working');
            sess?.sendConfig({
              display_index: 0,
              quality: 48,
              max_fps: 1,
              scale: 1,
              pause_video: true,
            });
            if (params.action === 'promote') {
              sess?.requestPromoteRelay(reqId, {
                domain: params.domain,
                relayPort: params.relayPort,
                tlsPort: params.tlsPort,
                relaySecret: params.relaySecretForNew,
                certPath: params.certPath,
                keyPath: params.keyPath,
                githubRepo: params.githubRepo,
                githubToken: params.githubToken,
              });
            } else {
              sess?.requestDemoteRelay(reqId, params.fallbackRelays || []);
            }
            return;
          }
          if (st === 'error') {
            finish({ ok: false, error: detail || '连接远程主机失败（请检查访问密钥是否正确）' });
            return;
          }
          if (st === 'reconnecting' && !sent) {
            finish({ ok: false, error: detail || '无法连接到远程主机' });
          }
        },
        onControlResp: (resp) => {
          if (settled) return;
          if (resp.req_id === reqId || resp.op === wantOp) {
            const rawErr = resp.error || '';
            if (!resp.ok && rawErr.includes('unsupported control op')) {
              finish({
                ok: false,
                unsupported: true,
                error: '该主机被控端版本较旧，请先在「设置 → 软件更新」一键升级至 v1.0.2 后再切换中转角色',
              });
              return;
            }
            finish({
              ok: resp.ok,
              relayUrl: resp.relay_url,
              relaySecret: resp.relay_secret,
              isRelayHost: resp.is_relay_host,
              tlsEnabled: resp.tls_enabled,
              relayCount: resp.relay_count,
              message: resp.message,
              error: rawErr || undefined,
            });
          }
        },
      }
    );
    void sess.connect();
  });
}

export function runHeadlessSetProbeTargets(params: {
  device: DeviceInfo;
  accessSecret: string;
  targets: ProbeTargetSpec[];
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEndpointRef[];
}): Promise<{ ok: boolean; message?: string; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let sent = false;
    const reqId = `bprb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let sess: WangControlSession | null = null;

    const finish = (outcome: { ok: boolean; message?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        sess?.disconnect();
      } catch {
        // ignore
      }
      sess = null;
      resolve(outcome);
    };

    const timer = window.setTimeout(() => {
      finish({ ok: false, error: '连接超时' });
    }, 14000);

    sess = new WangControlSession(
      {
        device: params.device,
        accessSecret: params.accessSecret,
        relayUrl: params.relayUrl,
        relaySecret: params.relaySecret,
        relays: params.relays,
        routeMode: 'auto',
      },
      {
        onStatus: (st, detail) => {
          if (settled) return;
          if (st === 'connected' && !sent) {
            sent = true;
            sess?.sendConfig({
              display_index: 0,
              quality: 48,
              max_fps: 1,
              scale: 1,
              pause_video: true,
            });
            sess?.requestSetProbeTargets(reqId, params.targets);
            return;
          }
          if (st === 'error') {
            finish({ ok: false, error: detail || '连接失败' });
            return;
          }
          if (st === 'reconnecting' && !sent) {
            finish({ ok: false, error: detail || '无法连接' });
          }
        },
        onControlResp: (resp) => {
          if (settled) return;
          if (resp.req_id === reqId || resp.op === 'set_probe_targets') {
            finish({ ok: resp.ok, message: resp.message, error: resp.error });
          }
        },
      }
    );
    void sess.connect();
  });
}

export interface AgentUninstallOutcome {
  ok: boolean;
  message?: string;
  error?: string;
  unsupported?: boolean;
}

export function runHeadlessSelfUninstall(params: {
  device: DeviceInfo;
  accessSecret: string;
  relayUrl: string;
  relaySecret: string;
  relays?: RelayEndpointRef[];
  directEndpoint?: string;
  relayLatencyByUrl?: Record<string, number>;
}): Promise<AgentUninstallOutcome> {
  return new Promise((resolve) => {
    let settled = false;
    let sent = false;
    let disconnectGraceTimer: number | null = null;
    const reqId = `buninst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    let sess: WangControlSession | null = null;

    const finish = (outcome: AgentUninstallOutcome) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (disconnectGraceTimer !== null) {
        window.clearTimeout(disconnectGraceTimer);
        disconnectGraceTimer = null;
      }
      try {
        sess?.disconnect();
      } catch {
        // ignore
      }
      sess = null;
      resolve(outcome);
    };

    const timer = window.setTimeout(() => {
      finish({ ok: false, error: '连接远程主机卸载超时（18s）' });
    }, 18000);

    sess = new WangControlSession(
      {
        device: params.device,
        accessSecret: params.accessSecret,
        relayUrl: params.relayUrl,
        relaySecret: params.relaySecret,
        relays: params.relays,
        directEndpoint: params.directEndpoint,
        relayLatencyByUrl: params.relayLatencyByUrl,
        routeMode: 'auto',
      },
      {
        onStatus: (st, detail) => {
          if (settled) return;
          if (st === 'connected' && !sent) {
            sent = true;
            sess?.sendConfig({
              display_index: 0,
              quality: 48,
              max_fps: 1,
              scale: 1,
              pause_video: true,
            });
            sess?.requestSelfUninstall(reqId);
            return;
          }
          if (st === 'error') {
            if (sent && !/密钥|密码|auth|secret|denied/i.test(detail || '')) {
              if (disconnectGraceTimer === null) {
                disconnectGraceTimer = window.setTimeout(() => {
                  finish({ ok: true, message: '已向远程主机下发卸载指令，被控端正在停止并清理服务' });
                }, 400);
              }
              return;
            }
            finish({ ok: false, error: detail || '连接远程主机失败（请检查访问密钥是否正确）' });
            return;
          }
          if (st === 'reconnecting') {
            if (!sent) {
              finish({ ok: false, error: detail || '无法连接到远程主机' });
            } else if (disconnectGraceTimer === null) {
              disconnectGraceTimer = window.setTimeout(() => {
                finish({ ok: true, message: '已向远程主机下发卸载指令，被控端正在停止并清理服务' });
              }, 400);
            }
          }
        },
        onControlResp: (resp) => {
          if (settled) return;
          if (resp.req_id === reqId || resp.op === 'self_uninstall') {
            const rawErr = resp.error || '';
            if (!resp.ok && rawErr.includes('unsupported control op')) {
              finish({
                ok: false,
                unsupported: true,
                error: '该主机被控端版本低于 v1.4.4，不支持远程一键卸载',
              });
              return;
            }
            finish({
              ok: resp.ok,
              message: resp.message,
              error: rawErr || undefined,
            });
          }
        },
      }
    );
    void sess.connect();
  });
}

// Best-effort purge of an uninstalled device record from all enabled relays (v1.4.4+ relays support DELETE /api/devices?id=...).
export async function purgeDeviceFromRelays(
  deviceId: string,
  relays: RelayEndpointRef[]
): Promise<void> {
  if (!deviceId || relays.length === 0) return;
  await Promise.all(
    relays.map(async (ep) => {
      if (!ep.url?.trim()) return;
      try {
        const httpBase = toHTTPBase(ep.url);
        await fetchWithTimeout(
          `${httpBase}/api/devices?id=${encodeURIComponent(deviceId)}`,
          {
            method: 'DELETE',
            headers: {
              ...(ep.secret ? { Authorization: `Bearer ${ep.secret}`, 'X-Relay-Secret': ep.secret } : {}),
            },
          },
          4000
        );
      } catch {
        // Older relays or temporarily unreachable nodes are safely ignored
      }
    })
  );
}
