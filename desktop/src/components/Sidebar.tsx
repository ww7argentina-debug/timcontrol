import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpCircle,
  Globe,
  KeyRound,
  Laptop,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Settings,
  Trash2,
  Wifi,
} from 'lucide-react';
import { DeviceInfo } from '../lib/protocol';
import { isVersionOlder, normalizeVersion } from '../lib/version';
import { RelayEntry, RouteMode } from '../types';
import { SettingsTab } from './Modals';

interface SidebarProps {
  isMac: boolean;
  collapsed: boolean;
  appVersion: string;
  latestReleaseVersion: string;
  liveAgentVersions: Record<string, string>;
  devices: DeviceInfo[];
  savedSecretIds: Record<string, string>;
  hasDefaultSecret: boolean;
  connectedDeviceIds: string[];
  hasRelay: boolean;
  enabledRelays?: RelayEntry[];
  relayConnected: boolean;
  relayStatusText: string;
  relayStatusTooltip?: string;
  scanningLan: boolean;
  scanHint?: string;
  onCollapse: () => void;
  onScanLan: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenAddManual: () => void;
  onConnect: (device: DeviceInfo, mode: RouteMode, preferredRelay?: { url: string; name?: string }) => void;
  onEditSecret: (device: DeviceInfo) => void;
  onSyncRelaysToDevice?: (device: DeviceInfo) => void;
  onOpenRDP: (device: DeviceInfo) => void;
  onRemoveManual: (id: string) => void;
}

export const Sidebar: React.FC<SidebarProps> = ({
  isMac,
  collapsed,
  appVersion,
  latestReleaseVersion,
  liveAgentVersions,
  devices,
  savedSecretIds,
  hasDefaultSecret,
  connectedDeviceIds,
  hasRelay,
  enabledRelays = [],
  relayConnected,
  relayStatusText,
  relayStatusTooltip,
  scanningLan,
  scanHint,
  onCollapse,
  onScanLan,
  onOpenSettings,
  onOpenAddManual,
  onConnect,
  onEditSecret,
  onSyncRelaysToDevice,
  onOpenRDP,
  onRemoveManual,
}) => {
  const [menuState, setMenuState] = useState<{
    deviceId: string;
    anchorX: number;
    anchorY: number;
    triggerTop?: number;
    alignRight?: boolean;
  } | null>(null);
  const [menuPos, setMenuPos] = useState<{ top: number; left: number; flipped: boolean } | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  const activeMenuDevice = useMemo(
    () => (menuState ? devices.find((d) => d.id === menuState.deviceId) || null : null),
    [menuState, devices]
  );

  useLayoutEffect(() => {
    if (!menuState || !activeMenuDevice) {
      setMenuPos(null);
      return;
    }
    const el = menuRef.current;
    const w = el ? el.offsetWidth : 212;
    const h = el ? el.offsetHeight : 180;
    const margin = 8;

    let left = menuState.alignRight ? menuState.anchorX - w : menuState.anchorX;
    left = Math.max(margin, Math.min(left, window.innerWidth - w - margin));

    let top = menuState.anchorY;
    let flipped = false;
    if (top + h > window.innerHeight - margin) {
      const aboveAnchor = menuState.triggerTop ?? menuState.anchorY;
      top = aboveAnchor - h;
      flipped = true;
    }
    top = Math.max(margin, Math.min(top, window.innerHeight - h - margin));

    setMenuPos({ top, left, flipped });
  }, [menuState, activeMenuDevice]);

  useEffect(() => {
    if (!menuState) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (menuRef.current && target && menuRef.current.contains(target)) return;
      if (target?.closest?.('[data-card-menu-trigger="true"]')) return;
      setMenuState(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuState(null);
    };
    const close = () => setMenuState(null);
    const listEl = listRef.current;
    window.addEventListener('mousedown', onMouseDown);
    window.addEventListener('keydown', onKey);
    window.addEventListener('resize', close);
    listEl?.addEventListener('scroll', close, { passive: true });
    return () => {
      window.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('resize', close);
      listEl?.removeEventListener('scroll', close);
    };
  }, [menuState]);

  const grouped = useMemo(() => {
    const map = new Map<string, DeviceInfo[]>();
    for (const d of devices) {
      const g = d.group || '默认分组';
      const arr = map.get(g) || [];
      arr.push(d);
      map.set(g, arr);
    }
    return Array.from(map.entries());
  }, [devices]);

  const renderOsIcon = (os: string) => {
    if (os === 'windows') return <Monitor size={15} color="#60a5fa" />;
    if (os === 'linux') return <Server size={15} color="#fb923c" />;
    return <Laptop size={15} color="#a78bfa" />;
  };

  return (
    <aside className={`sidebar ${collapsed ? 'collapsed' : ''}`} aria-hidden={collapsed}>
      <div className="sidebar-inner">
        <div className={`sidebar-drag ${isMac ? 'mac-inset' : ''}`}>
          <div className="brand">
            <img
              src="./icon.png"
              alt="WANG Control"
              style={{ width: 32, height: 32, borderRadius: 7, display: 'block' }}
            />
            <span>WANG Control</span>
          </div>
          <div className="sidebar-header-actions no-drag">
            <button
              type="button"
              className="btn btn-icon"
              title="偏好设置（密钥、键位与软件更新）"
              onClick={() => onOpenSettings('security')}
            >
              <Settings size={15} />
            </button>
            <button
              type="button"
              className="btn btn-icon"
              title="收起左侧边栏"
              aria-label="收起左侧边栏"
              onClick={onCollapse}
            >
              <PanelLeftClose size={15} />
            </button>
          </div>
        </div>

      <div className="relay-banner">
        <div className="relay-status" title={relayStatusTooltip || relayStatusText}>
          <span className={`dot ${relayConnected ? 'online' : 'warn'}`} />
          <span>{relayStatusText}</span>
        </div>
        <button className="btn btn-sm" onClick={() => onOpenSettings('relay')}>
          配置
        </button>
      </div>

      <div className="sidebar-actions">
        <button
          className="btn"
          style={{ flex: 1, justifyContent: 'center', padding: '6px 8px' }}
          onClick={onScanLan}
          disabled={scanningLan}
        >
          <Radio size={13} />
          {scanningLan ? '扫描中...' : '扫描局域网'}
        </button>
        <button
          className="btn btn-primary"
          style={{ flex: 1, justifyContent: 'center', padding: '6px 8px' }}
          title="手动添加局域网或固定 IP 直连主机（外网 VPS 请通过上方「中转 VPS」自动接入）"
          onClick={onOpenAddManual}
        >
          <Plus size={13} />
          局域网主机
        </button>
      </div>

      {scanHint && (
        <div
          style={{
            margin: '0 12px 6px',
            padding: '6px 9px',
            borderRadius: 7,
            background: 'rgba(59, 130, 246, 0.1)',
            border: '1px solid rgba(59, 130, 246, 0.22)',
            color: 'var(--text-secondary)',
            fontSize: 11,
            lineHeight: 1.4,
          }}
        >
          {scanHint}
        </div>
      )}

      <div className="sidebar-list" ref={listRef}>
        {grouped.length === 0 ? (
          <div style={{ padding: '28px 12px', textAlign: 'center', color: 'var(--text-muted)', lineHeight: 1.6 }}>
            <RefreshCw size={22} style={{ marginBottom: 8, opacity: 0.5 }} />
            <div>暂未发现设备</div>
            <div style={{ fontSize: 11, marginTop: 4 }}>
              点击「扫描局域网」或配置中转 VPS，即可自动列出家里和云端设备。
            </div>
          </div>
        ) : (
          grouped.map(([groupName, items]) => (
            <div key={groupName}>
              <div className="group-title">
                <span>{groupName}</span>
                <span>{items.length}</span>
              </div>
              {items.map((dev) => {
                const hasDeviceKey = Boolean(savedSecretIds[dev.id] || dev.access_secret);
                const hasAnyKey = hasDeviceKey || hasDefaultSecret;
                const isConnected = connectedDeviceIds.includes(dev.id);
                const menuOpen = menuState?.deviceId === dev.id;
                const agentVer = normalizeVersion(liveAgentVersions[dev.id] || dev.version);
                const compareTarget = normalizeVersion(latestReleaseVersion || appVersion);
                const agentOutdated = Boolean(agentVer && compareTarget && isVersionOlder(agentVer, compareTarget));
                const isHeadless =
                  dev.os === 'linux' &&
                  Array.isArray(dev.displays) &&
                  dev.displays.length === 1 &&
                  (dev.displays[0]?.name || '').toLowerCase() === 'headless';
                return (
                  <div
                    key={dev.id}
                    className={`device-card ${isConnected ? 'connected' : ''}`}
                    style={{ position: 'relative' }}
                    onClick={() => onConnect(dev, 'auto')}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setMenuState({
                        deviceId: dev.id,
                        anchorX: e.clientX,
                        anchorY: e.clientY,
                      });
                    }}
                  >
                    <div className="device-card-top">
                      <div className="device-name-wrap">
                        <span className={`dot ${dev.online ? 'online' : 'offline'}`} />
                        {renderOsIcon(dev.os)}
                        <span className="device-name">{dev.name}</span>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
                        {isConnected && (
                          <span className="badge badge-green">已连接</span>
                        )}
                        {dev.privilege_label && (
                          <span className={`badge ${dev.privileged ? 'badge-purple' : 'badge-muted'}`}>
                            {dev.privilege_label}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="device-meta">
                      <span>{dev.os}/{dev.arch}</span>
                      {isHeadless && (
                        <span className="badge badge-muted" title="无桌面服务器，连接后自动进入终端">
                          无桌面
                        </span>
                      )}
                      {dev.lan_ips && dev.lan_ips[0] && (
                        <span>· {dev.lan_ips[0]}</span>
                      )}
                      {agentVer && (
                        <span
                          className={`badge ${agentOutdated ? 'badge-amber' : 'badge-muted'}`}
                          style={{ fontVariantNumeric: 'tabular-nums' }}
                          title={
                            agentOutdated
                              ? `被控端 v${agentVer} 落后于最新版 v${compareTarget}，连接后可点击工具栏「升级」远程更新`
                              : `被控端 Agent v${agentVer}`
                          }
                        >
                          v{agentVer}{agentOutdated ? ' ↑' : ''}
                        </span>
                      )}
                      {hasDeviceKey ? (
                        <span className="badge badge-green" title="已为此设备保存独立访问密钥">
                          <KeyRound size={10} />
                          已存密钥
                        </span>
                      ) : (
                        <span className="badge badge-amber" title="尚未为此设备保存访问密钥，点击连接时会主动提示输入">
                          待填密钥
                        </span>
                      )}
                      {dev.ipv6s && dev.ipv6s.length > 0 && (
                        <span className="badge badge-green">IPv6</span>
                      )}
                      {dev.relay_endpoints && dev.relay_endpoints.length > 0 && (
                        <span
                          className="badge badge-blue"
                          title={`已在线挂载中继：${dev.relay_endpoints.map((r) => r.name || r.url).join('、')}`}
                        >
                          <Globe size={10} />
                          {dev.relay_endpoints.length === 1
                            ? `已挂 ${dev.relay_endpoints[0].name || '中继'}`
                            : `已挂 ${dev.relay_endpoints.length} 中继`}
                        </span>
                      )}
                      {dev.source === 'manual' && (
                        <span className="badge badge-muted">手动</span>
                      )}
                    </div>

                    <div className="device-route-btns" onClick={(e) => e.stopPropagation()}>
                      <button
                        className="btn btn-sm btn-primary"
                        style={{ flex: 1 }}
                        title={
                          hasDeviceKey
                            ? '已保存此设备访问密钥，点击自动按最优线路连接（在家直连局域网，外出自动切 VPS）'
                            : '首次连接将弹窗提示输入此设备的访问密钥'
                        }
                        onClick={() => onConnect(dev, 'auto')}
                      >
                        <KeyRound size={12} />
                        {isConnected ? (isHeadless ? '切换到终端' : '切换到桌面') : '密钥连接'}
                      </button>

                      <button
                        className="btn btn-sm"
                        style={{ padding: '4px 8px' }}
                        data-card-menu-trigger="true"
                        title="修改密钥、远程改密与高级连接选项（也支持右键卡片打开）"
                        onClick={(e) => {
                          e.stopPropagation();
                          if (menuOpen) {
                            setMenuState(null);
                            return;
                          }
                          const rect = e.currentTarget.getBoundingClientRect();
                          setMenuState({
                            deviceId: dev.id,
                            anchorX: rect.right,
                            anchorY: rect.bottom + 6,
                            triggerTop: rect.top - 6,
                            alignRight: true,
                          });
                        }}
                      >
                        <MoreHorizontal size={14} />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          ))
        )}
      </div>

      <div className="sidebar-footer">
        <span className="sidebar-version-label" title="当前本机客户端版本">
          WANG Control {appVersion ? `v${normalizeVersion(appVersion)}` : ''}
        </span>
        {latestReleaseVersion && appVersion && isVersionOlder(appVersion, latestReleaseVersion) ? (
          <button
            type="button"
            className="sidebar-update-pill"
            title={`发现新版客户端 v${normalizeVersion(latestReleaseVersion)}，点击前往软件更新`}
            onClick={() => onOpenSettings('update')}
          >
            <span className="sidebar-update-dot" />
            <span>发现 v{normalizeVersion(latestReleaseVersion)}</span>
          </button>
        ) : (
          <button
            type="button"
            className="sidebar-footer-link"
            title="打开软件更新检查最新版本"
            onClick={() => onOpenSettings('update')}
          >
            <ArrowUpCircle size={11} />
            <span>检查更新</span>
          </button>
        )}
      </div>
      </div>
      {activeMenuDevice &&
        (() => {
          const dev = activeMenuDevice;
          const isConnected = connectedDeviceIds.includes(dev.id);
          const hasAnyKey = Boolean(savedSecretIds[dev.id] || dev.access_secret || hasDefaultSecret);
          return createPortal(
            <div
              ref={menuRef}
              className={`card-menu-popover ${menuPos?.flipped ? 'flipped' : ''}`}
              style={{
                top: menuPos ? menuPos.top : -9999,
                left: menuPos ? menuPos.left : -9999,
                visibility: menuPos ? 'visible' : 'hidden',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                className="card-menu-item"
                onClick={() => {
                  setMenuState(null);
                  onEditSecret(dev);
                }}
              >
                <KeyRound size={13} />
                <span>
                  {isConnected
                    ? '查看 / 远程同步改密'
                    : hasAnyKey
                    ? '查看 / 修改设备密钥'
                    : '设置此设备密钥'}
                </span>
              </button>

              {isConnected && hasRelay && onSyncRelaysToDevice && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    onSyncRelaysToDevice(dev);
                  }}
                >
                  <RefreshCw size={13} />
                  <span>一键同步中继配置到此主机</span>
                </button>
              )}

              {dev.lan_ips && dev.lan_ips.length > 0 && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    onConnect(dev, 'lan');
                  }}
                >
                  <Wifi size={13} />
                  <span>强制仅局域网直连 (LAN)</span>
                </button>
              )}

              {(() => {
                const rawMounted = dev.relay_endpoints || [];
                let menuRelays: Array<{ url: string; name: string }> = [];
                if (rawMounted.length > 0) {
                  const mountedMap = new Map<string, string>();
                  for (const ep of rawMounted) {
                    const u = (ep.url || '').trim();
                    if (!u) continue;
                    mountedMap.set(u.replace(/\/+$/, ''), ep.name || u.replace(/^wss?:\/\//i, '').replace(/\/+$/, ''));
                  }
                  const seen = new Set<string>();
                  for (const er of enabledRelays) {
                    const key = er.url.trim().replace(/\/+$/, '');
                    if (mountedMap.has(key) && !seen.has(key)) {
                      seen.add(key);
                      menuRelays.push({
                        url: er.url.trim(),
                        name: er.name.trim() || mountedMap.get(key) || key,
                      });
                    }
                  }
                  for (const ep of rawMounted) {
                    const u = (ep.url || '').trim();
                    const key = u.replace(/\/+$/, '');
                    if (u && !seen.has(key)) {
                      seen.add(key);
                      menuRelays.push({
                        url: u,
                        name: ep.name || u.replace(/^wss?:\/\//i, '').replace(/\/+$/, ''),
                      });
                    }
                  }
                } else if (hasRelay && dev.source !== 'manual') {
                  menuRelays = enabledRelays
                    .filter((r) => r.enabled && r.url.trim())
                    .map((r, i) => ({
                      url: r.url.trim(),
                      name: r.name.trim() || `中转 #${i + 1}`,
                    }));
                }

                if (menuRelays.length === 0) {
                  if (!(hasRelay || dev.source === 'relay')) return null;
                  return (
                    <button
                      className="card-menu-item"
                      onClick={() => {
                        setMenuState(null);
                        onConnect(dev, 'relay');
                      }}
                    >
                      <Globe size={13} />
                      <span>强制走中转 VPS</span>
                    </button>
                  );
                }

                return menuRelays.map((r) => (
                  <button
                    key={r.url}
                    className="card-menu-item"
                    onClick={() => {
                      setMenuState(null);
                      onConnect(dev, 'relay', { url: r.url, name: r.name });
                    }}
                  >
                    <Globe size={13} />
                    <span>通过中转：{r.name}</span>
                  </button>
                ));
              })()}

              {dev.lan_ips && dev.lan_ips.length > 0 && dev.os === 'windows' && (
                <>
                  <div className="card-menu-divider" />
                  <button
                    className="card-menu-item"
                    onClick={() => {
                      setMenuState(null);
                      onOpenRDP(dev);
                    }}
                  >
                    <Monitor size={13} />
                    <span>应急微软 RDP (3389)</span>
                  </button>
                </>
              )}

              {dev.source === 'manual' && (
                <>
                  <div className="card-menu-divider" />
                  <button
                    className="card-menu-item danger"
                    onClick={() => {
                      setMenuState(null);
                      onRemoveManual(dev.id);
                    }}
                  >
                    <Trash2 size={13} />
                    <span>删除此手动主机</span>
                  </button>
                </>
              )}
            </div>,
            document.body
          );
        })()}
    </aside>
  );
};
