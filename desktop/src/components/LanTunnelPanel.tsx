import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Globe,
  HardDrive,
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

export interface SavedTunnelRule {
  id: string;
  label: string;
  host: string;
  port: number;
  proto: 'http' | 'https' | 'tcp';
}

interface ActiveTunnelState {
  ruleKey: string;
  localPort: number;
  activeStreams: number;
  bytesTransferred: number;
  lastError?: string;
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

export const LanTunnelPanel: React.FC<LanTunnelPanelProps> = ({
  session,
  connected,
  active,
  device,
  registerTunnelReady,
  registerTunnelData,
  registerTunnelClose,
  requestLanNetworkInfo,
}) => {
  const [lanInfo, setLanInfo] = useState<LanNetworkInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(false);
  const [savedRules, setSavedRules] = useState<SavedTunnelRule[]>(() => loadSavedRules(device.id));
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

  const refreshLanInfo = useCallback(async () => {
    if (!connectedRef.current) return;
    setLoadingInfo(true);
    try {
      const info = await requestLanNetworkInfo();
      if (info) {
        setLanInfo(info);
        if (!formHost && info.gateway_ip) {
          setFormHost(info.gateway_ip);
        }
      }
    } finally {
      setLoadingInfo(false);
    }
  }, [requestLanNetworkInfo, formHost]);

  // Auto-discover remote gateway & Unraid WebUI ports when opened and connected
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
    async (rule: SavedTunnelRule, openBrowser = false) => {
      if (!connected) {
        showToast('err', '当前未连接到远程主机，请先等待会话连通');
        return;
      }
      if (!window.wangcontrol?.tunnelListen) {
        showToast('err', '当前客户端版本不支持本地端口穿透，请升级到最新版客户端');
        return;
      }

      const existing = activeTunnels[rule.id];
      if (existing) {
        if (openBrowser && rule.proto !== 'tcp') {
          const url = `${rule.proto}://127.0.0.1:${existing.localPort}`;
          await window.wangcontrol.openLocalUrl?.(url);
        }
        return;
      }

      const ruleKey = `${device.id}::${rule.id}`;
      const target = `${rule.host}:${rule.port}`;
      const res = await window.wangcontrol.tunnelListen({ ruleId: ruleKey, target });
      if (!res.ok || !res.localPort) {
        showToast('err', `启动本地监听失败：${res.error || '端口不可用'}`);
        return;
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

      if (openBrowser && rule.proto !== 'tcp') {
        const url = `${rule.proto}://127.0.0.1:${res.localPort}`;
        await window.wangcontrol.openLocalUrl?.(url);
        showToast('ok', `已打通「${rule.label}」→ ${url}，正在系统浏览器中打开...`);
      } else {
        showToast('ok', `已开启穿透「${rule.label}」→ 127.0.0.1:${res.localPort}`);
      }
    },
    [connected, activeTunnels, device.id, showToast]
  );

  const stopTunnel = useCallback(async (ruleId: string) => {
    const cur = activeTunnels[ruleId];
    if (!cur) return;
    activeRuleKeysRef.current.delete(cur.ruleKey);
    ruleKeyToIdRef.current.delete(cur.ruleKey);
    await window.wangcontrol?.tunnelStop?.(cur.ruleKey);
    setActiveTunnels((prev) => {
      const next = { ...prev };
      delete next[ruleId];
      return next;
    });
  }, [activeTunnels]);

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

  const quickPresets = useMemo<SavedTunnelRule[]>(() => {
    const list: SavedTunnelRule[] = [];
    const isUnraid = Boolean(lanInfo?.unraid_version) || isUnraidDevice(device);
    if (isUnraid) {
      const httpPort = lanInfo?.unraid_http_port || 80;
      const httpsPort = lanInfo?.unraid_https_port || 443;
      const forceSSL = lanInfo?.unraid_use_ssl === 'yes' || lanInfo?.unraid_use_ssl === 'strict';
      list.push({
        id: 'preset-unraid-ui',
        label: `Unraid 管理后台${lanInfo?.unraid_version ? ` (v${lanInfo.unraid_version})` : ''}`,
        host: '127.0.0.1',
        port: forceSSL ? httpsPort : httpPort,
        proto: forceSSL ? 'https' : 'http',
      });
    }
    const gw = lanInfo?.gateway_ip || '';
    if (gw) {
      list.push({
        id: 'preset-gateway-http',
        label: '对方路由器 / 爱快后台 (HTTP)',
        host: gw,
        port: 80,
        proto: 'http',
      });
      list.push({
        id: 'preset-gateway-https',
        label: '对方路由器后台 (HTTPS)',
        host: gw,
        port: 443,
        proto: 'https',
      });
    }
    list.push({
      id: 'preset-ont',
      label: '常见光猫后台 (192.168.100.1)',
      host: '192.168.100.1',
      port: 80,
      proto: 'http',
    });
    return list;
  }, [lanInfo, device]);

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
    await startTunnel(rule, formProto !== 'tcp');
  };

  const handleDeleteRule = async (ruleId: string) => {
    await stopTunnel(ruleId);
    const next = savedRules.filter((r) => r.id !== ruleId);
    setSavedRules(next);
    saveRulesForDevice(device.id, next);
  };

  const allDisplayRules = useMemo(() => [...quickPresets, ...savedRules], [quickPresets, savedRules]);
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
              直接复用当前端到端加密通道，把「{device.name}」所在局域网的 Unraid WebUI、爱快/OpenWrt 路由器、光猫或 Docker 服务映射到本地 <code>127.0.0.1</code>，无需公网 IP 或 Tailscale。
            </div>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!connected || loadingInfo}
            onClick={() => void refreshLanInfo()}
            title="重新探测对方局域网网关与 Unraid 端口"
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
            <span className="lan-tunnel-env-label">自动识别默认网关（主路由）</span>
            <span className="lan-tunnel-env-val accent">{lanInfo?.gateway_ip || '未探测到'}</span>
          </div>
          {lanInfo?.unraid_version && (
            <div className="lan-tunnel-env-item">
              <span className="lan-tunnel-env-label">Unraid 版本</span>
              <span className="lan-tunnel-env-val unraid">
                Unraid {lanInfo.unraid_version} (WebUI :{lanInfo.unraid_http_port || 80})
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
              <span>添加并开启</span>
            </button>
          </div>
        </div>

        {/* Tunnel Rules Table (fixed layout, zero jitter) */}
        <div className="lan-tunnel-card" style={{ padding: 0, overflow: 'hidden' }}>
          <table className="lan-tunnel-table">
            <thead>
              <tr>
                <th>服务名称与远端目标</th>
                <th style={{ width: 178 }}>本机映射地址</th>
                <th style={{ width: 146 }}>状态 / 流量</th>
                <th style={{ width: 224, textAlign: 'right' }}>操作</th>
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
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => void window.wangcontrol?.openLocalUrl?.(localUrl)}
                                title={`在默认浏览器打开 ${localUrl}`}
                              >
                                <ExternalLink size={12} />
                                <span>打开</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-sm"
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
                        ) : (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={!connected}
                            onClick={() => void startTunnel(rule, rule.proto !== 'tcp')}
                          >
                            <Play size={11} />
                            <span>{rule.proto !== 'tcp' ? '一键打开' : '开启转发'}</span>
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
          安全说明：所有转发端口仅绑定本机回环地址 <code>127.0.0.1</code>（局域网其他设备无法访问），流量全程经由 ECDH + AES-256-GCM 端到端加密；切到「终端」或「文件」页签时穿透继续保持运行，断开主机后自动清理。
        </div>
      </div>
    </div>
  );
};
