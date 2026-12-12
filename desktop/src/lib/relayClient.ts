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
    return relays.map((r, i) => {
      const scopeMode: 'all' | 'selected' = r.scopeMode === 'selected' ? 'selected' : 'all';
      const allowedDeviceIds = Array.isArray(r.allowedDeviceIds)
        ? Array.from(new Set(r.allowedDeviceIds.map((id) => String(id).trim()).filter(Boolean)))
        : undefined;
      const hostDeviceId = typeof r.hostDeviceId === 'string' && r.hostDeviceId.trim() ? r.hostDeviceId.trim() : undefined;
      return {
        id: r.id || `relay-${i + 1}`,
        name: typeof r.name === 'string' ? r.name : '',
        url: typeof r.url === 'string' ? r.url : '',
        secret: typeof r.secret === 'string' ? r.secret : '',
        enabled: r.enabled !== false,
        ...(scopeMode === 'selected' ? { scopeMode, allowedDeviceIds: allowedDeviceIds || [] } : {}),
        ...(hostDeviceId ? { hostDeviceId } : {}),
      };
    });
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
    name: idx === 0 ? '主中转' : `备用中转 #${idx + 1}`,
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

/** Returns true if an enabled relay entry permits the given host device ID to mount it. */
export function isRelayAllowedForDevice(relay: RelayEntry, deviceId: string): boolean {
  if (!relay.enabled || !relay.url.trim()) return false;
  if (relay.scopeMode === 'selected') {
    if (!deviceId) return false;
    return Array.isArray(relay.allowedDeviceIds) && relay.allowedDeviceIds.includes(deviceId);
  }
  return true;
}

/** Returns the exact deduplicated list of enabled relays that a specific host is allowed to mount. */
export function getRelaysForDevice(relays: RelayEntry[], deviceId: string): RelayEntry[] {
  const seen = new Set<string>();
  const out: RelayEntry[] = [];
  for (const r of relays) {
    if (!isRelayAllowedForDevice(r, deviceId)) continue;
    const url = r.url.trim();
    const key = normalizeRelayKey(url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...r, url });
  }
  return out;
}

/**
 * Returns enabled relays suitable for newly provisioned hosts (+ 添加主机):
 * excludes relays explicitly scoped to 'selected' hosts so private/shared dedicated relays
 * never leak onto newly added machines.
 */
export function getDefaultNewHostRelays(relays: RelayEntry[]): RelayEntry[] {
  const seen = new Set<string>();
  const out: RelayEntry[] = [];
  for (const r of relays) {
    if (!r.enabled || !r.url.trim()) continue;
    if (r.scopeMode === 'selected') continue;
    const url = r.url.trim();
    const key = normalizeRelayKey(url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ ...r, url });
  }
  return out;
}

/**
 * Finds the RelayEntry representing a relay-host VPS's own colocated relay (if any),
 * matching by remembered hostDeviceId, self_relay_url, public IPv4 hostname, or exact relay name.
 */
export function findSelfRelayEntry(
  relays: RelayEntry[],
  device: Pick<DeviceInfo, 'id' | 'name' | 'public_ip' | 'is_relay_host' | 'self_relay_url'>
): RelayEntry | undefined {
  if (device.id) {
    const byId = relays.find((r) => r.hostDeviceId && r.hostDeviceId === device.id);
    if (byId) return byId;
  }
  const selfKey = device.self_relay_url ? normalizeRelayKey(device.self_relay_url) : '';
  if (selfKey) {
    const byUrl = relays.find((r) => r.url.trim() && normalizeRelayKey(r.url) === selfKey);
    if (byUrl) return byUrl;
  }
  const pubIp = (device.public_ip || '').trim().toLowerCase();
  if (pubIp && device.is_relay_host) {
    const byIp = relays.find((r) => {
      const raw = r.url.trim();
      if (!raw) return false;
      try {
        const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `wss://${raw}`);
        return u.hostname.replace(/^\[|\]$/g, '').toLowerCase() === pubIp;
      } catch {
        return false;
      }
    });
    if (byIp) return byIp;
  }
  const devName = (device.name || '').trim().toLowerCase();
  if (devName && device.is_relay_host) {
    const byName = relays.find((r) => (r.name || '').trim().toLowerCase() === devName);
    if (byName) return byName;
  }
  return undefined;
}

/**
 * Determines whether a relay host should keep its local 127.0.0.1 loopback relay registration.
 * When the user scopes that relay to 'selected' hosts and explicitly excludes the relay VPS itself,
 * returns false ONLY if the VPS remains safely reachable via at least one other relay or direct TCP port.
 */
export function computeKeepLoopbackForHost(
  relays: RelayEntry[],
  device: Pick<DeviceInfo, 'id' | 'name' | 'public_ip' | 'ipv6s' | 'lan_port' | 'is_relay_host' | 'self_relay_url'>,
  hasManualDirectEndpoint = false
): { keepLoopback: boolean; blockedBySafetyGuard: boolean } {
  const selfEntry = findSelfRelayEntry(relays, device);
  if (!selfEntry || selfEntry.scopeMode !== 'selected') {
    return { keepLoopback: true, blockedBySafetyGuard: false };
  }
  if (isRelayAllowedForDevice(selfEntry, device.id)) {
    return { keepLoopback: true, blockedBySafetyGuard: false };
  }
  const selfKey = normalizeRelayKey(selfEntry.url);
  const otherAllowed = getRelaysForDevice(relays, device.id).filter(
    (r) => normalizeRelayKey(r.url) !== selfKey
  );
  const hasDirectPort =
    hasManualDirectEndpoint ||
    Boolean((device.lan_port || 0) > 0 && ((device.public_ip || '').trim() || (device.ipv6s || []).some(Boolean)));
  if (otherAllowed.length > 0 || hasDirectPort) {
    return { keepLoopback: false, blockedBySafetyGuard: false };
  }
  // Safety anti-lockout: never remove the last reachable path to a relay VPS!
  return { keepLoopback: true, blockedBySafetyGuard: true };
}

const RELAY_CONNECT_TIMEOUT_MS = 10_000;
const RELAY_PING_INTERVAL_MS = 10_000;
const RELAY_PONG_TIMEOUT_MS = 30_000;

export interface VaultUpdateNotice {
  rev: number;
  updated_at: number;
  updated_by?: string;
  device_id?: string;
}

export class RelaySubscriber {
  private ws: WebSocket | null = null;
  private reconnectTimer: number | null = null;
  private connectTimer: number | null = null;
  private heartbeatTimer: number | null = null;
  private lastActivityAt = 0;
  private rttMs: number | undefined = undefined;
  private stopped = false;

  constructor(
    private relayUrl: string,
    private relaySecret: string,
    private onDevices: (devices: DeviceInfo[]) => void,
    private onStatus: (connected: boolean, info: string, rttMs?: number) => void,
    private onVaultUpdated?: (notice: VaultUpdateNotice) => void
  ) {}

  public start(): void {
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      this.detachSocket(this.ws);
      this.ws = null;
    }
  }

  // Called on network online / window focus after sleep so dead sockets reconnect immediately.
  public probeNow(): void {
    if (this.stopped) return;
    const ws = this.ws;
    if (ws && ws.readyState === WebSocket.OPEN) {
      if (Date.now() - this.lastActivityAt >= RELAY_PONG_TIMEOUT_MS) {
        this.clearTimers();
        this.detachSocket(ws);
        this.ws = null;
        this.scheduleReconnect(500, '中转连接已失效，正在重连...');
        return;
      }
      try {
        ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
      } catch {
        // handled by next tick / onclose
      }
      return;
    }
    if (!ws && this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
      this.connect();
    }
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private detachSocket(ws: WebSocket): void {
    try {
      ws.onopen = null;
      ws.onmessage = null;
      ws.onclose = null;
      ws.onerror = null;
      ws.close();
    } catch {
      // ignore
    }
  }

  private scheduleReconnect(delayMs: number, statusText: string): void {
    this.onStatus(false, statusText);
    if (!this.stopped) {
      if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null;
        this.connect();
      }, delayMs);
    }
  }

  private connect(): void {
    this.clearTimers();
    if (this.ws) {
      this.detachSocket(this.ws);
      this.ws = null;
    }
    if (this.stopped || !this.relayUrl.trim()) {
      this.onStatus(false, '未配置中转 VPS');
      return;
    }
    let base = this.relayUrl.trim().replace(/\/+$/, '');
    if (base.startsWith('https://')) base = 'wss://' + base.slice(8);
    else if (base.startsWith('http://')) base = 'ws://' + base.slice(7);
    else if (!base.startsWith('ws://') && !base.startsWith('wss://')) base = 'ws://' + base;

    const url = `${base}/ws/client?secret=${encodeURIComponent(this.relaySecret)}`;
    this.onStatus(false, '正在连接中转 VPS...');

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      // Prevent 60s OS TCP SYN stall when a dynamic-IP relay rotates its IP
      this.connectTimer = window.setTimeout(() => {
        if (this.ws !== ws || ws.readyState !== WebSocket.CONNECTING) return;
        this.clearTimers();
        this.detachSocket(ws);
        this.ws = null;
        this.scheduleReconnect(3000, '中转连接超时，自动重连中...');
      }, RELAY_CONNECT_TIMEOUT_MS);

      ws.onopen = () => {
        if (this.ws !== ws) return;
        if (this.connectTimer !== null) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        this.lastActivityAt = Date.now();
        this.rttMs = undefined;
        this.onStatus(true, '中转 VPS 已连接', undefined);
        // Immediate RTT probe so MultiRelayPool learns live latency within ~100ms of connect
        try {
          ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
        } catch {
          // ignore
        }

        // 30s half-open dead-socket watchdog: detects silent dynamic-IP drops rapidly
        // and immediately re-dials so DNS resolves the updated IP cleanly.
        this.heartbeatTimer = window.setInterval(() => {
          if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
            if (this.heartbeatTimer !== null) {
              clearInterval(this.heartbeatTimer);
              this.heartbeatTimer = null;
            }
            return;
          }
          if (Date.now() - this.lastActivityAt >= RELAY_PONG_TIMEOUT_MS) {
            this.clearTimers();
            this.detachSocket(ws);
            this.ws = null;
            this.scheduleReconnect(1000, '中转心跳超时，正在重连...');
            return;
          }
          try {
            ws.send(JSON.stringify({ type: 'ping', timestamp: Date.now() }));
          } catch {
            // handled by next tick / onclose
          }
        }, RELAY_PING_INTERVAL_MS);
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        this.lastActivityAt = Date.now();
        try {
          const msg = JSON.parse(String(ev.data)) as {
            type: string;
            devices?: DeviceInfo[];
            timestamp?: number;
            vault_meta?: VaultUpdateNotice;
          };
          if (msg.type === 'device_list' && Array.isArray(msg.devices)) {
            this.onDevices(msg.devices.map((d) => ({ ...d, source: 'relay' })));
          } else if (msg.type === 'vault_updated' && msg.vault_meta) {
            this.onVaultUpdated?.(msg.vault_meta);
          } else if (msg.type === 'pong' && typeof msg.timestamp === 'number' && msg.timestamp > 0) {
            const sample = Math.max(1, Math.min(9999, Math.round(Date.now() - msg.timestamp)));
            this.rttMs =
              this.rttMs === undefined ? sample : Math.round(this.rttMs * 0.65 + sample * 0.35);
            this.onStatus(true, '中转 VPS 已连接', this.rttMs);
          }
        } catch {
          // ignore
        }
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.clearTimers();
        this.ws = null;
        this.scheduleReconnect(3000, '中转 VPS 断开，自动重连中...');
      };

      ws.onerror = () => {
        // handled by onclose
      };
    } catch {
      this.onStatus(false, '中转地址格式无效');
    }
  }
}

export interface RelayNodeStatus {
  connected: boolean;
  text: string;
  rttMs?: number;
}

export class MultiRelayPool {
  private subscribers: Array<{ entry: RelayEntry; sub: RelaySubscriber }> = [];
  private devicesByRelay = new Map<string, DeviceInfo[]>();
  private statusByRelay = new Map<string, RelayNodeStatus>();
  private knownRelayHosts = new Map<string, string>();
  private stopped = false;

  constructor(
    private readonly entries: RelayEntry[],
    private readonly onDevices: (devices: DeviceInfo[]) => void,
    private readonly onStatus: (
      anyConnected: boolean,
      summary: string,
      byId: Record<string, RelayNodeStatus>
    ) => void,
    private readonly onVaultUpdated?: (notice: VaultUpdateNotice) => void
  ) {}

  public start(): void {
    this.stopped = false;
    this.devicesByRelay.clear();
    this.statusByRelay.clear();

    if (this.entries.length === 0) {
      this.onDevices([]);
      this.onStatus(false, '未配置中转 VPS', {});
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
        (connected, text, rttMs) => {
          if (this.stopped) return;
          this.statusByRelay.set(entry.id, { connected, text, rttMs });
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
        },
        (notice) => {
          if (this.stopped) return;
          this.onVaultUpdated?.(notice);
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

  public probeNow(): void {
    if (this.stopped) return;
    for (const { sub } of this.subscribers) {
      sub.probeNow();
    }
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

    let summary = '未配置中转 VPS';
    if (total >= 1) {
      if (onlineCount > 0) {
        summary = `中转 VPS 在线 ${onlineCount}/${total}`;
      } else {
        summary = `中转 VPS 离线 0/${total}`;
      }
    }
    this.onStatus(onlineCount > 0, summary, byId);
  }

  public updateEntriesMetadata(nextEntries: RelayEntry[]): void {
    if (this.stopped) return;
    let changed = false;
    for (const cur of this.entries) {
      const curKey = normalizeRelayKey(cur.url);
      const next =
        nextEntries.find((e) => e.id === cur.id) ||
        (curKey ? nextEntries.find((e) => normalizeRelayKey(e.url) === curKey) : undefined);
      if (!next) continue;
      if (
        cur.name !== next.name ||
        cur.hostDeviceId !== next.hostDeviceId ||
        cur.scopeMode !== next.scopeMode
      ) {
        cur.name = next.name;
        cur.hostDeviceId = next.hostDeviceId;
        cur.scopeMode = next.scopeMode;
        cur.allowedDeviceIds = next.allowedDeviceIds;
        changed = true;
      }
    }
    if (changed) {
      this.emitMergedDevices();
    }
  }

  public clearKnownRelayHost(deviceId: string): void {
    this.knownRelayHosts.delete(deviceId);
    this.emitMergedDevices();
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

    const isLoopbackIP = (ip?: string) =>
      ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
    const urlHostname = (raw?: string): string => {
      const s = (raw || '').trim();
      if (!s) return '';
      try {
        const u = new URL(/^[a-z]+:\/\//i.test(s) ? s : `wss://${s}`);
        return u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
      } catch {
        return '';
      }
    };

    // Recompute live relay-host membership from current snapshots so promoting or demoting
    // a VPS immediately updates its sidebar group without requiring an app restart.
    const liveRelayIds = new Set<string>();
    const liveLoopbackUrlById = new Map<string, string>();
    const relayUrlByHost = new Map<string, string>();
    const scopedRelayUrlByName = new Map<string, string>();
    for (const entry of this.entries) {
      const epKey = normalizeRelayKey(entry.url);
      if (!epKey) continue;
      const h = urlHostname(entry.url);
      if (h) relayUrlByHost.set(h, epKey);
      // Remembered Relay VPS hostDeviceId keeps scoped relays (whose 127.0.0.1 loopback was
      // intentionally detached so guest/shared clients only see selected hosts) under "中转 VPS".
      if (entry.hostDeviceId) {
        liveRelayIds.add(entry.hostDeviceId);
        if (!liveLoopbackUrlById.has(entry.hostDeviceId)) {
          liveLoopbackUrlById.set(entry.hostDeviceId, epKey);
        }
      } else if (entry.scopeMode === 'selected' && entry.name.trim()) {
        // Legacy fallback for scoped domain-based relays saved before hostDeviceId was persisted
        scopedRelayUrlByName.set(entry.name.trim().toLowerCase(), epKey);
      }
    }
    for (const entry of this.entries) {
      const devs = this.devicesByRelay.get(entry.id) || [];
      const epKey = normalizeRelayKey(entry.url);
      for (const d of devs) {
        if (isLoopbackIP(d.public_ip)) {
          liveRelayIds.add(d.id);
          liveLoopbackUrlById.set(d.id, epKey);
        } else if (d.is_relay_host) {
          liveRelayIds.add(d.id);
          const matchedSelf = d.public_ip ? relayUrlByHost.get(d.public_ip.toLowerCase()) : undefined;
          if (matchedSelf && !liveLoopbackUrlById.has(d.id)) {
            liveLoopbackUrlById.set(d.id, matchedSelf);
          }
        } else if (d.os === 'linux' && !(d.lan_ips && d.lan_ips.some(Boolean))) {
          const matchedByIp = d.public_ip ? relayUrlByHost.get(d.public_ip.toLowerCase()) : undefined;
          const matchedByName =
            !matchedByIp && d.name ? scopedRelayUrlByName.get(d.name.trim().toLowerCase()) : undefined;
          const matched = matchedByIp || matchedByName;
          if (matched) {
            liveRelayIds.add(d.id);
            if (!liveLoopbackUrlById.has(d.id)) {
              liveLoopbackUrlById.set(d.id, matched);
            }
          }
        }
      }
    }
    for (const [id, epKey] of liveLoopbackUrlById.entries()) {
      this.knownRelayHosts.set(id, epKey);
    }
    for (const id of Array.from(this.knownRelayHosts.keys())) {
      if (!liveRelayIds.has(id)) {
        this.knownRelayHosts.delete(id);
      }
    }

    for (const entry of this.entries) {
      const devs = this.devicesByRelay.get(entry.id) || [];
      const epRef: RelayEndpointRef = {
        url: entry.url,
        secret: entry.secret,
        name: entry.name || undefined,
      };
      const epKey = normalizeRelayKey(entry.url);

      for (const d of devs) {
        const isSelfLoopback = isLoopbackIP(d.public_ip);
        const dIsRelayHost = Boolean(d.is_relay_host || isSelfLoopback || liveRelayIds.has(d.id));
        const selfRelayUrl =
          liveLoopbackUrlById.get(d.id) || (dIsRelayHost ? this.knownRelayHosts.get(d.id) : undefined) || undefined;
        const cur = merged.get(d.id);
        if (!cur) {
          const seenKeys = new Set<string>([epKey]);
          merged.set(d.id, {
            dev: {
              ...d,
              is_relay_host: dIsRelayHost || undefined,
              self_relay_url: selfRelayUrl,
              source: 'relay',
            },
            onlineRelays: d.online ? [epRef] : [],
            offlineRelays: d.online ? [] : [epRef],
            seenKeys,
          });
        } else {
          const prev = cur.dev;
          const mergedIPs = Array.from(new Set([...(prev.lan_ips || []), ...(d.lan_ips || [])]));
          const mergedIPv6s = Array.from(new Set([...(prev.ipv6s || []), ...(d.ipv6s || [])]));
          const isRelayHost = Boolean(prev.is_relay_host || dIsRelayHost);
          // Prefer metadata from an online report or newer last_seen, while always preserving the freshest telemetry!
          const preferNew = (!prev.online && d.online) || (d.online === prev.online && (d.last_seen || 0) > (prev.last_seen || 0));
          const bestTelemetry =
            d.telemetry &&
            (!prev.telemetry || (d.telemetry.sampled_at || 0) >= (prev.telemetry.sampled_at || 0))
              ? d.telemetry
              : prev.telemetry;
          const bestPublicIP =
            d.public_ip && !isLoopbackIP(d.public_ip)
              ? d.public_ip
              : prev.public_ip && !isLoopbackIP(prev.public_ip)
              ? prev.public_ip
              : (preferNew ? d.public_ip : prev.public_ip);
          cur.dev = {
            ...(preferNew ? d : prev),
            public_ip: bestPublicIP,
            lan_ips: mergedIPs,
            ipv6s: mergedIPv6s,
            online: Boolean(prev.online || d.online),
            last_seen: Math.max(prev.last_seen || 0, d.last_seen || 0),
            is_relay_host: isRelayHost || undefined,
            self_relay_url: prev.self_relay_url || selfRelayUrl,
            telemetry: bestTelemetry,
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
