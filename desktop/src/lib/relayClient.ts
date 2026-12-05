import { DeviceInfo, RelayEndpointRef } from './protocol';
import { RelayEntry } from '../types';

export function normalizeRelayKey(rawUrl: string): string {
  let u = (rawUrl || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (u.startsWith('https://')) u = 'wss://' + u.slice(8);
  else if (u.startsWith('http://')) u = 'ws://' + u.slice(7);
  else if (!u.startsWith('ws://') && !u.startsWith('wss://')) u = 'ws://' + u;
  return u.toLowerCase();
}

export function resolveRelayList(
  relays: RelayEntry[] | undefined,
  legacyUrl: string,
  legacySecret: string
): RelayEntry[] {
  if (Array.isArray(relays)) {
    return relays.map((r, i) => ({
      id: r.id || `relay-${i + 1}`,
      name: typeof r.name === 'string' ? r.name : '',
      url: typeof r.url === 'string' ? r.url : '',
      secret: typeof r.secret === 'string' ? r.secret : '',
      enabled: r.enabled !== false,
    }));
  }
  const trimmed = (legacyUrl || '').trim();
  if (!trimmed) return [];
  // Support legacy comma-separated URLs if user ever entered them
  const parts = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return parts.map((url, idx) => ({
    id: idx === 0 ? 'relay-primary' : `relay-${idx + 1}`,
    name: idx === 0 ? '主中继' : `备用中继 #${idx + 1}`,
    url,
    secret: legacySecret || '',
    enabled: true,
  }));
}

export function getEnabledRelays(settings: {
  relays?: RelayEntry[];
  relayUrl: string;
  relaySecret: string;
}): RelayEntry[] {
  const list = resolveRelayList(settings.relays, settings.relayUrl, settings.relaySecret);
  const seen = new Set<string>();
  const out: RelayEntry[] = [];
  for (const entry of list) {
    if (!entry.enabled) continue;
    const url = entry.url.trim();
    if (!url) continue;
    const key = normalizeRelayKey(url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...entry, url });
  }
  return out;
}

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

export interface RelayNodeStatus {
  connected: boolean;
  text: string;
}

export class MultiRelayPool {
  private subscribers: Array<{ entry: RelayEntry; sub: RelaySubscriber }> = [];
  private devicesByRelay = new Map<string, DeviceInfo[]>();
  private statusByRelay = new Map<string, RelayNodeStatus>();
  private stopped = false;

  constructor(
    private readonly entries: RelayEntry[],
    private readonly onDevices: (devices: DeviceInfo[]) => void,
    private readonly onStatus: (
      anyConnected: boolean,
      summary: string,
      byId: Record<string, RelayNodeStatus>
    ) => void
  ) {}

  public start(): void {
    this.stopped = false;
    this.devicesByRelay.clear();
    this.statusByRelay.clear();

    if (this.entries.length === 0) {
      this.onDevices([]);
      this.onStatus(false, '未配置 VPS 中继', {});
      return;
    }

    for (const entry of this.entries) {
      this.statusByRelay.set(entry.id, { connected: false, text: '连接中...' });
      const sub = new RelaySubscriber(
        entry.url,
        entry.secret,
        (devs) => {
          if (this.stopped) return;
          this.devicesByRelay.set(entry.id, devs);
          this.emitMergedDevices();
        },
        (connected, text) => {
          if (this.stopped) return;
          this.statusByRelay.set(entry.id, { connected, text });
          if (!connected) {
            // Keep stale device list empty only if relay never reported or went offline cleanly?
            // Keep previously known devices as offline if desired, or clear this relay's live list so failover uses healthy relays!
            const prev = this.devicesByRelay.get(entry.id);
            if (prev && prev.length > 0) {
              this.devicesByRelay.set(
                entry.id,
                prev.map((d) => ({ ...d, online: false }))
              );
              this.emitMergedDevices();
            }
          }
          this.emitStatus();
        }
      );
      this.subscribers.push({ entry, sub });
      sub.start();
    }
    this.emitStatus();
  }

  public stop(): void {
    this.stopped = true;
    for (const { sub } of this.subscribers) {
      sub.stop();
    }
    this.subscribers = [];
    this.devicesByRelay.clear();
    this.statusByRelay.clear();
  }

  private emitStatus(): void {
    const total = this.entries.length;
    let onlineCount = 0;
    const byId: Record<string, RelayNodeStatus> = {};
    for (const entry of this.entries) {
      const st = this.statusByRelay.get(entry.id) || { connected: false, text: '未连接' };
      byId[entry.id] = st;
      if (st.connected) onlineCount += 1;
    }

    let summary = '未配置 VPS 中继';
    if (total === 1) {
      const only = byId[this.entries[0].id];
      summary = only?.text || '正在连接 VPS 中继...';
    } else if (total > 1) {
      if (onlineCount === total) {
        summary = `VPS 中继在线 ${onlineCount}/${total}`;
      } else if (onlineCount > 0) {
        summary = `中继在线 ${onlineCount}/${total}`;
      } else {
        summary = `VPS 中继重连中 0/${total}`;
      }
    }
    this.onStatus(onlineCount > 0, summary, byId);
  }

  private emitMergedDevices(): void {
    const merged = new Map<
      string,
      {
        dev: DeviceInfo;
        onlineRelays: RelayEndpointRef[];
        offlineRelays: RelayEndpointRef[];
        seenKeys: Set<string>;
      }
    >();

    for (const entry of this.entries) {
      const devs = this.devicesByRelay.get(entry.id) || [];
      const epRef: RelayEndpointRef = {
        url: entry.url,
        secret: entry.secret,
        name: entry.name || undefined,
      };
      const epKey = normalizeRelayKey(entry.url);

      for (const d of devs) {
        const cur = merged.get(d.id);
        if (!cur) {
          const seenKeys = new Set<string>([epKey]);
          merged.set(d.id, {
            dev: { ...d, source: 'relay' },
            onlineRelays: d.online ? [epRef] : [],
            offlineRelays: d.online ? [] : [epRef],
            seenKeys,
          });
        } else {
          const prev = cur.dev;
          const mergedIPs = Array.from(new Set([...(prev.lan_ips || []), ...(d.lan_ips || [])]));
          const mergedIPv6s = Array.from(new Set([...(prev.ipv6s || []), ...(d.ipv6s || [])]));
          // Prefer metadata from an online report or newer last_seen
          const preferNew = (!prev.online && d.online) || (d.online === prev.online && (d.last_seen || 0) > (prev.last_seen || 0));
          cur.dev = {
            ...(preferNew ? d : prev),
            lan_ips: mergedIPs,
            ipv6s: mergedIPv6s,
            online: Boolean(prev.online || d.online),
            last_seen: Math.max(prev.last_seen || 0, d.last_seen || 0),
            source: 'relay',
          };
          if (!cur.seenKeys.has(epKey)) {
            cur.seenKeys.add(epKey);
            if (d.online) {
              cur.onlineRelays.push(epRef);
            } else {
              cur.offlineRelays.push(epRef);
            }
          }
        }
      }
    }

    const result: DeviceInfo[] = [];
    for (const item of merged.values()) {
      result.push({
        ...item.dev,
        relay_endpoints: [...item.onlineRelays, ...item.offlineRelays],
      });
    }
    this.onDevices(result);
  }
}
