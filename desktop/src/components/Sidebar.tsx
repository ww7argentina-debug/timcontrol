import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpCircle,
  Check,
  ChevronDown,
  Cloud,
  Globe,
  Home,
  KeyRound,
  Laptop,
  Layers,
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
import { TransportKind } from '../lib/connection';
import { isVersionOlder, normalizeVersion } from '../lib/version';
import { RelayEntry, RouteMode } from '../types';
import { SettingsTab } from './Modals';

export interface ActiveDeviceRoute {
  transport?: TransportKind;
  relayName?: string;
  relayUrl?: string;
  routeMode?: RouteMode;
}

function normalizeRelayUrlKey(raw?: string): string {
  return (raw || '').trim().replace(/\/+$/, '').toLowerCase();
}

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
  activeDeviceId?: string | null;
  activeRoutesByDevice?: Record<string, ActiveDeviceRoute>;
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
  onSwitchRoute?: (device: DeviceInfo, mode: RouteMode, preferredRelay?: { url: string; name?: string }) => void;
  onEditSecret: (device: DeviceInfo) => void;
  onSyncRelaysToDevice?: (device: DeviceInfo) => void;
  onOpenRDP: (device: DeviceInfo) => void;
  onRemoveManual: (id: string) => void;
}

function getOrderedMountedRelays(
  dev: DeviceInfo,
  enabledRelays: RelayEntry[]
): Array<{ url: string; name: string }> {
  const rawMounted = dev.relay_endpoints || [];
  if (rawMounted.length === 0) return [];
  const mountedMap = new Map<string, string>();
  for (const ep of rawMounted) {
    const u = (ep.url || '').trim();
    if (!u) continue;
    mountedMap.set(u.replace(/\/+$/, ''), ep.name || u.replace(/^wss?:\/\//i, '').replace(/\/+$/, ''));
  }
  const seen = new Set<string>();
  const out: Array<{ url: string; name: string }> = [];
  for (const er of enabledRelays) {
    const key = er.url.trim().replace(/\/+$/, '');
    if (mountedMap.has(key) && !seen.has(key)) {
      seen.add(key);
      out.push({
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
      out.push({
        url: u,
        name: ep.name || u.replace(/^wss?:\/\//i, '').replace(/\/+$/, ''),
      });
    }
  }
  return out;
}

function getGroupDisplayMeta(rawName: string): {
  label: string;
  tag: string;
  tone: 'lan' | 'vps' | 'vm' | 'custom';
  order: number;
} {
  const norm = rawName.trim().toLowerCase();
  if (norm === 'home lan' || norm === '家庭局域网') {
    return { label: '家庭局域网', tag: 'LAN', tone: 'lan', order: 0 };
  }
  if (norm === 'unraid vm' || norm === 'unraid 虚拟机') {
    return { label: 'Unraid 虚拟机', tag: 'VM', tone: 'vm', order: 1 };
  }
  if (norm === 'overseas vps' || norm === 'vps' || norm === 'ubuntu / vps' || norm === '公网 vps') {
    return { label: '公网 VPS', tag: 'VPS', tone: 'vps', order: 2 };
  }
  return { label: rawName.trim() || '默认分组', tag: '', tone: 'custom', order: 1 };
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
  activeDeviceId = null,
  activeRoutesByDevice = {},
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
  onSwitchRoute,
  onEditSecret,
  onSyncRelaysToDevice,
  onOpenRDP,
  onRemoveManual,
}) => {
  const [menuState, setMenuState] = useState<{
    kind: 'card' | 'route';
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
    const w = el ? el.offsetWidth : menuState.kind === 'route' ? 186 : 212;
    const h = el ? el.offsetHeight : menuState.kind === 'route' ? 120 : 180;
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
      if (target?.closest?.('[data-card-menu-trigger="true"], [data-route-menu-trigger="true"]')) return;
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
    return Array.from(map.entries()).sort(([a], [b]) => {
      const ma = getGroupDisplayMeta(a);
      const mb = getGroupDisplayMeta(b);
      if (ma.order !== mb.order) return ma.order - mb.order;
      return a.localeCompare(b);
    });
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
          grouped.map(([groupName, items]) => {
            const gm = getGroupDisplayMeta(groupName);
            return (
            <div key={groupName} className={`device-group group-tone-${gm.tone}`}>
              <div className="group-header">
                <div className="group-header-left">
                  <span className={`group-icon ${gm.tone}`}>
                    {gm.tone === 'lan' ? (
                      <Home size={11} />
                    ) : gm.tone === 'vps' ? (
                      <Cloud size={11} />
                    ) : gm.tone === 'vm' ? (
                      <Server size={11} />
                    ) : (
                      <Layers size={11} />
                    )}
                  </span>
                  <span className="group-label">{gm.label}</span>
                  {gm.tag && <span className={`group-tag ${gm.tone}`}>{gm.tag}</span>}
                </div>
                <span className="group-count">{items.length} 台</span>
              </div>
              {items.map((dev) => {
                const hasDeviceKey = Boolean(savedSecretIds[dev.id] || dev.access_secret);
                const isConnected = connectedDeviceIds.includes(dev.id);
                const isActive = Boolean(activeDeviceId && activeDeviceId === dev.id);
                const menuOpen = menuState?.kind === 'card' && menuState?.deviceId === dev.id;
                const routeMenuOpen = menuState?.kind === 'route' && menuState?.deviceId === dev.id;
                const agentVer = normalizeVersion(liveAgentVersions[dev.id] || dev.version);
                const compareTarget = normalizeVersion(latestReleaseVersion || appVersion);
                const agentOutdated = Boolean(agentVer && compareTarget && isVersionOlder(agentVer, compareTarget));
                const isHeadless =
                  dev.os === 'linux' &&
                  Array.isArray(dev.displays) &&
                  dev.displays.length === 1 &&
                  (dev.displays[0]?.name || '').toLowerCase() === 'headless';
                const activeRoute = isConnected ? activeRoutesByDevice[dev.id] : undefined;
                const activeRelayUrlKey =
                  activeRoute?.transport === 'Relay' ? normalizeRelayUrlKey(activeRoute.relayUrl) : '';
                const isRelayActive = (r: { url: string; name: string }) => {
                  if (activeRoute?.transport !== 'Relay') return false;
                  if (activeRelayUrlKey && normalizeRelayUrlKey(r.url) === activeRelayUrlKey) return true;
                  return Boolean(!activeRelayUrlKey && activeRoute.relayName && r.name === activeRoute.relayName);
                };
                const mountedRelays = getOrderedMountedRelays(dev, enabledRelays);
                const hasLanOption = Boolean(dev.lan_ips && dev.lan_ips.length > 0);
                const totalRouteOptions = (hasLanOption ? 1 : 0) + mountedRelays.length;
                const canSwitchRoute = totalRouteOptions > 1;
                const activeMountedRelay = mountedRelays.find((r) => isRelayActive(r));

                let routePillLabel = '';
                let routePillKind: 'active' | 'idle' = 'idle';
                let routePillIcon: 'dot' | 'wifi' | 'globe' = 'globe';
                let routePillTip = '';
                if (isConnected && activeRoute?.transport) {
                  routePillKind = 'active';
                  routePillIcon = 'dot';
                  if (activeRoute.transport === 'Relay') {
                    routePillLabel = activeMountedRelay?.name || activeRoute.relayName || '中转';
                    routePillTip = canSwitchRoute
                      ? `当前正通过中转「${routePillLabel}」连接 · 点击切换其他线路`
                      : `当前正通过中转「${routePillLabel}」连接`;
                  } else {
                    routePillLabel = activeRoute.transport;
                    routePillTip = canSwitchRoute
                      ? `当前正通过 ${activeRoute.transport} 直连 · 点击切换至中转 VPS`
                      : `当前正通过 ${activeRoute.transport} 直连`;
                  }
                } else if (mountedRelays.length > 0) {
                  routePillKind = 'idle';
                  routePillIcon = 'globe';
                  routePillLabel = mountedRelays[0].name;
                  routePillTip =
                    mountedRelays.length > 1
                      ? `已挂载 ${mountedRelays.length} 台中转（${mountedRelays.map((r) => r.name).join('、')}）· 点击可切换或指定线路连接`
                      : canSwitchRoute
                      ? `已挂载中转「${mountedRelays[0].name}」· 点击可指定线路连接`
                      : `已挂载中转：${mountedRelays[0].name}`;
                }
                return (
                  <div
                    key={dev.id}
                    className={`device-card ${isConnected ? 'connected' : ''} ${isActive ? 'is-active' : ''}`}
                    style={{ position: 'relative' }}
                    title={
                      isActive
                        ? `当前正在查看「${dev.name}」（右键可打开更多操作）`
                        : isConnected
                        ? `点击切换到「${dev.name}」（右键可打开更多操作）`
                        : hasDeviceKey
                        ? `点击连接「${dev.name}」（在家直连局域网，外出自动切中转）`
                        : `点击连接「${dev.name}」（首次将提示输入访问密钥）`
                    }
                    onClick={() => onConnect(dev, 'auto')}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      setMenuState({
                        kind: 'card',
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
                      <div className="device-card-top-right">
                        {isActive ? (
                          <span className="badge badge-active-now">当前</span>
                        ) : (
                          isConnected && <span className="badge badge-green">已连接</span>
                        )}
                        {dev.privilege_label && (
                          <span className={`badge ${dev.privileged ? 'badge-purple' : 'badge-muted'}`}>
                            {dev.privilege_label}
                          </span>
                        )}
                        <button
                          type="button"
                          className={`device-more-btn ${menuOpen ? 'open' : ''}`}
                          data-card-menu-trigger="true"
                          title="修改密钥、远程改密与高级连接选项（也支持右键卡片）"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (menuOpen) {
                              setMenuState(null);
                              return;
                            }
                            const rect = e.currentTarget.getBoundingClientRect();
                            setMenuState({
                              kind: 'card',
                              deviceId: dev.id,
                              anchorX: rect.right,
                              anchorY: rect.bottom + 6,
                              triggerTop: rect.top - 6,
                              alignRight: true,
                            });
                          }}
                        >
                          <MoreHorizontal size={13} />
                        </button>
                      </div>
                    </div>

                    <div className="device-subline">
                      <span className="device-subline-text">
                        {dev.os}/{dev.arch}
                        {dev.lan_ips && dev.lan_ips[0] ? ` · ${dev.lan_ips[0]}` : isHeadless ? ' · 无桌面' : ''}
                      </span>
                      {agentVer && (
                        <span
                          className={`badge ${agentOutdated ? 'badge-amber' : 'badge-muted'}`}
                          style={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}
                          title={
                            agentOutdated
                              ? `被控端 v${agentVer} 落后于最新版 v${compareTarget}，连接后可点击工具栏「升级」远程更新`
                              : `被控端 Agent v${agentVer}`
                          }
                        >
                          v{agentVer}{agentOutdated ? ' ↑' : ''}
                        </span>
                      )}
                    </div>

                    <div className="device-pills-row">
                      {routePillLabel &&
                        (canSwitchRoute ? (
                          <button
                            type="button"
                            data-route-menu-trigger="true"
                            className={`badge ${routePillKind === 'active' ? 'badge-green' : 'badge-blue'} device-route-pill clickable ${routeMenuOpen ? 'open' : ''}`}
                            title={routePillTip}
                            onClick={(e) => {
                              e.stopPropagation();
                              if (routeMenuOpen) {
                                setMenuState(null);
                                return;
                              }
                              const rect = e.currentTarget.getBoundingClientRect();
                              setMenuState({
                                kind: 'route',
                                deviceId: dev.id,
                                anchorX: rect.left,
                                anchorY: rect.bottom + 5,
                                triggerTop: rect.top - 5,
                                alignRight: false,
                              });
                            }}
                          >
                            {routePillIcon === 'dot' ? (
                              <span className="dot online" style={{ width: 6, height: 6, flexShrink: 0 }} />
                            ) : (
                              <Globe size={10} style={{ flexShrink: 0 }} />
                            )}
                            <span className="device-relay-badge-name">{routePillLabel}</span>
                            <ChevronDown size={10} className="device-route-caret" />
                          </button>
                        ) : (
                          <span
                            className={`badge ${routePillKind === 'active' ? 'badge-green' : 'badge-blue'} device-route-pill`}
                            title={routePillTip}
                          >
                            {routePillIcon === 'dot' ? (
                              <span className="dot online" style={{ width: 6, height: 6, flexShrink: 0 }} />
                            ) : (
                              <Globe size={10} style={{ flexShrink: 0 }} />
                            )}
                            <span className="device-relay-badge-name">{routePillLabel}</span>
                          </span>
                        ))}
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
                      {dev.source === 'manual' && (
                        <span className="badge badge-muted">手动</span>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            );
          })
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
        menuState &&
        (() => {
          const dev = activeMenuDevice;
          const isConnected = connectedDeviceIds.includes(dev.id);
          const hasAnyKey = Boolean(savedSecretIds[dev.id] || dev.access_secret || hasDefaultSecret);
          const switchRoute = onSwitchRoute || onConnect;
          const activeMenuRoute = isConnected ? activeRoutesByDevice[dev.id] : undefined;
          const activeMenuRelayUrlKey =
            activeMenuRoute?.transport === 'Relay' ? normalizeRelayUrlKey(activeMenuRoute.relayUrl) : '';
          const isLanNow = isConnected && activeMenuRoute?.transport === 'LAN';
          let menuRelays = getOrderedMountedRelays(dev, enabledRelays);
          if (menuRelays.length === 0 && hasRelay && dev.source !== 'manual') {
            menuRelays = enabledRelays
              .filter((r) => r.enabled && r.url.trim())
              .map((r, i) => ({
                url: r.url.trim(),
                name: r.name.trim() || `中转 #${i + 1}`,
              }));
          }

          if (menuState.kind === 'route') {
            const hasRelays = menuRelays.length > 0;
            const isSmartDirectActive =
              isConnected &&
              activeMenuRoute?.transport !== 'Relay' &&
              (!hasRelays || activeMenuRoute?.routeMode !== 'lan');
            return createPortal(
              <div
                ref={menuRef}
                className={`card-menu-popover route-switcher-popover ${menuPos?.flipped ? 'flipped' : ''}`}
                style={{
                  top: menuPos ? menuPos.top : -9999,
                  left: menuPos ? menuPos.left : -9999,
                  visibility: menuPos ? 'visible' : 'hidden',
                }}
                onClick={(e) => e.stopPropagation()}
              >
                <div className="route-switcher-header">
                  {isConnected ? '切换当前线路' : '选择连接线路'}
                </div>
                {dev.lan_ips && dev.lan_ips.length > 0 && (
                  <button
                    className={`card-menu-item ${isSmartDirectActive ? 'active' : ''}`}
                    title={
                      hasRelays
                        ? '在家优先局域网极速直连，出门离家后自动无缝切到中转 VPS'
                        : '局域网直连'
                    }
                    onClick={() => {
                      setMenuState(null);
                      if (!isSmartDirectActive) {
                        switchRoute(dev, hasRelays ? 'auto' : 'lan');
                      }
                    }}
                  >
                    <Wifi size={13} />
                    <span>{hasRelays ? '智能直连 (局域网优先)' : '局域网直连 (LAN)'}</span>
                    {isSmartDirectActive && <Check size={13} className="route-switcher-check" />}
                  </button>
                )}
                {menuRelays.map((r) => {
                  const isThisActive =
                    activeMenuRoute?.transport === 'Relay' &&
                    ((activeMenuRelayUrlKey && normalizeRelayUrlKey(r.url) === activeMenuRelayUrlKey) ||
                      (!activeMenuRelayUrlKey && activeMenuRoute.relayName === r.name));
                  return (
                    <button
                      key={r.url}
                      className={`card-menu-item ${isThisActive ? 'active' : ''}`}
                      onClick={() => {
                        setMenuState(null);
                        if (!isThisActive) {
                          switchRoute(dev, 'relay', { url: r.url, name: r.name });
                        }
                      }}
                    >
                      <Globe size={13} />
                      <span>中转：{r.name}</span>
                      {isThisActive && <Check size={13} className="route-switcher-check" />}
                    </button>
                  );
                })}
              </div>,
              document.body
            );
          }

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
                  <span>一键同步中转配置到此主机</span>
                </button>
              )}

              {dev.lan_ips && dev.lan_ips.length > 0 && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    if (!isLanNow) {
                      switchRoute(dev, 'lan');
                    }
                  }}
                >
                  <Wifi size={13} />
                  <span>强制仅局域网直连 (LAN)</span>
                  {isLanNow && <span className="card-menu-active-tag">当前</span>}
                </button>
              )}

              {menuRelays.length === 0 ? (
                (hasRelay || dev.source === 'relay') && (
                  <button
                    className="card-menu-item"
                    onClick={() => {
                      setMenuState(null);
                      switchRoute(dev, 'relay');
                    }}
                  >
                    <Globe size={13} />
                    <span>强制走中转 VPS</span>
                  </button>
                )
              ) : (
                menuRelays.map((r) => {
                  const isThisActive =
                    activeMenuRoute?.transport === 'Relay' &&
                    ((activeMenuRelayUrlKey && normalizeRelayUrlKey(r.url) === activeMenuRelayUrlKey) ||
                      (!activeMenuRelayUrlKey && activeMenuRoute.relayName === r.name));
                  return (
                    <button
                      key={r.url}
                      className="card-menu-item"
                      onClick={() => {
                        setMenuState(null);
                        if (!isThisActive) {
                          switchRoute(dev, 'relay', { url: r.url, name: r.name });
                        }
                      }}
                    >
                      <Globe size={13} />
                      <span>通过中转：{r.name}</span>
                      {isThisActive && <span className="card-menu-active-tag">当前</span>}
                    </button>
                  );
                })
              )}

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
