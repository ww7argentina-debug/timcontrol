import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  HardDrive,
  Layout,
  Network,
  Play,
  Plus,
  RefreshCw,
  Router,
  Square,
  Trash2,
} from 'lucide-react';
import { WangControlSession } from '../lib/connection';
import { DeviceInfo, LanNetworkInfo, TunnelCloseMsg, TunnelReadyMsg } from '../lib/protocol';
import { isUnraidDevice } from '../lib/regions';
import { notifyLocalVaultChanged, VAULT_APPLIED_EVENT } from '../lib/vault';
import { EmbeddedWebSession, QuickWebTargetItem } from './EmbeddedWebView';

export interface SavedTunnelRule {
  id: string;
  label: string;
  host: string;
  port: number;
  proto: 'http' | 'https' | 'tcp';
  shortLabel?: string;
  serviceKind?: string;
}

interface ActiveTunnelState {
  ruleKey: string;
  localPort: number;
  activeStreams: number;
  bytesTransferred: number;
  lastError?: string;
}

export interface LanTunnelPanelHandle {
  openDefaultWeb: () => Promise<void>;
  openRuleInWeb: (ruleId: string) => Promise<void>;
}

interface LanTunnelPanelProps {
  session: WangControlSession | null;
  connected: boolean;
  active: boolean;
  device: DeviceInfo;
  registerTunnelReady: (fn: (msg: TunnelReadyMsg) => void) => () => void;
  registerTunnelData: (fn: (id: number, data: Uint8Array) => void) => () => void;
  registerTunnelClose: (fn: (msg: TunnelCloseMsg) => void) => () => void;
  requestLanNetworkInfo: () => Promise<LanNetworkInfo | null>;
  onOpenEmbedded?: (sess: EmbeddedWebSession) => void;
  onWebStartingChange?: (starting: boolean, error?: string) => void;
  onQuickWebTargetsChange?: (items: QuickWebTargetItem[]) => void;
  onTunnelStopped?: (ruleId: string) => void;
}

const STORAGE_KEY = 'wangcontrol_lan_tunnels_v1';

function loadSavedRules(deviceId: string): SavedTunnelRule[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const map = JSON.parse(raw) as Record<string, SavedTunnelRule[]>;
    const list = map[deviceId];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveRulesForDevice(deviceId: string, rules: SavedTunnelRule[]): void {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const map = raw ? (JSON.parse(raw) as Record<string, SavedTunnelRule[]>) : {};
    map[deviceId] = rules;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
    notifyLocalVaultChanged();
  } catch {
    // ignore
  }
}

function formatTunnelBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const LanTunnelPanel = forwardRef<LanTunnelPanelHandle, LanTunnelPanelProps>(({
  session,
  connected,
  active,
  device,
  registerTunnelReady,
  registerTunnelData,
  registerTunnelClose,
  requestLanNetworkInfo,
  onOpenEmbedded,
  onWebStartingChange,
  onQuickWebTargetsChange,
  onTunnelStopped,
}, ref) => {
  const [lanInfo, setLanInfo] = useState<LanNetworkInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [savedRules, setSavedRules] = useState<SavedTunnelRule[]>(() => loadSavedRules(device.id));
  useEffect(() => {
    const onVaultApplied = () => setSavedRules(loadSavedRules(device.id));
    window.addEventListener(VAULT_APPLIED_EVENT, onVaultApplied);
    return () => window.removeEventListener(VAULT_APPLIED_EVENT, onVaultApplied);
  }, [device.id]);
  const [activeTunnels, setActiveTunnels] = useState<Record<string, ActiveTunnelState>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const [formLabel, setFormLabel] = useState('');
  const [formHost, setFormHost] = useState('');
  const [formPort, setFormPort] = useState('80');
  const [formProto, setFormProto] = useState<'http' | 'https' | 'tcp'>('http');

  const sessionRef = useRef<WangControlSession | null>(session);
  sessionRef.current = session;
  const connectedRef = useRef<boolean>(connected);
  connectedRef.current = connected;
  const lanInfoRef = useRef<LanNetworkInfo | null>(lanInfo);
  lanInfoRef.current = lanInfo;
  const activeTunnelsRef = useRef<Record<string, ActiveTunnelState>>(activeTunnels);
  activeTunnelsRef.current = activeTunnels;

  // Map ruleKey -> ruleId and streamId -> ruleId so Electron IPC events route cleanly per workspace tab
  const ruleKeyToIdRef = useRef<Map<string, string>>(new Map());
  const streamToRuleIdRef = useRef<Map<number, string>>(new Map());
  const activeRuleKeysRef = useRef<Set<string>>(new Set());

  const showToast = useCallback((kind: 'ok' | 'err', text: string) => {
    setFeedback({ kind, text });
    window.setTimeout(() => {
      setFeedback((prev) => (prev?.text === text ? null : prev));
    }, 4500);
  }, []);

  const refreshLanInfo = useCallback(async (): Promise<LanNetworkInfo | null> => {
    if (!connectedRef.current) return lanInfoRef.current;
    setLoadingInfo(true);
    try {
      const info = await requestLanNetworkInfo();
      if (info) {
        setLanInfo(info);
        lanInfoRef.current = info;
        setFormHost((cur) => (cur ? cur : info.gateway_ip || ''));
        return info;
      }
      return lanInfoRef.current;
    } finally {
      setLoadingInfo(false);
    }
  }, [requestLanNetworkInfo]);

  // Auto-discover remote gateway & Unraid WebUI ports when connected
  useEffect(() => {
    if (connected && (active || !lanInfo)) {
      void refreshLanInfo();
    }
  }, [connected, active, lanInfo, refreshLanInfo]);

  // Reload saved bookmarks if device changes
  useEffect(() => {
    setSavedRules(loadSavedRules(device.id));
  }, [device.id]);

  // Bridge Electron local loopback TCP events <-> Remote E2EE session
  useEffect(() => {
    const unsubElectron = window.wangcontrol?.onTunnelEvent?.((ev) => {
      const ruleId = ruleKeyToIdRef.current.get(ev.ruleId);
      if (!ruleId) return; // Belongs to another open workspace tab
      const sess = sessionRef.current;
      if (!sess || !connectedRef.current) {
        if (ev.type === 'open') {
          window.wangcontrol?.tunnelReady?.(ev.streamId, false);
        }
        return;
      }

      if (ev.type === 'open' && ev.target) {
        streamToRuleIdRef.current.set(ev.streamId, ruleId);
        setActiveTunnels((prev) => {
          const cur = prev[ruleId];
          if (!cur) return prev;
          return {
            ...prev,
            [ruleId]: { ...cur, activeStreams: cur.activeStreams + 1, lastError: undefined },
          };
        });
        sess.sendTunnelOpen(ev.streamId, ev.target);
      } else if (ev.type === 'data' && ev.binary) {
        const len = ev.binary.byteLength;
        sess.sendTunnelData(ev.streamId, ev.binary);
        setActiveTunnels((prev) => {
          const cur = prev[ruleId];
          if (!cur) return prev;
          return {
            ...prev,
            [ruleId]: { ...cur, bytesTransferred: cur.bytesTransferred + len },
          };
        });
      } else if (ev.type === 'close') {
        const owned = streamToRuleIdRef.current.delete(ev.streamId);
        if (owned) {
          sess.sendTunnelClose(ev.streamId, 'local_closed');
          setActiveTunnels((prev) => {
            const cur = prev[ruleId];
            if (!cur) return prev;
            return {
              ...prev,
              [ruleId]: { ...cur, activeStreams: Math.max(0, cur.activeStreams - 1) },
            };
          });
        }
      }
    });

    const unsubReady = registerTunnelReady((msg) => {
      const ruleId = streamToRuleIdRef.current.get(msg.id);
      if (!ruleId) return;
      window.wangcontrol?.tunnelReady?.(msg.id, msg.ok);
      if (!msg.ok) {
        streamToRuleIdRef.current.delete(msg.id);
        setActiveTunnels((prev) => {
          const cur = prev[ruleId];
          if (!cur) return prev;
          return {
            ...prev,
            [ruleId]: {
              ...cur,
              activeStreams: Math.max(0, cur.activeStreams - 1),
              lastError: msg.error || '远端拒绝连接',
            },
          };
        });
      }
    });

    const unsubData = registerTunnelData((id, data) => {
      const ruleId = streamToRuleIdRef.current.get(id);
      if (!ruleId) return;
      window.wangcontrol?.tunnelWrite?.(id, data);
      const len = data.byteLength;
      setActiveTunnels((prev) => {
        const cur = prev[ruleId];
        if (!cur) return prev;
        return {
          ...prev,
          [ruleId]: { ...cur, bytesTransferred: cur.bytesTransferred + len },
        };
      });
    });

    const unsubClose = registerTunnelClose((msg) => {
      const ruleId = streamToRuleIdRef.current.get(msg.id);
      if (!ruleId) return;
      streamToRuleIdRef.current.delete(msg.id);
      window.wangcontrol?.tunnelCloseStream?.(msg.id);
      setActiveTunnels((prev) => {
        const cur = prev[ruleId];
        if (!cur) return prev;
        return {
          ...prev,
          [ruleId]: { ...cur, activeStreams: Math.max(0, cur.activeStreams - 1) },
        };
      });
    });

    return () => {
      unsubElectron?.();
      unsubReady();
      unsubData();
      unsubClose();
    };
  }, [registerTunnelReady, registerTunnelData, registerTunnelClose]);

  const stopAllTunnels = useCallback(() => {
    const keys = Array.from(activeRuleKeysRef.current);
    activeRuleKeysRef.current.clear();
    ruleKeyToIdRef.current.clear();
    streamToRuleIdRef.current.clear();
    for (const k of keys) {
      void window.wangcontrol?.tunnelStop?.(k);
    }
    setActiveTunnels({});
  }, []);

  // Clean up all local loopback listeners when session drops or tab unmounts
  useEffect(() => {
    if (!connected) {
      stopAllTunnels();
    }
  }, [connected, stopAllTunnels]);

  useEffect(() => {
    return () => {
      stopAllTunnels();
    };
  }, [stopAllTunnels]);

  const startTunnel = useCallback(
    async (
      rule: SavedTunnelRule,
      openMode: 'none' | 'embedded' | 'external' = 'none'
    ): Promise<EmbeddedWebSession | null> => {
      if (!connectedRef.current) {
        const msg = '当前未连接到远程主机，请先等待会话连通';
        showToast('err', msg);
        if (openMode === 'embedded') onWebStartingChange?.(false, msg);
        return null;
      }
      if (!window.wangcontrol?.tunnelListen) {
        const msg = '当前客户端版本不支持本地端口穿透，请升级到最新版客户端';
        showToast('err', msg);
        if (openMode === 'embedded') onWebStartingChange?.(false, msg);
        return null;
      }

      const target = `${rule.host}:${rule.port}`;
      const existing = activeTunnelsRef.current[rule.id];
      if (existing) {
        const localUrl =
          rule.proto === 'tcp'
            ? `127.0.0.1:${existing.localPort}`
            : `${rule.proto}://127.0.0.1:${existing.localPort}`;
        const webSess: EmbeddedWebSession = { ruleId: rule.id, label: rule.label, target, localUrl };
        if (openMode === 'embedded' && rule.proto !== 'tcp') {
          onWebStartingChange?.(false);
          onOpenEmbedded?.(webSess);
        } else if (openMode === 'external' && rule.proto !== 'tcp') {
          await window.wangcontrol.openLocalUrl?.(localUrl);
        }
        return webSess;
      }

      if (openMode === 'embedded') onWebStartingChange?.(true);
      const ruleKey = `${device.id}::${rule.id}`;
      // Deterministic preferred loopback port per (device, rule) so cookies, localStorage &
      // UI preferences remain consistent across reconnects (falls back to ephemeral if busy).
      let hash = 2166136261;
      for (let i = 0; i < ruleKey.length; i++) {
        hash ^= ruleKey.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const preferredLocalPort = 38000 + ((hash >>> 0) % 10000);
      const res = await window.wangcontrol.tunnelListen({ ruleId: ruleKey, target, preferredLocalPort });
      if (!res.ok || !res.localPort) {
        const errText = `启动本地监听失败：${res.error || '端口不可用'}`;
        showToast('err', errText);
        if (openMode === 'embedded') onWebStartingChange?.(false, errText);
        return null;
      }

      ruleKeyToIdRef.current.set(ruleKey, rule.id);
      activeRuleKeysRef.current.add(ruleKey);
      setActiveTunnels((prev) => ({
        ...prev,
        [rule.id]: {
          ruleKey,
          localPort: res.localPort!,
          activeStreams: 0,
          bytesTransferred: 0,
        },
      }));

      const localUrl =
        rule.proto === 'tcp' ? `127.0.0.1:${res.localPort}` : `${rule.proto}://127.0.0.1:${res.localPort}`;
      const webSess: EmbeddedWebSession = { ruleId: rule.id, label: rule.label, target, localUrl };

      if (openMode === 'embedded' && rule.proto !== 'tcp') {
        onWebStartingChange?.(false);
        onOpenEmbedded?.(webSess);
      } else if (openMode === 'external' && rule.proto !== 'tcp') {
        await window.wangcontrol.openLocalUrl?.(localUrl);
        showToast('ok', `已打通「${rule.label}」→ ${localUrl}，正在系统浏览器中打开...`);
      } else {
        showToast('ok', `已开启穿透「${rule.label}」→ 127.0.0.1:${res.localPort}`);
      }
      return webSess;
    },
    [device.id, onOpenEmbedded, onWebStartingChange, showToast]
  );

  const stopTunnel = useCallback(
    async (ruleId: string) => {
      const cur = activeTunnelsRef.current[ruleId];
      if (!cur) return;
      activeRuleKeysRef.current.delete(cur.ruleKey);
      ruleKeyToIdRef.current.delete(cur.ruleKey);
      await window.wangcontrol?.tunnelStop?.(cur.ruleKey);
      setActiveTunnels((prev) => {
        const next = { ...prev };
        delete next[ruleId];
        return next;
      });
      onTunnelStopped?.(ruleId);
    },
    [onTunnelStopped]
  );

  const handleCopyLocal = useCallback(async (rule: SavedTunnelRule, localPort: number) => {
    const text = rule.proto === 'tcp' ? `127.0.0.1:${localPort}` : `${rule.proto}://127.0.0.1:${localPort}`;
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      setCopiedId(rule.id);
      window.setTimeout(() => setCopiedId((cur) => (cur === rule.id ? null : cur)), 1800);
    } catch {
      // ignore
    }
  }, []);

  const buildPresets = useCallback(
    (info: LanNetworkInfo | null): SavedTunnelRule[] => {
      const list: SavedTunnelRule[] = [];
      const isUnraid = Boolean(info?.unraid_version) || isUnraidDevice(device);
      if (isUnraid) {
        const httpPort = info?.unraid_http_port || 80;
        const httpsPort = info?.unraid_https_port || 443;
        const forceSSL = info?.unraid_use_ssl === 'yes' || info?.unraid_use_ssl === 'strict';
        list.push({
          id: 'preset-unraid-ui',
          label: `UNRAID 管理后台${info?.unraid_version ? ` (v${info.unraid_version})` : ''}`,
          shortLabel: 'UNRAID 后台',
          host: '127.0.0.1',
          port: forceSSL ? httpsPort : httpPort,
          proto: forceSSL ? 'https' : 'http',
          serviceKind: 'unraid',
        });
      }

      const discovered = info?.discovered_services || [];
      if (discovered.length > 0) {
        const seenHosts = new Set<string>();
        for (const svc of discovered) {
          const hostKey = `${svc.host}:${svc.port}`;
          if (seenHosts.has(hostKey)) continue;
          seenHosts.add(hostKey);
          const lastOctet = svc.host.split('.').pop() || svc.host;
          const compactName = svc.name
            .replace(/\s*路由后台$/, '')
            .replace(/\s*管理后台$/, '')
            .replace(/\s*后台$/, '')
            .trim();
          list.push({
            id: `preset-${svc.id}`,
            label: svc.is_gateway ? `${svc.name}（当前网关）` : svc.name,
            shortLabel: `${compactName || '路由'} (.${lastOctet})`,
            host: svc.host,
            port: svc.port,
            proto: svc.proto === 'https' ? 'https' : 'http',
            serviceKind: svc.kind || 'router',
          });
        }
      } else {
        // Fallback for older agents (< v1.2.5) without live LAN discovery: emit ONE clean gateway entry (no duplicate 80+443)
        const gw = info?.gateway_ip || '';
        if (gw) {
          list.push({
            id: 'preset-gateway-http',
            label: '默认网关路由后台',
            shortLabel: `网关 ${gw}`,
            host: gw,
            port: 80,
            proto: 'http',
            serviceKind: 'router',
          });
        }
      }
      return list;
    },
    [device]
  );

  const quickPresets = useMemo(() => buildPresets(lanInfo), [buildPresets, lanInfo]);
  const allDisplayRules = useMemo(() => [...quickPresets, ...savedRules], [quickPresets, savedRules]);

  // Publish quick-switcher targets for EmbeddedWebView's top pill bar (UNRAID + all discovered routers/services + custom rules)
  useEffect(() => {
    if (!onQuickWebTargetsChange) return;
    const items: QuickWebTargetItem[] = [];
    for (const r of allDisplayRules) {
      if (r.proto === 'tcp') continue;
      items.push({
        id: r.id,
        shortLabel: r.shortLabel || r.label,
        title: `${r.label} (${r.host}:${r.port})`,
        running: Boolean(activeTunnels[r.id]),
      });
    }
    onQuickWebTargetsChange(items);
  }, [allDisplayRules, activeTunnels, onQuickWebTargetsChange]);

  useImperativeHandle(
    ref,
    () => ({
      openDefaultWeb: async () => {
        onWebStartingChange?.(true);
        const info = lanInfoRef.current || (await refreshLanInfo());
        const presets = buildPresets(info);
        const preferred =
          presets.find((p) => p.id === 'preset-unraid-ui') ||
          presets.find((p) => p.id === 'preset-gateway-http') ||
          presets[0];
        if (preferred) {
          await startTunnel(preferred, 'embedded');
        } else {
          onWebStartingChange?.(false, '未找到默认内网网页目标，请在「穿透」页面添加');
        }
      },
      openRuleInWeb: async (ruleId: string) => {
        const rule = allDisplayRules.find((r) => r.id === ruleId);
        if (!rule) return;
        await startTunnel(rule, 'embedded');
      },
    }),
    [allDisplayRules, buildPresets, onWebStartingChange, refreshLanInfo, startTunnel]
  );

  const handleAddCustomRule = async () => {
    const host = formHost.trim();
    const port = parseInt(formPort.trim(), 10);
    if (!host) {
      showToast('err', '请填写目标内网 IP 或主机名（如 192.168.1.1 或 127.0.0.1）');
      return;
    }
    if (!Number.isFinite(port) || port < 1 || port > 65535) {
      showToast('err', '端口号必须在 1 ~ 65535 之间');
      return;
    }
    const rule: SavedTunnelRule = {
      id: `custom-${Date.now()}`,
      label: formLabel.trim() || `${host}:${port}`,
      host,
      port,
      proto: formProto,
    };
    const next = [rule, ...savedRules];
    setSavedRules(next);
    saveRulesForDevice(device.id, next);
    setFormLabel('');
    await startTunnel(rule, formProto !== 'tcp' ? 'embedded' : 'none');
  };

  const handleDeleteRule = async (ruleId: string) => {
    await stopTunnel(ruleId);
    const next = savedRules.filter((r) => r.id !== ruleId);
    setSavedRules(next);
    saveRulesForDevice(device.id, next);
  };

  const activeCount = Object.keys(activeTunnels).length;

  return (
    <div className="lan-tunnel-panel" style={{ display: active ? 'flex' : 'none' }}>
      <div className="lan-tunnel-scroll">
        <div className="lan-tunnel-header">
          <div>
            <div className="lan-tunnel-title">
              <Network size={16} color="#fb923c" />
              <span>内网端口穿透 · 远程看网络</span>
              {activeCount > 0 && (
                <span className="badge badge-green" style={{ fontVariantNumeric: 'tabular-nums' }}>
                  {activeCount} 条运行中
                </span>
              )}
            </div>
            <div className="lan-tunnel-sub">
              直接复用当前端到端加密通道，把「{device.name}」所在局域网的 UNRAID WebUI、爱快/OpenWrt 路由器、光猫或 Docker 服务映射到本地 <code>127.0.0.1</code>，支持软件内嵌直看或外部浏览器打开。
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!connected || loadingInfo}
            onClick={() => void refreshLanInfo()}
            title="重新探测对方局域网网关与 UNRAID 端口"
          >
            <RefreshCw size={12} className={loadingInfo ? 'spin' : ''} />
            <span>探测内网环境</span>
          </button>
        </div>

        {/* Auto-discovered Remote Network Summary */}
        <div className="lan-tunnel-env-bar">
          <div className="lan-tunnel-env-item">
            <span className="lan-tunnel-env-label">远端内网 IP</span>
            <span className="lan-tunnel-env-val">
              {(lanInfo?.lan_ips && lanInfo.lan_ips.length > 0 ? lanInfo.lan_ips : device.lan_ips || []).join(' · ') || '探测中...'}
            </span>
          </div>
          <div className="lan-tunnel-env-item">
            <span className="lan-tunnel-env-label">当前默认网关</span>
            <span className="lan-tunnel-env-val accent">
              {(() => {
                const gw = lanInfo?.gateway_ip;
                if (!gw) return '未探测到';
                const gwSvc = lanInfo?.discovered_services?.find((s) => s.host === gw);
                if (!gwSvc) return gw;
                const shortName = gwSvc.name.replace(/\s*(路由|管理)?后台$/, '').trim();
                return shortName ? `${gw} · ${shortName}` : gw;
              })()}
            </span>
          </div>
          {lanInfo?.unraid_version && (
            <div className="lan-tunnel-env-item">
              <span className="lan-tunnel-env-label">UNRAID 版本</span>
              <span className="lan-tunnel-env-val unraid">
                UNRAID {lanInfo.unraid_version} (WebUI :{lanInfo.unraid_http_port || 80})
              </span>
            </div>
          )}
        </div>

        {feedback && (
          <div className={`modal-feedback ${feedback.kind}`} style={{ marginTop: 0, marginBottom: 12 }}>
            {feedback.text}
          </div>
        )}

        {/* Quick Custom Tunnel Builder */}
        <div className="lan-tunnel-card">
          <div className="lan-tunnel-card-title">添加自定义内网转发（支持路由器 / 光猫 / Docker / NAS / SSH）</div>
          <div className="lan-tunnel-form">
            <input
              type="text"
              placeholder="备注名称（如 爱快主路由 / qBittorrent）"
              value={formLabel}
              onChange={(e) => setFormLabel(e.target.value)}
              style={{ flex: 1.2 }}
            />
            <input
              type="text"
              placeholder="对方内网 IP（如 192.168.1.1）"
              value={formHost}
              onChange={(e) => setFormHost(e.target.value)}
              style={{ flex: 1.1, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }}
            />
            <input
              type="text"
              placeholder="端口"
              value={formPort}
              onChange={(e) => setFormPort(e.target.value.replace(/[^\d]/g, '').slice(0, 5))}
              style={{ width: 82, fontVariantNumeric: 'tabular-nums', fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleAddCustomRule();
              }}
            />
            <select
              className="select-sm"
              value={formProto}
              onChange={(e) => setFormProto(e.target.value as 'http' | 'https' | 'tcp')}
              style={{ width: 84, height: 34 }}
            >
              <option value="http">HTTP</option>
              <option value="https">HTTPS</option>
              <option value="tcp">纯 TCP</option>
            </select>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!connected}
              onClick={() => void handleAddCustomRule()}
              style={{ height: 34, padding: '0 14px', flexShrink: 0 }}
            >
              <Plus size={13} />
              <span>添加并打开</span>
            </button>
          </div>
        </div>

        {/* Tunnel Rules Table (fixed layout, zero jitter) */}
        <div className="lan-tunnel-card" style={{ padding: 0, overflow: 'hidden' }}>
          <table className="lan-tunnel-table">
            <thead>
              <tr>
                <th>服务名称与远端目标</th>
                <th style={{ width: 172 }}>本机映射地址</th>
                <th style={{ width: 144 }}>状态 / 流量</th>
                <th style={{ width: 258, textAlign: 'right' }}>操作</th>
              </tr>
            </thead>
            <tbody>
              {allDisplayRules.map((rule) => {
                const st = activeTunnels[rule.id];
                const isPreset = rule.id.startsWith('preset-');
                const isUnraidPreset = rule.id === 'preset-unraid-ui';
                const localUrl = st
                  ? rule.proto === 'tcp'
                    ? `127.0.0.1:${st.localPort}`
                    : `${rule.proto}://127.0.0.1:${st.localPort}`
                  : '';
                return (
                  <tr key={rule.id}>
                    <td>
                      <div className="lan-tunnel-name-cell">
                        <span className={`lan-tunnel-row-ico ${isUnraidPreset ? 'unraid' : isPreset ? 'router' : 'custom'}`}>
                          {isUnraidPreset ? (
                            <HardDrive size={13} />
                          ) : isPreset ? (
                            <Router size={13} />
                          ) : (
                            <Globe size={13} />
                          )}
                        </span>
                        <div className="lan-tunnel-name-meta">
                          <div className="lan-tunnel-name-text" title={rule.label}>
                            {rule.label}
                          </div>
                          <div className="lan-tunnel-target-text">
                            {rule.proto.toUpperCase()} · {rule.host}:{rule.port}
                          </div>
                        </div>
                      </div>
                    </td>
                    <td>
                      {st ? (
                        <span className="lan-tunnel-local-addr" title={localUrl}>
                          127.0.0.1:{st.localPort}
                        </span>
                      ) : (
                        <span className="lan-tunnel-muted">未开启</span>
                      )}
                    </td>
                    <td>
                      {st ? (
                        <div className="lan-tunnel-status-cell">
                          <span className="lan-tunnel-live-dot" />
                          <span className="lan-tunnel-status-num">
                            {st.activeStreams > 0 ? `${st.activeStreams} 连接 · ` : ''}
                            {formatTunnelBytes(st.bytesTransferred)}
                          </span>
                        </div>
                      ) : (
                        <span className="lan-tunnel-muted">待机</span>
                      )}
                      {st?.lastError && (
                        <div className="lan-tunnel-err-hint" title={st.lastError}>
                          {st.lastError}
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="lan-tunnel-actions">
                        {st ? (
                          <>
                            {rule.proto !== 'tcp' && (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  onClick={() => void startTunnel(rule, 'embedded')}
                                  title="直接在 WANG Control 内置网页标签页中查看"
                                >
                                  <Layout size={12} />
                                  <span>内置看</span>
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-icon"
                                  onClick={() => void window.wangcontrol?.openLocalUrl?.(localUrl)}
                                  title={`在系统默认浏览器打开 ${localUrl}`}
                                >
                                  <ExternalLink size={12} />
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm btn-icon"
                              onClick={() => void handleCopyLocal(rule, st.localPort)}
                              title="复制本机访问地址"
                            >
                              {copiedId === rule.id ? <Check size={12} color="#34d399" /> : <Copy size={12} />}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ color: '#f87171', borderColor: 'rgba(248,113,113,0.35)' }}
                              onClick={() => void stopTunnel(rule.id)}
                              title="停止转发"
                            >
                              <Square size={11} />
                              <span>停止</span>
                            </button>
                          </>
                        ) : rule.proto !== 'tcp' ? (
                          <>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={!connected}
                              onClick={() => void startTunnel(rule, 'embedded')}
                              title="自动打通隧道并在软件内置「网页」页签直接打开"
                            >
                              <Layout size={12} />
                              <span>内置打开</span>
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-icon"
                              disabled={!connected}
                              onClick={() => void startTunnel(rule, 'external')}
                              title="打通隧道并用系统默认浏览器打开"
                            >
                              <ExternalLink size={12} />
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={!connected}
                            onClick={() => void startTunnel(rule, 'none')}
                          >
                            <Play size={11} />
                            <span>开启转发</span>
                          </button>
                        )}
                        {!isPreset && (
                          <button
                            type="button"
                            className="btn btn-sm btn-icon"
                            onClick={() => void handleDeleteRule(rule.id)}
                            title="删除此规则"
                          >
                            <Trash2 size={12} />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>

        <div className="lan-tunnel-footnote">
          安全说明：所有转发端口仅绑定本机回环地址 <code>127.0.0.1</code>（局域网其他设备无法访问），流量全程经由 ECDH + AES-256-GCM 端到端加密；切到「网页」「终端」或「文件」页签时穿透继续保持运行，断开主机后自动清理。
        </div>
      </div>
    </div>
  );
});
