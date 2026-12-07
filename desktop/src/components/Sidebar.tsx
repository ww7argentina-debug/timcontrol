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
  LayoutGrid,
  Monitor,
  MoreHorizontal,
  PanelLeftClose,
  Pencil,
  Plug,
  Plus,
  Radio,
  RefreshCw,
  Server,
  Settings,
  Trash2,
  Unplug,
  Wifi,
} from 'lucide-react';
import { DeviceInfo } from '../lib/protocol';
import { TransportKind } from '../lib/connection';
import { isHomeLanDevice } from '../lib/regions';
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
  lanReachableIds?: string[];
  activeDeviceId?: string | null;
  activeRoutesByDevice?: Record<string, ActiveDeviceRoute>;
  hasRelay: boolean;
  enabledRelays?: RelayEntry[];
  relayConnected: boolean;
  relayOnlineCount?: number;
  relayTotalCount?: number;
  relayStatusText: string;
  relayStatusTooltip?: string;
  scanningLan: boolean;
  scanHint?: string;
  onCollapse: () => void;
  fleetActive?: boolean;
  onToggleFleet?: () => void;
  onScanLan: () => void;
  onOpenSettings: (tab?: SettingsTab) => void;
  onOpenAddManual: () => void;
  onConnect: (device: DeviceInfo, mode: RouteMode, preferredRelay?: { url: string; name?: string }) => void;
  onSwitchRoute?: (device: DeviceInfo, mode: RouteMode, preferredRelay?: { url: string; name?: string }) => void;
  onDisconnectDevice?: (deviceId: string) => void;
  onDisconnectAll?: () => void;
  onEditSecret: (device: DeviceInfo) => void;
  onRenameDevice?: (device: DeviceInfo) => void;
  onSwitchRelayRole?: (device: DeviceInfo) => void;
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

const RELAY_VPS_GROUP_KEY = '__relay_vps__';
const COLLAPSED_GROUPS_KEY = 'wangcontrol_collapsed_groups_v1';
const LEGACY_COLLAPSED_GROUPS_KEY = 'timcontrol_collapsed_groups_v1';

function loadCollapsedGroups(): Record<string, boolean> {
  try {
    let raw = localStorage.getItem(COLLAPSED_GROUPS_KEY);
    if (raw === null) {
      const legacy = localStorage.getItem(LEGACY_COLLAPSED_GROUPS_KEY);
      if (legacy !== null) {
        localStorage.setItem(COLLAPSED_GROUPS_KEY, legacy);
        raw = legacy;
      }
    }
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') return parsed as Record<string, boolean>;
    }
  } catch {
    // ignore
  }
  return {};
}

function getGroupDisplayMeta(rawName: string): {
  label: string;
  tag: string;
  tone: 'lan' | 'relay' | 'vps' | 'vm' | 'custom';
  order: number;
} {
  if (rawName === RELAY_VPS_GROUP_KEY) {
    return { label: '中转 VPS', tag: '', tone: 'relay', order: 2 };
  }
  const norm = rawName.trim().toLowerCase();
  if (norm === 'home lan' || norm === '家庭局域网') {
    return { label: '家庭局域网', tag: 'LAN', tone: 'lan', order: 0 };
  }
  if (norm === 'unraid vm' || norm === 'unraid 虚拟机') {
    return { label: 'Unraid 虚拟机', tag: 'VM', tone: 'vm', order: 1 };
  }
  if (norm === 'overseas vps' || norm === 'vps' || norm === 'ubuntu / vps' || norm === '公网 vps') {
    return { label: '公网 VPS', tag: 'VPS', tone: 'vps', order: 3 };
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
  lanReachableIds = [],
  activeDeviceId = null,
  activeRoutesByDevice = {},
  hasRelay,
  enabledRelays = [],
  relayConnected,
  relayOnlineCount = 0,
  relayTotalCount = 0,
  relayStatusText,
  relayStatusTooltip,
  scanningLan,
  scanHint,
  onCollapse,
  fleetActive = false,
  onToggleFleet,
  onScanLan,
  onOpenSettings,
  onOpenAddManual,
  onConnect,
  onSwitchRoute,
  onDisconnectDevice,
  onDisconnectAll,
  onEditSecret,
  onRenameDevice,
  onSwitchRelayRole,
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
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(loadCollapsedGroups);
  const toggleGroupCollapsed = (groupName: string) => {
    setCollapsedGroups((prev) => {
      const next = { ...prev, [groupName]: !prev[groupName] };
      try {
        localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  };
  const [confirmDisconnectAll, setConfirmDisconnectAll] = useState(false);
  const confirmAllTimerRef = useRef<number | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (connectedDeviceIds.length < 2 && confirmDisconnectAll) {
      setConfirmDisconnectAll(false);
      if (confirmAllTimerRef.current) {
        window.clearTimeout(confirmAllTimerRef.current);
        confirmAllTimerRef.current = null;
      }
    }
  }, [connectedDeviceIds.length, confirmDisconnectAll]);

  useEffect(() => {
    return () => {
      if (confirmAllTimerRef.current) window.clearTimeout(confirmAllTimerRef.current);
    };
  }, []);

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
    // Always keep the integrated Relay VPS group present so online status & Config stay one click away
    map.set(RELAY_VPS_GROUP_KEY, []);
    for (const d of devices) {
      const g = d.is_relay_host ? RELAY_VPS_GROUP_KEY : d.group || '默认分组';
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
    if (os === 'windows') return <Monitor size={14} color="#60a5fa" style={{ flexShrink: 0 }} />;
    if (os === 'linux') return <Server size={14} color="#fb923c" style={{ flexShrink: 0 }} />;
    return <Laptop size={14} color="#a78bfa" style={{ flexShrink: 0 }} />;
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
            {onToggleFleet && (
              <button
                type="button"
                className={`btn btn-icon ${fleetActive ? 'btn-primary' : ''}`}
                title={fleetActive ? '返回远程会话视图' : '全网节点监控大盘（3D 地球 / 实时性能 / 三网延迟）'}
                aria-label="全网节点监控大盘"
                onClick={onToggleFleet}
              >
                <LayoutGrid size={15} />
              </button>
            )}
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
          title="添加公网 VPS（免开端口一键接入）或手动添加局域网直连主机"
          onClick={onOpenAddManual}
        >
          <Plus size={13} />
          添加主机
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
        {devices.length === 0 && relayTotalCount === 0 && (
          <div style={{ padding: '18px 12px 12px', textAlign: 'center', color: 'var(--text-muted)', lineHeight: 1.6 }}>
            <RefreshCw size={20} style={{ marginBottom: 6, opacity: 0.5 }} />
            <div style={{ fontSize: 12 }}>暂未发现设备</div>
            <div style={{ fontSize: 11, marginTop: 4 }}>
              点击「扫描局域网」或在下方「中转 VPS → 配置」接入云端主机。
            </div>
          </div>
        )}
        {grouped.map(([groupName, items]) => {
            const gm = getGroupDisplayMeta(groupName);
            const isRelayGroup = groupName === RELAY_VPS_GROUP_KEY;
            const isGroupCollapsed = Boolean(collapsedGroups[groupName]);
            const relayPillTone =
              relayTotalCount === 0 ? 'empty' : relayConnected ? 'online' : 'warn';
            return (
            <div key={groupName} className={`device-group group-tone-${gm.tone}`}>
              <div className={`group-header-row ${isGroupCollapsed ? 'collapsed' : ''}`}>
                <button
                  type="button"
                  className="group-header-main"
                  onClick={() => toggleGroupCollapsed(groupName)}
                  title={
                    isRelayGroup
                      ? `${relayStatusTooltip || relayStatusText} · 点击${isGroupCollapsed ? '展开' : '收起'}中转主机`
                      : isGroupCollapsed
                      ? `展开「${gm.label}」`
                      : `收起「${gm.label}」`
                  }
                >
                  <span className={`group-icon ${gm.tone}`}>
                    {gm.tone === 'lan' ? (
                      <Home size={11} />
                    ) : gm.tone === 'relay' ? (
                      <Globe size={11} />
                    ) : gm.tone === 'vps' ? (
                      <Cloud size={11} />
                    ) : gm.tone === 'vm' ? (
                      <Server size={11} />
                    ) : (
                      <Layers size={11} />
                    )}
                  </span>
                  <span className="group-label">{gm.label}</span>
                  {isRelayGroup ? (
                    <span
                      className={`group-relay-pill ${relayPillTone}`}
                      title={relayStatusTooltip || relayStatusText}
                    >
                      <span
                        className={`dot ${
                          relayTotalCount === 0 ? 'offline' : relayConnected ? 'online' : 'warn'
                        }`}
                        style={{ width: 5, height: 5, flexShrink: 0 }}
                      />
                      <span>{relayTotalCount > 0 ? `${relayOnlineCount}/${relayTotalCount}` : '未配置'}</span>
                    </span>
                  ) : (
                    gm.tag && <span className={`group-tag ${gm.tone}`}>{gm.tag}</span>
                  )}
                </button>
                <div className="group-header-right">
                  {isRelayGroup ? (
                    <button
                      type="button"
                      className="group-config-btn"
                      title="配置中转 VPS 节点、密钥与一键同步"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenSettings('relay');
                      }}
                    >
                      配置
                    </button>
                  ) : (
                    <span className="group-count">{items.length}</span>
                  )}
                  <button
                    type="button"
                    className="group-chevron-btn"
                    aria-label={isGroupCollapsed ? `展开${gm.label}` : `收起${gm.label}`}
                    title={isGroupCollapsed ? `展开「${gm.label}」` : `收起「${gm.label}」`}
                    onClick={() => toggleGroupCollapsed(groupName)}
                  >
                    <ChevronDown size={12} className="group-chevron" />
                  </button>
                </div>
              </div>
              {!isGroupCollapsed && isRelayGroup && items.length === 0 && (
                <div className="group-relay-empty">
                  {relayTotalCount === 0 ? (
                    <button
                      type="button"
                      className="group-relay-empty-link"
                      onClick={() => onOpenSettings('relay')}
                    >
                      暂未配置中转 VPS，点击配置接入外网穿透 →
                    </button>
                  ) : (
                    <span>{relayConnected ? '中转通道在线，暂无中转本机被控端' : '正在连接中转 VPS...'}</span>
                  )}
                </div>
              )}
              {!isGroupCollapsed &&
                items.map((dev) => {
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
                  const isLanReachable = lanReachableIds.includes(dev.id);
                  const hasLanOption = Boolean(isLanReachable || (dev.lan_ips && dev.lan_ips.length > 0));
                  const totalRouteOptions = (hasLanOption ? 1 : 0) + mountedRelays.length;
                  const canSwitchRoute = totalRouteOptions > 1;
                  const activeMountedRelay = mountedRelays.find((r) => isRelayActive(r));

                  let routePillLabel = '';
                  let routePillKind: 'active' | 'idle-lan' | 'idle' = 'idle';
                  let routePillIcon: 'dot' | 'wifi' | 'globe' = 'globe';
                  let routePillTip = '';
                  if (isConnected && activeRoute?.transport) {
                    routePillKind = 'active';
                    routePillIcon = 'dot';
                    if (activeRoute.transport === 'Relay') {
                      routePillLabel = activeMountedRelay?.name || activeRoute.relayName || '中转';
                      routePillTip = canSwitchRoute
                        ? `当前通过中转「${routePillLabel}」连接 · 点击切换其他线路`
                        : `当前通过中转「${routePillLabel}」连接`;
                    } else {
                      routePillLabel = activeRoute.transport;
                      routePillTip = canSwitchRoute
                        ? `当前通过 ${activeRoute.transport} 直连 · 点击切换至中转 VPS`
                        : `当前通过 ${activeRoute.transport} 直连`;
                    }
                  } else if (isLanReachable) {
                    routePillKind = 'idle-lan';
                    routePillIcon = 'wifi';
                    routePillLabel = 'LAN';
                    const lanIpHint = dev.lan_ips?.[0] ? `（${dev.lan_ips[0]}）` : '';
                    routePillTip =
                      mountedRelays.length > 0
                        ? `已在当前局域网发现${lanIpHint}，点击将优先局域网直连 · 也可切换中转（${mountedRelays.map((r) => r.name).join('、')}）`
                        : `已在当前局域网发现${lanIpHint}，点击将局域网直连`;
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
                  } else if (dev.source === 'manual') {
                    routePillKind = 'idle-lan';
                    routePillIcon = 'wifi';
                    routePillLabel = 'LAN';
                    routePillTip = dev.lan_ips?.[0]
                      ? `手动添加的局域网直连主机（${dev.lan_ips[0]}）`
                      : '手动添加的局域网直连主机';
                  }

                  const routePillToneClass =
                    routePillKind === 'active'
                      ? 'badge-green'
                      : routePillKind === 'idle-lan'
                      ? 'badge-lan-idle'
                      : 'badge-blue';

                  const hoverDetails = [
                    dev.name,
                    `${dev.os}/${dev.arch}`,
                    dev.lan_ips && dev.lan_ips[0] ? dev.lan_ips[0] : isHeadless ? '无桌面终端' : '',
                    dev.privilege_label || '',
                    agentVer ? `v${agentVer}${agentOutdated ? `（可升 v${compareTarget}）` : ''}` : '',
                    hasDeviceKey ? '已存密钥' : '待填密钥',
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  return (
                    <div
                      key={dev.id}
                      className={`device-row ${isConnected ? 'connected' : ''} ${isActive ? 'is-active' : ''}`}
                      title={`${hoverDetails}（右键更多操作）`}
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
                      <div className="device-row-main">
                        <span className={`dot ${dev.online ? 'online' : 'offline'}`} style={{ flexShrink: 0 }} />
                        {renderOsIcon(dev.os)}
                        <span className="device-row-name">{dev.name}</span>
                        {!hasDeviceKey && (
                          <span
                            className="device-row-flag warn"
                            title="尚未保存此设备的访问密钥，点击连接时将提示输入"
                          >
                            <KeyRound size={11} />
                          </span>
                        )}
                        {agentOutdated && (
                          <span
                            className="device-row-flag warn"
                            title={`被控端 v${agentVer} 落后于最新版 v${compareTarget}，连接后可在顶部工具栏一键升级`}
                          >
                            <ArrowUpCircle size={11} />
                          </span>
                        )}
                      </div>

                      <div className="device-row-right">
                        {routePillLabel &&
                          (canSwitchRoute ? (
                            <button
                              type="button"
                              data-route-menu-trigger="true"
                              className={`badge ${routePillToneClass} device-route-pill clickable ${routeMenuOpen ? 'open' : ''}`}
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
                                <span className="dot online" style={{ width: 5, height: 5, flexShrink: 0 }} />
                              ) : routePillIcon === 'wifi' ? (
                                <Wifi size={9.5} style={{ flexShrink: 0 }} />
                              ) : (
                                <Globe size={9.5} style={{ flexShrink: 0 }} />
                              )}
                              <span className="device-relay-badge-name">{routePillLabel}</span>
                              <ChevronDown size={9.5} className="device-route-caret" />
                            </button>
                          ) : (
                            <span
                              className={`badge ${routePillToneClass} device-route-pill`}
                              title={routePillTip}
                            >
                              {routePillIcon === 'dot' ? (
                                <span className="dot online" style={{ width: 5, height: 5, flexShrink: 0 }} />
                              ) : routePillIcon === 'wifi' ? (
                                <Wifi size={9.5} style={{ flexShrink: 0 }} />
                              ) : (
                                <Globe size={9.5} style={{ flexShrink: 0 }} />
                              )}
                              <span className="device-relay-badge-name">{routePillLabel}</span>
                            </span>
                          ))}

                        <button
                          type="button"
                          className={`device-more-btn ${menuOpen ? 'open' : ''}`}
                          data-card-menu-trigger="true"
                          title="修改密钥、远程改密与高级连接选项（也支持右键）"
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
                  );
                })}
            </div>
            );
          })}
      </div>

      {connectedDeviceIds.length >= 2 && onDisconnectAll && (
        <div className="sidebar-disconnect-bar">
          <span className="sidebar-disconnect-count">
            <span className="dot online" style={{ width: 6, height: 6 }} />
            已连接 {connectedDeviceIds.length} 台
          </span>
          <button
            type="button"
            className={`sidebar-disconnect-all-btn ${confirmDisconnectAll ? 'confirming' : ''}`}
            title={
              confirmDisconnectAll
                ? '3 秒内再次点击即可断开所有主机连接'
                : '点击后需再次确认，防止手滑误断全部连接'
            }
            onClick={() => {
              if (confirmDisconnectAll) {
                if (confirmAllTimerRef.current) {
                  window.clearTimeout(confirmAllTimerRef.current);
                  confirmAllTimerRef.current = null;
                }
                setConfirmDisconnectAll(false);
                onDisconnectAll();
                return;
              }
              setConfirmDisconnectAll(true);
              if (confirmAllTimerRef.current) window.clearTimeout(confirmAllTimerRef.current);
              confirmAllTimerRef.current = window.setTimeout(() => {
                setConfirmDisconnectAll(false);
                confirmAllTimerRef.current = null;
              }, 3000);
            }}
          >
            <Unplug size={11} />
            <span>{confirmDisconnectAll ? '确认全断?' : '全部断开'}</span>
          </button>
        </div>
      )}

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
              {isConnected && onDisconnectDevice ? (
                <>
                  <button
                    className="card-menu-item danger"
                    onClick={() => {
                      setMenuState(null);
                      onDisconnectDevice(dev.id);
                    }}
                  >
                    <Unplug size={13} />
                    <span>断开连接（让出控制权）</span>
                  </button>
                  <div className="card-menu-divider" />
                </>
              ) : (
                <>
                  <button
                    className="card-menu-item"
                    onClick={() => {
                      setMenuState(null);
                      onConnect(dev, 'auto');
                    }}
                  >
                    <Plug size={13} />
                    <span>连接此主机</span>
                  </button>
                  <div className="card-menu-divider" />
                </>
              )}

              {onRenameDevice && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    onRenameDevice(dev);
                  }}
                >
                  <Pencil size={13} />
                  <span>重命名</span>
                </button>
              )}

              {onSwitchRelayRole &&
                (dev.os || '').toLowerCase() === 'linux' &&
                (Boolean(dev.is_relay_host) || !isHomeLanDevice(dev)) && (
                  <button
                    className="card-menu-item"
                    onClick={() => {
                      setMenuState(null);
                      onSwitchRelayRole(dev);
                    }}
                  >
                    {dev.is_relay_host ? <Cloud size={13} /> : <Globe size={13} />}
                    <span>{dev.is_relay_host ? '取消中转（转为公网 VPS）' : '升级为中转 VPS'}</span>
                  </button>
                )}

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
