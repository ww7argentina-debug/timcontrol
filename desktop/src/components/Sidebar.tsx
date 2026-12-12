import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowUpCircle,
  Check,
  ChevronDown,
  Cloud,
  FolderInput,
  Globe,
  HardDrive,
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
  RotateCcw,
  Server,
  Settings,
  SlidersHorizontal,
  Trash2,
  Unplug,
  Wifi,
  X,
  Zap,
} from 'lucide-react';
import { DeviceInfo } from '../lib/protocol';
import { canAutoPublicDirect, isPublicIPv4, TransportKind } from '../lib/connection';
import { findSelfRelayEntry } from '../lib/relayClient';
import { isHomeLanDevice, isUnraidDevice } from '../lib/regions';
import { notifyLocalVaultChanged, VAULT_APPLIED_EVENT } from '../lib/vault';
import { isVersionOlder, normalizeVersion } from '../lib/version';
import { RelayEntry, RouteMode, TabViewKind } from '../types';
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
  directEndpoints?: Record<string, string>;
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
  onOpenAddUnraid?: () => void;
  onConnect: (
    device: DeviceInfo,
    mode: RouteMode,
    preferredRelay?: { url: string; name?: string },
    initialView?: TabViewKind
  ) => void;
  onSwitchRoute?: (device: DeviceInfo, mode: RouteMode, preferredRelay?: { url: string; name?: string }) => void;
  onDisconnectDevice?: (deviceId: string) => void;
  onDisconnectAll?: () => void;
  onEditSecret: (device: DeviceInfo) => void;
  onEditDirectEndpoint?: (device: DeviceInfo) => void;
  onRenameDevice?: (device: DeviceInfo) => void;
  onSwitchRelayRole?: (device: DeviceInfo) => void;
  onConfigureRelayScope?: (device: DeviceInfo) => void;
  onSyncRelaysToDevice?: (device: DeviceInfo) => void;
  onOpenRDP: (device: DeviceInfo) => void;
  onRemoveManual: (id: string) => void;
  onRequestRemoveDevice?: (device: DeviceInfo) => void;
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
const DEVICE_ORDER_KEY = 'wangcontrol_device_order_v1';
const GROUP_ORDER_KEY = 'wangcontrol_group_order_v1';
const GROUP_NAMES_KEY = 'wangcontrol_group_names_v1';
const DEVICE_GROUPS_KEY = 'wangcontrol_device_groups_v1';
const DRAG_THRESHOLD_PX = 5;

function loadStringRecord(key: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) {
            out[k] = v.trim();
          }
        }
        return out;
      }
    }
  } catch {
    // ignore
  }
  return {};
}

function loadGroupNames(): Record<string, string> {
  return loadStringRecord(GROUP_NAMES_KEY);
}

function loadDeviceGroups(): Record<string, string> {
  return loadStringRecord(DEVICE_GROUPS_KEY);
}

function canonicalDefaultGroupKey(d: DeviceInfo): string {
  if (d.is_relay_host) return RELAY_VPS_GROUP_KEY;
  if (isUnraidDevice(d)) return 'Unraid';
  const raw = (d.group || '').trim();
  const norm = raw.toLowerCase();
  if (norm === 'home lan' || norm === '家庭局域网') return 'Home LAN';
  if (norm === 'unraid' || norm === 'unraid 主机' || norm === 'unraid nas' || norm === 'unraid server') return 'Unraid';
  if (norm === 'unraid vm' || norm === 'unraid 虚拟机') return 'Unraid VM';
  if (norm === 'overseas vps' || norm === 'vps' || norm === 'ubuntu / vps' || norm === '公网 vps') {
    return 'Overseas VPS';
  }
  return raw || '默认分组';
}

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

function loadDeviceOrder(): Record<string, string[]> {
  try {
    const raw = localStorage.getItem(DEVICE_ORDER_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string[]> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (Array.isArray(v)) {
            out[k] = v.filter((id): id is string => typeof id === 'string' && id.length > 0);
          }
        }
        return out;
      }
    }
  } catch {
    // ignore
  }
  return {};
}

function loadGroupOrder(): string[] {
  try {
    const raw = localStorage.getItem(GROUP_ORDER_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((g): g is string => typeof g === 'string' && g.length > 0);
      }
    }
  } catch {
    // ignore
  }
  return [];
}

type ActiveSidebarDrag =
  | {
      kind: 'device';
      groupName: string;
      deviceId: string;
      label: string;
      os: string;
      online: boolean;
      connected: boolean;
      routePillLabel: string;
      routePillToneClass: string;
      fromIndex: number;
      insertIndex: number | null;
      lineTop: number | null;
      ghostWidth: number;
      ghostHeight: number;
      startLeft: number;
      startX: number;
      offsetY: number;
      clientX: number;
      clientY: number;
    }
  | {
      kind: 'group';
      groupName: string;
      label: string;
      tone: 'lan' | 'unraid' | 'relay' | 'vps' | 'vm' | 'custom';
      countLabel: string;
      fromIndex: number;
      insertIndex: number | null;
      lineTop: number | null;
      ghostWidth: number;
      ghostHeight: number;
      startLeft: number;
      startX: number;
      offsetY: number;
      clientX: number;
      clientY: number;
    };

type PendingSidebarDrag =
  | {
      kind: 'device';
      groupName: string;
      deviceId: string;
      label: string;
      os: string;
      online: boolean;
      connected: boolean;
      routePillLabel: string;
      routePillToneClass: string;
      fromIndex: number;
      startX: number;
      startY: number;
      startLeft: number;
      offsetY: number;
      ghostWidth: number;
      ghostHeight: number;
    }
  | {
      kind: 'group';
      groupName: string;
      label: string;
      tone: 'lan' | 'unraid' | 'relay' | 'vps' | 'vm' | 'custom';
      countLabel: string;
      fromIndex: number;
      startX: number;
      startY: number;
      startLeft: number;
      offsetY: number;
      ghostWidth: number;
      ghostHeight: number;
    };

function getGroupDisplayMeta(
  rawName: string,
  customNames?: Record<string, string>
): {
  label: string;
  defaultLabel: string;
  tag: string;
  tone: 'lan' | 'unraid' | 'relay' | 'vps' | 'vm' | 'custom';
  order: number;
  isRenamed: boolean;
} {
  let defaultLabel = rawName.trim() || '默认分组';
  let tag = '';
  let tone: 'lan' | 'unraid' | 'relay' | 'vps' | 'vm' | 'custom' = 'custom';
  let order = 2;

  if (rawName === RELAY_VPS_GROUP_KEY) {
    defaultLabel = '中转 VPS';
    tag = '';
    tone = 'relay';
    order = 3;
  } else {
    const norm = rawName.trim().toLowerCase();
    if (norm === 'home lan' || norm === '家庭局域网') {
      defaultLabel = '家庭局域网';
      tag = 'LAN';
      tone = 'lan';
      order = 0;
    } else if (norm === 'unraid' || norm === 'unraid 主机' || norm === 'unraid nas' || norm === 'unraid server') {
      defaultLabel = 'UNRAID';
      tag = 'NAS';
      tone = 'unraid';
      order = 1;
    } else if (norm === 'unraid vm' || norm === 'unraid 虚拟机') {
      defaultLabel = 'UNRAID 虚拟机';
      tag = 'VM';
      tone = 'vm';
      order = 2;
    } else if (norm === 'overseas vps' || norm === 'vps' || norm === 'ubuntu / vps' || norm === '公网 vps') {
      defaultLabel = '公网 VPS';
      tag = 'VPS';
      tone = 'vps';
      order = 4;
    }
  }

  const custom = (customNames?.[rawName] || '').trim();
  const isRenamed = Boolean(custom && custom !== defaultLabel);
  return {
    label: custom || defaultLabel,
    defaultLabel,
    tag,
    tone,
    order,
    isRenamed,
  };
}

export const Sidebar: React.FC<SidebarProps> = ({
  isMac,
  collapsed,
  appVersion,
  latestReleaseVersion,
  liveAgentVersions,
  devices,
  savedSecretIds,
  directEndpoints = {},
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
  onOpenAddUnraid,
  onConnect,
  onSwitchRoute,
  onDisconnectDevice,
  onDisconnectAll,
  onEditSecret,
  onEditDirectEndpoint,
  onRenameDevice,
  onSwitchRelayRole,
  onConfigureRelayScope,
  onSyncRelaysToDevice,
  onOpenRDP,
  onRemoveManual,
  onRequestRemoveDevice,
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
  const [relayHover, setRelayHover] = useState<{
    deviceId: string;
    anchorLeft: number;
    anchorTop: number;
  } | null>(null);
  const [relayHoverTop, setRelayHoverTop] = useState<number | null>(null);
  const relayHoverRef = useRef<HTMLDivElement | null>(null);
  const relayHoverTimerRef = useRef<number | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(loadCollapsedGroups);
  const [deviceOrder, setDeviceOrder] = useState<Record<string, string[]>>(loadDeviceOrder);
  const [groupOrder, setGroupOrder] = useState<string[]>(loadGroupOrder);
  const [groupNames, setGroupNames] = useState<Record<string, string>>(loadGroupNames);
  const [deviceGroups, setDeviceGroups] = useState<Record<string, string>>(loadDeviceGroups);
  const [renameGroupModal, setRenameGroupModal] = useState<{
    groupKey: string;
    defaultLabel: string;
    currentLabel: string;
    isRenamed: boolean;
  } | null>(null);
  const [renameGroupInput, setRenameGroupInput] = useState('');
  const [moveDeviceModal, setMoveDeviceModal] = useState<DeviceInfo | null>(null);
  const [moveTargetGroup, setMoveTargetGroup] = useState('');
  const [moveCustomGroupInput, setMoveCustomGroupInput] = useState('');
  const [activeDrag, setActiveDrag] = useState<ActiveSidebarDrag | null>(null);
  const activeDragRef = useRef<ActiveSidebarDrag | null>(null);
  const pendingDragRef = useRef<PendingSidebarDrag | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const groupedRef = useRef<Array<[string, DeviceInfo[]]>>([]);

  const toggleGroupCollapsed = (groupName: string) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    setCollapsedGroups((prev) => {
      const next = { ...prev, [groupName]: !prev[groupName] };
      try {
        localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify(next));
        notifyLocalVaultChanged();
      } catch {
        // ignore
      }
      return next;
    });
  };
  useEffect(() => {
    const onVaultApplied = () => {
      setCollapsedGroups(loadCollapsedGroups());
      setDeviceOrder(loadDeviceOrder());
      setGroupOrder(loadGroupOrder());
      setGroupNames(loadGroupNames());
      setDeviceGroups(loadDeviceGroups());
    };
    window.addEventListener(VAULT_APPLIED_EVENT, onVaultApplied);
    return () => window.removeEventListener(VAULT_APPLIED_EVENT, onVaultApplied);
  }, []);

  const persistGroupNames = (next: Record<string, string>) => {
    setGroupNames(next);
    try {
      localStorage.setItem(GROUP_NAMES_KEY, JSON.stringify(next));
      notifyLocalVaultChanged();
    } catch {
      // ignore
    }
  };

  const persistDeviceGroups = (next: Record<string, string>) => {
    setDeviceGroups(next);
    try {
      localStorage.setItem(DEVICE_GROUPS_KEY, JSON.stringify(next));
      notifyLocalVaultChanged();
    } catch {
      // ignore
    }
  };

  const openRenameGroupModal = (groupKey: string) => {
    const meta = getGroupDisplayMeta(groupKey, groupNames);
    setMenuState(null);
    setRenameGroupInput(meta.label);
    setRenameGroupModal({
      groupKey,
      defaultLabel: meta.defaultLabel,
      currentLabel: meta.label,
      isRenamed: meta.isRenamed,
    });
  };

  const handleSaveGroupRename = () => {
    if (!renameGroupModal) return;
    const trimmed = renameGroupInput.trim();
    const next = { ...groupNames };
    if (!trimmed || trimmed === renameGroupModal.defaultLabel) {
      delete next[renameGroupModal.groupKey];
    } else {
      next[renameGroupModal.groupKey] = trimmed;
    }
    persistGroupNames(next);
    setRenameGroupModal(null);
  };

  const handleResetGroupRename = () => {
    if (!renameGroupModal) return;
    const next = { ...groupNames };
    delete next[renameGroupModal.groupKey];
    persistGroupNames(next);
    setRenameGroupModal(null);
  };

  const openMoveDeviceModal = (dev: DeviceInfo) => {
    const curGroup = (deviceGroups[dev.id] || '').trim() || canonicalDefaultGroupKey(dev);
    setMenuState(null);
    setMoveDeviceModal(dev);
    setMoveTargetGroup(curGroup);
    setMoveCustomGroupInput('');
  };

  const commitDeviceMove = (dev: DeviceInfo, targetKey: string | null) => {
    const defaultKey = canonicalDefaultGroupKey(dev);
    const prevKey = (deviceGroups[dev.id] || '').trim() || defaultKey;
    const resolvedTarget = targetKey ? targetKey.trim() : defaultKey;

    const nextMap = { ...deviceGroups };
    if (!targetKey || resolvedTarget === defaultKey) {
      delete nextMap[dev.id];
    } else {
      nextMap[dev.id] = resolvedTarget;
    }
    persistDeviceGroups(nextMap);

    if (prevKey !== resolvedTarget) {
      setDeviceOrder((prev) => {
        const nextOrder = { ...prev };
        if (Array.isArray(nextOrder[prevKey])) {
          nextOrder[prevKey] = nextOrder[prevKey].filter((id) => id !== dev.id);
        }
        if (Array.isArray(nextOrder[resolvedTarget])) {
          nextOrder[resolvedTarget] = [
            ...nextOrder[resolvedTarget].filter((id) => id !== dev.id),
            dev.id,
          ];
        }
        try {
          localStorage.setItem(DEVICE_ORDER_KEY, JSON.stringify(nextOrder));
          notifyLocalVaultChanged();
        } catch {
          // ignore
        }
        return nextOrder;
      });
    }
    setMoveDeviceModal(null);
  };

  const handleConfirmMoveDevice = () => {
    if (!moveDeviceModal) return;
    const customName = moveCustomGroupInput.trim();
    if (customName) {
      // Match existing group display label (so typing an already-existing group label joins it instead of duplicating!)
      const existingMatch = grouped.find(
        ([k]) =>
          k !== RELAY_VPS_GROUP_KEY &&
          (k.toLowerCase() === customName.toLowerCase() ||
            getGroupDisplayMeta(k, groupNames).label.toLowerCase() === customName.toLowerCase())
      );
      commitDeviceMove(moveDeviceModal, existingMatch ? existingMatch[0] : customName);
      return;
    }
    commitDeviceMove(moveDeviceModal, moveTargetGroup || canonicalDefaultGroupKey(moveDeviceModal));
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
      if (suppressClickTimerRef.current) window.clearTimeout(suppressClickTimerRef.current);
      if (autoScrollRafRef.current !== null) window.cancelAnimationFrame(autoScrollRafRef.current);
      if (dragCleanupRef.current) dragCleanupRef.current();
      document.body.classList.remove('sidebar-reordering');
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

  // Close relay hover popover cleanly when menus open, drag starts, sidebar collapses, or scroll happens
  useEffect(() => {
    if (menuState || activeDrag || collapsed) {
      if (relayHoverTimerRef.current !== null) {
        window.clearTimeout(relayHoverTimerRef.current);
        relayHoverTimerRef.current = null;
      }
      setRelayHover(null);
    }
  }, [menuState, activeDrag, collapsed]);

  useEffect(() => {
    const listEl = listRef.current;
    if (!relayHover || !listEl) return;
    const hide = () => setRelayHover(null);
    listEl.addEventListener('scroll', hide, { passive: true });
    window.addEventListener('resize', hide);
    return () => {
      listEl.removeEventListener('scroll', hide);
      window.removeEventListener('resize', hide);
    };
  }, [relayHover]);

  useEffect(() => {
    return () => {
      if (relayHoverTimerRef.current !== null) {
        window.clearTimeout(relayHoverTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    if (!relayHover || !relayHoverRef.current) {
      setRelayHoverTop(null);
      return;
    }
    const h = relayHoverRef.current.getBoundingClientRect().height || 140;
    const clampedTop = Math.max(10, Math.min(relayHover.anchorTop, window.innerHeight - h - 12));
    setRelayHoverTop(Math.round(clampedTop));
  }, [relayHover, devices.length]);

  const cancelRelayHoverClose = () => {
    if (relayHoverTimerRef.current !== null) {
      window.clearTimeout(relayHoverTimerRef.current);
      relayHoverTimerRef.current = null;
    }
  };

  const scheduleRelayHoverClose = () => {
    cancelRelayHoverClose();
    relayHoverTimerRef.current = window.setTimeout(() => {
      relayHoverTimerRef.current = null;
      setRelayHover(null);
    }, 260);
  };

  // Per-Relay VPS summary: how many OTHER hosts are actively mounted on each relay (excluding self loopback),
  // plus scoped policy targets (pending/offline) for the hover popover card.
  const relayHostSummaryByDeviceId = useMemo(() => {
    type HostedItem = {
      id: string;
      name: string;
      os: string;
      status: 'online' | 'pending' | 'offline';
    };
    const out = new Map<
      string,
      {
        relayName: string;
        isScoped: boolean;
        onlineCount: number;
        hosts: HostedItem[];
      }
    >();
    const deviceById = new Map<string, DeviceInfo>();
    for (const d of devices) {
      deviceById.set(d.id, d);
    }

    for (const dev of devices) {
      if (!dev.is_relay_host && !dev.self_relay_url) continue;
      const selfEntry = findSelfRelayEntry(enabledRelays, dev);
      const selfKey = normalizeRelayUrlKey(selfEntry?.url || dev.self_relay_url);
      if (!selfKey) continue;
      const isScoped = selfEntry?.scopeMode === 'selected';
      const seen = new Set<string>();
      const hosts: HostedItem[] = [];

      for (const other of devices) {
        if (other.id === dev.id) continue;
        const mountedOnThis = (other.relay_endpoints || []).some(
          (ep) => normalizeRelayUrlKey(ep.url) === selfKey
        );
        if (!mountedOnThis) continue;
        seen.add(other.id);
        hosts.push({
          id: other.id,
          name: other.name || other.id,
          os: other.os || 'linux',
          status: other.online ? 'online' : 'offline',
        });
      }

      if (isScoped && selfEntry?.allowedDeviceIds) {
        for (const aid of selfEntry.allowedDeviceIds) {
          if (!aid || aid === dev.id || seen.has(aid)) continue;
          const match = deviceById.get(aid);
          if (!match) continue;
          seen.add(aid);
          hosts.push({
            id: match.id,
            name: match.name || match.id,
            os: match.os || 'linux',
            status: match.online ? 'pending' : 'offline',
          });
        }
      }

      const rank = (s: HostedItem['status']) => (s === 'online' ? 0 : s === 'pending' ? 1 : 2);
      hosts.sort((a, b) => {
        const dr = rank(a.status) - rank(b.status);
        return dr !== 0 ? dr : a.name.localeCompare(b.name, 'zh-CN');
      });

      const onlineCount = hosts.filter((h) => h.status === 'online').length;
      out.set(dev.id, {
        relayName: selfEntry?.name?.trim() || dev.name || '中转 VPS',
        isScoped,
        onlineCount,
        hosts,
      });
    }
    return out;
  }, [devices, enabledRelays]);

  const grouped = useMemo(() => {
    const map = new Map<string, DeviceInfo[]>();
    // Always keep Relay VPS group visible so configuring relays & checking online status stay one click away;
    // other groups appear automatically once they have >= 1 device (empty groups auto-hide cleanly).
    map.set(RELAY_VPS_GROUP_KEY, []);
    for (const d of devices) {
      const g = (deviceGroups[d.id] || '').trim() || canonicalDefaultGroupKey(d);
      const arr = map.get(g) || [];
      arr.push(d);
      map.set(g, arr);
    }
    const groupIdx = new Map<string, number>();
    groupOrder.forEach((key, idx) => groupIdx.set(key, idx));

    return Array.from(map.entries())
      .sort(([a], [b]) => {
        const ia = groupIdx.get(a);
        const ib = groupIdx.get(b);
        if (ia !== undefined && ib !== undefined) return ia - ib;
        if (ia !== undefined) return -1;
        if (ib !== undefined) return 1;
        const ma = getGroupDisplayMeta(a, groupNames);
        const mb = getGroupDisplayMeta(b, groupNames);
        if (ma.order !== mb.order) return ma.order - mb.order;
        return a.localeCompare(b);
      })
      .map(([g, items]) => {
        const savedIds = deviceOrder[g];
        if (!savedIds || savedIds.length === 0 || items.length < 2) {
          return [g, items] as [string, DeviceInfo[]];
        }
        const idxMap = new Map<string, number>();
        savedIds.forEach((id, idx) => idxMap.set(id, idx));
        const ordered = [...items].sort((a, b) => {
          const ia = idxMap.get(a.id);
          const ib = idxMap.get(b.id);
          if (ia !== undefined && ib !== undefined) return ia - ib;
          if (ia !== undefined) return -1;
          if (ib !== undefined) return 1;
          return 0;
        });
        return [g, ordered] as [string, DeviceInfo[]];
      });
  }, [devices, groupOrder, deviceOrder, deviceGroups, groupNames]);
  groupedRef.current = grouped;

  const computeDropTarget = (
    drag: ActiveSidebarDrag,
    clientY: number
  ): { insertIndex: number | null; lineTop: number | null } => {
    const listEl = listRef.current;
    if (!listEl) return { insertIndex: null, lineTop: null };
    const listRect = listEl.getBoundingClientRect();

    if (drag.kind === 'device') {
      const els = Array.from(listEl.querySelectorAll<HTMLElement>('[data-drag-device-id]')).filter(
        (el) => el.dataset.dragGroup === drag.groupName
      );
      if (els.length < 2) return { insertIndex: null, lineTop: null };
      let insertIndex = els.length;
      for (let i = 0; i < els.length; i++) {
        const r = els[i].getBoundingClientRect();
        if (clientY < r.top + r.height / 2) {
          insertIndex = i;
          break;
        }
      }
      if (insertIndex === drag.fromIndex || insertIndex === drag.fromIndex + 1) {
        return { insertIndex: null, lineTop: null };
      }
      let viewportY: number;
      if (insertIndex === 0) {
        viewportY = els[0].getBoundingClientRect().top - 2;
      } else if (insertIndex >= els.length) {
        viewportY = els[els.length - 1].getBoundingClientRect().bottom + 2;
      } else {
        viewportY =
          (els[insertIndex - 1].getBoundingClientRect().bottom +
            els[insertIndex].getBoundingClientRect().top) /
          2;
      }
      return {
        insertIndex,
        lineTop: Math.round(viewportY - listRect.top + listEl.scrollTop - 1),
      };
    }

    const els = Array.from(listEl.querySelectorAll<HTMLElement>('[data-drag-group-section]'));
    if (els.length < 2) return { insertIndex: null, lineTop: null };
    let insertIndex = els.length;
    for (let i = 0; i < els.length; i++) {
      const r = els[i].getBoundingClientRect();
      if (clientY < r.top + r.height / 2) {
        insertIndex = i;
        break;
      }
    }
    if (insertIndex === drag.fromIndex || insertIndex === drag.fromIndex + 1) {
      return { insertIndex: null, lineTop: null };
    }
    let viewportY: number;
    if (insertIndex === 0) {
      viewportY = els[0].getBoundingClientRect().top - 3;
    } else if (insertIndex >= els.length) {
      viewportY = els[els.length - 1].getBoundingClientRect().bottom + 4;
    } else {
      viewportY = els[insertIndex].getBoundingClientRect().top;
    }
    return {
      insertIndex,
      lineTop: Math.round(viewportY - listRect.top + listEl.scrollTop - 1),
    };
  };

  const beginDragCandidate = (pending: PendingSidebarDrag) => {
    if (dragCleanupRef.current) {
      dragCleanupRef.current();
    }
    pendingDragRef.current = pending;
    lastPointerRef.current = { x: pending.startX, y: pending.startY };

    const stopAutoScroll = () => {
      if (autoScrollRafRef.current !== null) {
        window.cancelAnimationFrame(autoScrollRafRef.current);
        autoScrollRafRef.current = null;
      }
    };

    const runAutoScrollTick = () => {
      const cur = activeDragRef.current;
      const listEl = listRef.current;
      if (!cur || !listEl) {
        autoScrollRafRef.current = null;
        return;
      }
      const rect = listEl.getBoundingClientRect();
      const edge = 30;
      const py = lastPointerRef.current.y;
      let delta = 0;
      if (py < rect.top + edge) {
        delta = -Math.ceil(((rect.top + edge - py) / edge) * 7);
      } else if (py > rect.bottom - edge) {
        delta = Math.ceil(((py - (rect.bottom - edge)) / edge) * 7);
      }
      if (delta !== 0) {
        const before = listEl.scrollTop;
        listEl.scrollTop += delta;
        if (listEl.scrollTop !== before) {
          const target = computeDropTarget(cur, py);
          const next: ActiveSidebarDrag = {
            ...cur,
            insertIndex: target.insertIndex,
            lineTop: target.lineTop,
          };
          activeDragRef.current = next;
          setActiveDrag(next);
        }
        autoScrollRafRef.current = window.requestAnimationFrame(runAutoScrollTick);
      } else {
        autoScrollRafRef.current = null;
      }
    };

    const scheduleAutoScroll = () => {
      if (autoScrollRafRef.current === null) {
        autoScrollRafRef.current = window.requestAnimationFrame(runAutoScrollTick);
      }
    };

    const finishDrag = (commit: boolean) => {
      const active = activeDragRef.current;
      cleanup();
      if (active) {
        suppressClickRef.current = true;
        if (suppressClickTimerRef.current) window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = window.setTimeout(() => {
          suppressClickRef.current = false;
          suppressClickTimerRef.current = null;
        }, 160);

        if (commit && active.insertIndex !== null) {
          if (active.kind === 'device') {
            const entry = groupedRef.current.find(([g]) => g === active.groupName);
            if (entry) {
              const ids = entry[1].map((d) => d.id);
              const from = ids.indexOf(active.deviceId);
              if (from !== -1) {
                const to = active.insertIndex > from ? active.insertIndex - 1 : active.insertIndex;
                if (to !== from) {
                  ids.splice(from, 1);
                  ids.splice(Math.max(0, Math.min(to, ids.length)), 0, active.deviceId);
                  setDeviceOrder((prev) => {
                    const next = { ...prev, [active.groupName]: ids };
                    try {
                      localStorage.setItem(DEVICE_ORDER_KEY, JSON.stringify(next));
                      notifyLocalVaultChanged();
                    } catch {
                      // ignore
                    }
                    return next;
                  });
                }
              }
            }
          } else {
            const keys = groupedRef.current.map(([g]) => g);
            const from = keys.indexOf(active.groupName);
            if (from !== -1) {
              const to = active.insertIndex > from ? active.insertIndex - 1 : active.insertIndex;
              if (to !== from) {
                keys.splice(from, 1);
                keys.splice(Math.max(0, Math.min(to, keys.length)), 0, active.groupName);
                setGroupOrder(keys);
                try {
                  localStorage.setItem(GROUP_ORDER_KEY, JSON.stringify(keys));
                  notifyLocalVaultChanged();
                } catch {
                  // ignore
                }
              }
            }
          }
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      let cur = activeDragRef.current;
      if (!cur) {
        const p = pendingDragRef.current;
        if (!p) return;
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < DRAG_THRESHOLD_PX) {
          return;
        }
        setMenuState(null);
        document.body.classList.add('sidebar-reordering');
        if (p.kind === 'device') {
          cur = {
            kind: 'device',
            groupName: p.groupName,
            deviceId: p.deviceId,
            label: p.label,
            os: p.os,
            online: p.online,
            connected: p.connected,
            routePillLabel: p.routePillLabel,
            routePillToneClass: p.routePillToneClass,
            fromIndex: p.fromIndex,
            insertIndex: null,
            lineTop: null,
            ghostWidth: p.ghostWidth,
            ghostHeight: p.ghostHeight,
            startLeft: p.startLeft,
            startX: p.startX,
            offsetY: p.offsetY,
            clientX: e.clientX,
            clientY: e.clientY,
          };
        } else {
          cur = {
            kind: 'group',
            groupName: p.groupName,
            label: p.label,
            tone: p.tone,
            countLabel: p.countLabel,
            fromIndex: p.fromIndex,
            insertIndex: null,
            lineTop: null,
            ghostWidth: p.ghostWidth,
            ghostHeight: p.ghostHeight,
            startLeft: p.startLeft,
            startX: p.startX,
            offsetY: p.offsetY,
            clientX: e.clientX,
            clientY: e.clientY,
          };
        }
      }
      const target = computeDropTarget(cur, e.clientY);
      const next: ActiveSidebarDrag = {
        ...cur,
        clientX: e.clientX,
        clientY: e.clientY,
        insertIndex: target.insertIndex,
        lineTop: target.lineTop,
      };
      activeDragRef.current = next;
      setActiveDrag(next);
      scheduleAutoScroll();
    };

    const onPointerUp = () => finishDrag(true);
    const onPointerCancel = () => finishDrag(false);
    const onBlur = () => finishDrag(false);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        finishDrag(false);
      }
    };

    const cleanup = () => {
      stopAutoScroll();
      pendingDragRef.current = null;
      activeDragRef.current = null;
      setActiveDrag(null);
      document.body.classList.remove('sidebar-reordering');
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKeyDown);
      if (dragCleanupRef.current === cleanup) {
        dragCleanupRef.current = null;
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onBlur);
    window.addEventListener('keydown', onKeyDown);
  };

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
          title="添加公网 VPS（默认公网直连优先、中转容灾）或手动添加局域网直连主机"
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
        {grouped.map(([groupName, items], groupIndex) => {
            const gm = getGroupDisplayMeta(groupName, groupNames);
            const isRelayGroup = groupName === RELAY_VPS_GROUP_KEY;
            const isGroupCollapsed = Boolean(collapsedGroups[groupName]);
            const isGroupDragging =
              activeDrag?.kind === 'group' && activeDrag.groupName === groupName;
            const relayPillTone =
              relayTotalCount === 0 ? 'empty' : relayConnected ? 'online' : 'warn';
            const groupCountLabel = isRelayGroup
              ? relayTotalCount > 0
                ? `${relayOnlineCount}/${relayTotalCount}`
                : '未配置'
              : String(items.length);
            return (
            <div
              key={groupName}
              data-drag-group-section={groupName}
              className={`device-group group-tone-${gm.tone} ${isGroupDragging ? 'is-dragging-group' : ''}`}
            >
              <div
                className={`group-header-row ${isGroupCollapsed ? 'collapsed' : ''}`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  openRenameGroupModal(groupName);
                }}
                onPointerDown={(e) => {
                  if (e.button !== 0 || grouped.length < 2) return;
                  const target = e.target as HTMLElement | null;
                  if (target?.closest?.('.group-config-btn, .group-chevron-btn, .group-rename-btn')) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  beginDragCandidate({
                    kind: 'group',
                    groupName,
                    label: gm.label,
                    tone: gm.tone,
                    countLabel: groupCountLabel,
                    fromIndex: groupIndex,
                    startX: e.clientX,
                    startY: e.clientY,
                    startLeft: rect.left,
                    offsetY: e.clientY - rect.top,
                    ghostWidth: rect.width,
                    ghostHeight: rect.height,
                  });
                }}
              >
                <button
                  type="button"
                  className="group-header-main"
                  onClick={() => toggleGroupCollapsed(groupName)}
                  title={
                    isRelayGroup
                      ? `${relayStatusTooltip || relayStatusText} · 点击${isGroupCollapsed ? '展开' : '收起'}中转主机${grouped.length >= 2 ? ' · 拖拽可调整分组顺序' : ''}`
                      : `${isGroupCollapsed ? `展开「${gm.label}」` : `收起「${gm.label}」`}${grouped.length >= 2 ? ' · 拖拽可调整分组顺序' : ''}`
                  }
                >
                  <span className={`group-icon ${gm.tone}`}>
                    {gm.tone === 'lan' ? (
                      <Home size={11} />
                    ) : gm.tone === 'unraid' ? (
                      <HardDrive size={11} />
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
                  <button
                    type="button"
                    className="group-rename-btn"
                    title={`重命名分组「${gm.label}」（也可右键分组标题）`}
                    aria-label={`重命名分组 ${gm.label}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      openRenameGroupModal(groupName);
                    }}
                  >
                    <Pencil size={11} />
                  </button>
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
                  ) : gm.tone === 'unraid' && onOpenAddUnraid ? (
                    <>
                      <button
                        type="button"
                        className="group-config-btn"
                        title="获取 UNRAID 一键安装命令（添加家里或朋友家的 UNRAID 主机）"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenAddUnraid();
                        }}
                      >
                        + 添加
                      </button>
                      <span className="group-count">{items.length}</span>
                    </>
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
              {!isGroupCollapsed && gm.tone === 'unraid' && items.length === 0 && onOpenAddUnraid && (
                <div className="group-relay-empty">
                  <button
                    type="button"
                    className="group-relay-empty-link"
                    onClick={onOpenAddUnraid}
                  >
                    暂未接入 UNRAID，点击获取一键安装命令 →
                  </button>
                </div>
              )}
              {!isGroupCollapsed &&
                items.map((dev, devIndex) => {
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
                  const selfRelayKey =
                    dev.is_relay_host && dev.self_relay_url ? normalizeRelayUrlKey(dev.self_relay_url) : '';
                  const selfRelayEntry = selfRelayKey
                    ? mountedRelays.find((r) => normalizeRelayUrlKey(r.url) === selfRelayKey)
                    : undefined;
                  const externalRelays = selfRelayKey
                    ? mountedRelays.filter((r) => normalizeRelayUrlKey(r.url) !== selfRelayKey)
                    : mountedRelays;
                  const isLanReachable = lanReachableIds.includes(dev.id);
                  const hasDirectEndpoint = Boolean(directEndpoints[dev.id]);
                  const isAutoPublicDirect = canAutoPublicDirect(dev);
                  const isRelaySelfDirect = Boolean(dev.is_relay_host && selfRelayKey && selfRelayEntry);
                  const hasDirectOption = Boolean(
                    isLanReachable ||
                      hasDirectEndpoint ||
                      isAutoPublicDirect ||
                      isRelaySelfDirect ||
                      (dev.lan_ips && dev.lan_ips.length > 0)
                  );
                  const totalRouteOptions = (hasDirectOption ? 1 : 0) + externalRelays.length;
                  const canSwitchRoute = totalRouteOptions > 1;
                  const activeMountedRelay = mountedRelays.find((r) => isRelayActive(r));

                  let routePillLabel = '';
                  let routePillKind: 'active' | 'idle-lan' | 'idle' = 'idle';
                  let routePillIcon: 'dot' | 'wifi' | 'zap' | 'globe' = 'globe';
                  let routePillTip = '';
                  if (isConnected && activeRoute?.transport) {
                    routePillKind = 'active';
                    routePillIcon = 'dot';
                    if (activeRoute.transport === 'Relay') {
                      routePillLabel = activeMountedRelay?.name || activeRoute.relayName || '中转';
                      routePillTip = canSwitchRoute
                        ? `当前通过中转「${routePillLabel}」连接 · 点击切换其他线路`
                        : `当前通过中转「${routePillLabel}」连接`;
                    } else if (activeRoute.transport === 'Direct') {
                      routePillLabel = '直连';
                      if (isRelaySelfDirect) {
                        const selfName = selfRelayEntry?.name || activeRoute.relayName || dev.name;
                        routePillTip = canSwitchRoute
                          ? `当前直连本机节点（${selfName}）· 点击可借道其他中转`
                          : `当前直连本机节点（${selfName}）`;
                      } else {
                        const targetAddr =
                          directEndpoints[dev.id] ||
                          (dev.public_ip && dev.lan_port ? `${dev.public_ip}:${dev.lan_port}` : '');
                        routePillTip = canSwitchRoute
                          ? `当前通过公网直连${targetAddr ? ` (${targetAddr})` : ''} · 点击切换其他线路`
                          : `当前通过公网直连${targetAddr ? ` (${targetAddr})` : ''}`;
                      }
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
                  } else if (isRelaySelfDirect) {
                    routePillKind = 'idle-lan';
                    routePillIcon = 'zap';
                    routePillLabel = '直连';
                    const selfName = selfRelayEntry?.name || dev.name;
                    routePillTip =
                      externalRelays.length > 0
                        ? `默认直连本机节点（${selfName}），不通时自动容灾 · 点击可借道其他中转（${externalRelays.map((r) => r.name).join('、')}）`
                        : `默认直连本机节点（${selfName}）`;
                  } else if (isAutoPublicDirect || hasDirectEndpoint) {
                    routePillKind = 'idle-lan';
                    routePillIcon = 'zap';
                    routePillLabel = '直连';
                    const directHint =
                      directEndpoints[dev.id] ||
                      (dev.public_ip && dev.lan_port ? `${dev.public_ip}:${dev.lan_port}` : '公网 IP');
                    routePillTip =
                      mountedRelays.length > 0
                        ? `默认公网直连优先（${directHint}），不通时自动回退中转（${mountedRelays.map((r) => r.name).join('、')}）· 点击可指定线路`
                        : `默认公网直连（${directHint}）`;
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

                  const hoverIpHint =
                    dev.lan_ips && dev.lan_ips[0]
                      ? dev.lan_ips[0]
                      : isPublicIPv4(dev.public_ip)
                      ? `${dev.public_ip}${dev.lan_port ? `:${dev.lan_port}` : ''}`
                      : isHeadless
                      ? '无桌面终端'
                      : '';
                  const hoverDetails = [
                    dev.name,
                    `${dev.os}/${dev.arch}`,
                    hoverIpHint,
                    dev.privilege_label || '',
                    agentVer ? `v${agentVer}${agentOutdated ? `（可升 v${compareTarget}）` : ''}` : '',
                    hasDeviceKey ? '已存密钥' : '待填密钥',
                  ]
                    .filter(Boolean)
                    .join(' · ');

                  const isRowDragging =
                    activeDrag?.kind === 'device' &&
                    activeDrag.deviceId === dev.id &&
                    activeDrag.groupName === groupName;

                  return (
                    <div
                      key={dev.id}
                      data-drag-device-id={dev.id}
                      data-drag-group={groupName}
                      className={`device-row ${isConnected ? 'connected' : ''} ${!dev.online ? 'offline' : ''} ${isActive ? 'is-active' : ''} ${isRowDragging ? 'is-dragging' : ''}`}
                      title={`${hoverDetails}（${items.length >= 2 ? '可拖拽排序 · ' : ''}右键更多操作）`}
                      onPointerDown={(e) => {
                        if (e.button !== 0 || items.length < 2) return;
                        const target = e.target as HTMLElement | null;
                        if (target?.closest?.('button, [data-route-menu-trigger], [data-card-menu-trigger]')) {
                          return;
                        }
                        const rect = e.currentTarget.getBoundingClientRect();
                        beginDragCandidate({
                          kind: 'device',
                          groupName,
                          deviceId: dev.id,
                          label: dev.name,
                          os: dev.os,
                          online: Boolean(dev.online),
                          connected: isConnected,
                          routePillLabel,
                          routePillToneClass,
                          fromIndex: devIndex,
                          startX: e.clientX,
                          startY: e.clientY,
                          startLeft: rect.left,
                          offsetY: e.clientY - rect.top,
                          ghostWidth: rect.width,
                          ghostHeight: rect.height,
                        });
                      }}
                      onClick={() => {
                        if (suppressClickRef.current) {
                          suppressClickRef.current = false;
                          return;
                        }
                        onConnect(dev, 'auto');
                      }}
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
                        <span
                          className={`dot ${isConnected ? 'online' : dev.online ? 'standby' : 'offline'}`}
                          title={isConnected ? '已连接' : dev.online ? '在线（未连接）' : '已离线'}
                          style={{ flexShrink: 0 }}
                        />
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
                        {(() => {
                          const relaySummary = relayHostSummaryByDeviceId.get(dev.id);
                          if (!relaySummary) return null;
                          const countText = relaySummary.onlineCount > 99 ? '99+' : String(relaySummary.onlineCount);
                          return (
                            <button
                              type="button"
                              className={`device-relay-count-btn ${relaySummary.isScoped ? 'is-scoped' : 'is-global'} ${relaySummary.onlineCount === 0 ? 'is-empty' : ''} ${relayHover?.deviceId === dev.id ? 'is-hovered' : ''}`}
                              aria-label={`${relaySummary.relayName} 当前为 ${relaySummary.onlineCount} 台主机中转`}
                              onMouseEnter={(e) => {
                                if (menuState || activeDrag) return;
                                cancelRelayHoverClose();
                                const rect = e.currentTarget.getBoundingClientRect();
                                const sideRect = e.currentTarget.closest('.sidebar')?.getBoundingClientRect();
                                setRelayHover({
                                  deviceId: dev.id,
                                  anchorLeft: Math.round((sideRect ? sideRect.right : rect.right) + 8),
                                  anchorTop: Math.round(rect.top - 10),
                                });
                              }}
                              onMouseLeave={scheduleRelayHoverClose}
                              onClick={(e) => {
                                e.stopPropagation();
                                cancelRelayHoverClose();
                                setRelayHover(null);
                                if (onConfigureRelayScope) {
                                  onConfigureRelayScope(dev);
                                } else {
                                  onOpenSettings('relay');
                                }
                              }}
                            >
                              {countText}
                            </button>
                          );
                        })()}
                        {isUnraidDevice(dev) && (
                          <button
                            type="button"
                            className="device-web-quick-btn"
                            title={`直接打开「${dev.name}」的 UNRAID 管理网页`}
                            aria-label={`打开${dev.name}网页`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onConnect(dev, 'auto', undefined, 'web');
                            }}
                          >
                            <Globe size={11} />
                          </button>
                        )}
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
                              ) : routePillIcon === 'zap' ? (
                                <Zap size={9.5} style={{ flexShrink: 0 }} />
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
                              ) : routePillIcon === 'zap' ? (
                                <Zap size={9.5} style={{ flexShrink: 0 }} />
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
        {activeDrag && activeDrag.lineTop !== null && (
          <div
            className="sidebar-drop-line"
            style={{ top: activeDrag.lineTop }}
            aria-hidden="true"
          />
        )}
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
          const isAutoModeNow =
            isConnected &&
            activeMenuRoute?.routeMode !== 'relay' &&
            activeMenuRoute?.routeMode !== 'lan';
          const isLanPinnedNow = isConnected && activeMenuRoute?.routeMode === 'lan';
          const hasDevDirect = Boolean(directEndpoints[dev.id]);
          const isMenuAutoPublicDirect = canAutoPublicDirect(dev);
          let menuRelays = getOrderedMountedRelays(dev, enabledRelays);
          if (menuRelays.length === 0 && hasRelay && dev.source !== 'manual') {
            menuRelays = enabledRelays
              .filter((r) => r.enabled && r.url.trim())
              .map((r, i) => ({
                url: r.url.trim(),
                name: r.name.trim() || `中转 #${i + 1}`,
              }));
          }
          const rawMenuSelfRelayKey =
            dev.is_relay_host && dev.self_relay_url ? normalizeRelayUrlKey(dev.self_relay_url) : '';
          const menuSelfRelayKey =
            rawMenuSelfRelayKey && menuRelays.some((r) => normalizeRelayUrlKey(r.url) === rawMenuSelfRelayKey)
              ? rawMenuSelfRelayKey
              : '';
          const switchableMenuRelays = menuSelfRelayKey
            ? menuRelays.filter((r) => normalizeRelayUrlKey(r.url) !== menuSelfRelayKey)
            : menuRelays;

          if (menuState.kind === 'route') {
            const hasRelays = menuRelays.length > 0;
            const isSmartDirectActive =
              isConnected &&
              activeMenuRoute?.routeMode !== 'relay' &&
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
                {((dev.lan_ips && dev.lan_ips.length > 0) ||
                  hasDevDirect ||
                  isMenuAutoPublicDirect ||
                  Boolean(menuSelfRelayKey) ||
                  hasRelays) && (
                  <button
                    className={`card-menu-item ${isSmartDirectActive ? 'active' : ''}`}
                    title={
                      menuSelfRelayKey
                        ? '默认 1 跳直连本机节点，故障时自动切换其他备用中转'
                        : isMenuAutoPublicDirect || hasDevDirect
                        ? '默认优先公网直连，不通时自动回退 P2P 或最低延迟中转'
                        : hasRelays
                        ? '自动按 局域网 LAN → 公网直连 → IPv6 → 国内 P2P → 最低延迟中转 择优连接'
                        : '局域网直连'
                    }
                    onClick={() => {
                      setMenuState(null);
                      if (!isSmartDirectActive) {
                        switchRoute(dev, hasRelays || hasDevDirect || isMenuAutoPublicDirect ? 'auto' : 'lan');
                      }
                    }}
                  >
                    <Zap size={13} />
                    <span>
                      {menuSelfRelayKey
                        ? '智能优选（直连本机）'
                        : isMenuAutoPublicDirect || hasDevDirect
                        ? '智能优选（公网直连优先）'
                        : hasRelays
                        ? '智能优选（直连 / P2P / 中转）'
                        : '局域网直连 (LAN)'}
                    </span>
                    {isSmartDirectActive && <Check size={13} className="route-switcher-check" />}
                  </button>
                )}
                {switchableMenuRelays.map((r) => {
                  const matchesThisRelay =
                    activeMenuRoute?.transport === 'Relay' &&
                    ((activeMenuRelayUrlKey && normalizeRelayUrlKey(r.url) === activeMenuRelayUrlKey) ||
                      (!activeMenuRelayUrlKey && activeMenuRoute.relayName === r.name));
                  const isPinnedActive = isConnected && activeMenuRoute?.routeMode === 'relay' && matchesThisRelay;
                  const isAutoFallbackHere = isConnected && activeMenuRoute?.routeMode !== 'relay' && matchesThisRelay;
                  return (
                    <button
                      key={r.url}
                      className={`card-menu-item ${isPinnedActive ? 'active' : ''}`}
                      onClick={() => {
                        setMenuState(null);
                        if (!isPinnedActive) {
                          switchRoute(dev, 'relay', { url: r.url, name: r.name });
                        }
                      }}
                    >
                      <Globe size={13} />
                      <span>{menuSelfRelayKey ? `借道中转：${r.name}` : `中转：${r.name}`}</span>
                      {isPinnedActive ? (
                        <Check size={13} className="route-switcher-check" />
                      ) : isAutoFallbackHere ? (
                        <span className="card-menu-active-tag">回退中</span>
                      ) : null}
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

              {isUnraidDevice(dev) && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    onConnect(dev, 'auto', undefined, 'web');
                  }}
                >
                  <Globe size={13} color="#fb923c" />
                  <span>打开 UNRAID 管理网页</span>
                </button>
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

              {onConfigureRelayScope && (Boolean(dev.is_relay_host) || Boolean(dev.self_relay_url)) && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    onConfigureRelayScope(dev);
                  }}
                >
                  <SlidersHorizontal size={13} color="#60a5fa" />
                  <span>分配中转主机</span>
                </button>
              )}

              <button
                className="card-menu-item"
                onClick={() => openMoveDeviceModal(dev)}
              >
                <FolderInput size={13} />
                <span>移动到分组</span>
                {deviceGroups[dev.id] && <span className="card-menu-active-tag">自定义</span>}
              </button>

              {onSwitchRelayRole &&
                (dev.os || '').toLowerCase() === 'linux' &&
                !isUnraidDevice(dev) &&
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

              {onEditDirectEndpoint && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    onEditDirectEndpoint(dev);
                  }}
                >
                  <Plug size={13} />
                  <span style={{ whiteSpace: 'nowrap' }}>公网直连 IPv4/DDNS</span>
                  {directEndpoints[dev.id] && <span className="card-menu-active-tag">已配</span>}
                </button>
              )}

              {(isConnected || (dev.online && hasAnyKey)) && hasRelay && onSyncRelaysToDevice && (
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

              {(hasRelay || hasDevDirect || (dev.lan_ips && dev.lan_ips.length > 0)) && (
                <>
                  <div className="card-menu-divider" />
                  <button
                    className="card-menu-item"
                    title="解除固定线路锁定，自动按 LAN → 公网直连 → IPv6 → P2P → 最低延迟中转择优连接"
                    onClick={() => {
                      setMenuState(null);
                      if (!isAutoModeNow) {
                        switchRoute(dev, 'auto');
                      }
                    }}
                  >
                    <Zap size={13} />
                    <span style={{ whiteSpace: 'nowrap' }}>智能优选 (直连/P2P)</span>
                    {isAutoModeNow && <span className="card-menu-active-tag">当前</span>}
                  </button>
                </>
              )}

              {dev.lan_ips && dev.lan_ips.length > 0 && (
                <button
                  className="card-menu-item"
                  onClick={() => {
                    setMenuState(null);
                    if (!isLanPinnedNow) {
                      switchRoute(dev, 'lan');
                    }
                  }}
                >
                  <Wifi size={13} />
                  <span>强制仅局域网直连 (LAN)</span>
                  {isLanPinnedNow && <span className="card-menu-active-tag">当前</span>}
                </button>
              )}

              {switchableMenuRelays.length === 0 ? (
                (hasRelay || dev.source === 'relay') && !menuSelfRelayKey && (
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
                switchableMenuRelays.map((r) => {
                  const matchesThisRelay =
                    activeMenuRoute?.transport === 'Relay' &&
                    ((activeMenuRelayUrlKey && normalizeRelayUrlKey(r.url) === activeMenuRelayUrlKey) ||
                      (!activeMenuRelayUrlKey && activeMenuRoute.relayName === r.name));
                  const isPinnedActive = isConnected && activeMenuRoute?.routeMode === 'relay' && matchesThisRelay;
                  return (
                    <button
                      key={r.url}
                      className="card-menu-item"
                      onClick={() => {
                        setMenuState(null);
                        if (!isPinnedActive) {
                          switchRoute(dev, 'relay', { url: r.url, name: r.name });
                        }
                      }}
                    >
                      <Globe size={13} />
                      <span>{menuSelfRelayKey ? `借道中转：${r.name}` : `通过中转：${r.name}`}</span>
                      {isPinnedActive && <span className="card-menu-active-tag">当前</span>}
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

              <div className="card-menu-divider" />
              <button
                className="card-menu-item danger"
                onClick={() => {
                  setMenuState(null);
                  if (onRequestRemoveDevice) {
                    onRequestRemoveDevice(dev);
                  } else if (dev.source === 'manual') {
                    onRemoveManual(dev.id);
                  }
                }}
              >
                <Trash2 size={13} />
                <span>{dev.source === 'manual' ? '删除此手动主机' : '移除 / 卸载主机'}</span>
              </button>
            </div>,
            document.body
          );
        })()}
      {relayHover &&
        !menuState &&
        !activeDrag &&
        (() => {
          const summary = relayHostSummaryByDeviceId.get(relayHover.deviceId);
          const targetDev = devices.find((d) => d.id === relayHover.deviceId);
          if (!summary) return null;
          return createPortal(
            <div
              ref={relayHoverRef}
              className="relay-hosts-hover-card"
              style={{
                left: relayHover.anchorLeft,
                top: relayHoverTop ?? relayHover.anchorTop,
                visibility: relayHoverTop !== null ? 'visible' : 'hidden',
              }}
              onMouseEnter={cancelRelayHoverClose}
              onMouseLeave={scheduleRelayHoverClose}
              onClick={(e) => e.stopPropagation()}
            >
              <div className="relay-hosts-hover-head">
                <div className="relay-hosts-hover-title-wrap">
                  <span className="relay-hosts-hover-title">{summary.relayName}</span>
                  <span className={`relay-hosts-hover-mode ${summary.isScoped ? 'is-scoped' : 'is-global'}`}>
                    {summary.isScoped ? '仅指定主机' : '全局中转'}
                  </span>
                </div>
                <span className="relay-hosts-hover-total">{summary.onlineCount} 台</span>
              </div>
              {summary.hosts.length === 0 ? (
                <div className="relay-hosts-hover-empty">暂无其他主机挂载此中转</div>
              ) : (
                <div className="relay-hosts-hover-list">
                  {summary.hosts.map((h) => (
                    <div key={h.id} className={`relay-hosts-hover-item is-${h.status}`}>
                      <span
                        className={`dot ${h.status === 'online' ? 'online' : h.status === 'pending' ? 'standby' : 'offline'}`}
                        style={{ width: 6, height: 6, flexShrink: 0 }}
                      />
                      {renderOsIcon(h.os)}
                      <span className="relay-hosts-hover-name">{h.name}</span>
                      <span className={`relay-hosts-hover-status is-${h.status}`}>
                        {h.status === 'online' ? '在线' : h.status === 'pending' ? '待同步' : '离线'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              <div
                className="relay-hosts-hover-foot"
                onClick={() => {
                  cancelRelayHoverClose();
                  setRelayHover(null);
                  if (targetDev && onConfigureRelayScope) {
                    onConfigureRelayScope(targetDev);
                  } else {
                    onOpenSettings('relay');
                  }
                }}
              >
                <SlidersHorizontal size={10.5} />
                <span>点击数字或此处调整适用主机</span>
              </div>
            </div>,
            document.body
          );
        })()}
      {activeDrag &&
        createPortal(
          <div
            className={`sidebar-drag-ghost ${activeDrag.kind === 'group' ? 'group' : 'device'}`}
            style={{
              width: activeDrag.ghostWidth,
              height: activeDrag.ghostHeight,
              transform: `translate3d(${Math.round(
                activeDrag.startLeft + Math.max(-10, Math.min(10, (activeDrag.clientX - activeDrag.startX) * 0.25))
              )}px, ${Math.round(activeDrag.clientY - activeDrag.offsetY)}px, 0)`,
            }}
            aria-hidden="true"
          >
            {activeDrag.kind === 'device' ? (
              <>
                <div className="device-row-main">
                  <span
                    className={`dot ${activeDrag.connected ? 'online' : activeDrag.online ? 'standby' : 'offline'}`}
                    style={{ flexShrink: 0 }}
                  />
                  {renderOsIcon(activeDrag.os)}
                  <span className="device-row-name">{activeDrag.label}</span>
                </div>
                {activeDrag.routePillLabel && (
                  <span className={`badge ${activeDrag.routePillToneClass} device-route-pill`}>
                    <span className="device-relay-badge-name">{activeDrag.routePillLabel}</span>
                  </span>
                )}
              </>
            ) : (
              <>
                <span className={`group-icon ${activeDrag.tone}`}>
                  {activeDrag.tone === 'lan' ? (
                    <Home size={11} />
                  ) : activeDrag.tone === 'relay' ? (
                    <Globe size={11} />
                  ) : activeDrag.tone === 'vps' ? (
                    <Cloud size={11} />
                  ) : activeDrag.tone === 'vm' ? (
                    <Server size={11} />
                  ) : (
                    <Layers size={11} />
                  )}
                </span>
                <span className="group-label">{activeDrag.label}</span>
                <span className="sidebar-drag-ghost-count">{activeDrag.countLabel}</span>
              </>
            )}
          </div>,
          document.body
        )}
      {renameGroupModal &&
        createPortal(
          <div className="modal-backdrop">
            <div className="modal-card" style={{ width: 416 }}>
              <div className="modal-title" style={{ marginBottom: 8 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                  <span className="settings-nav-icon blue">
                    <Pencil size={14} />
                  </span>
                  <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                    重命名分组
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-icon"
                  title="关闭"
                  aria-label="关闭"
                  onClick={() => setRenameGroupModal(null)}
                >
                  <X size={14} />
                </button>
              </div>
              <div className="settings-pane-sub" style={{ marginBottom: 14 }}>
                自定义左侧边栏分组显示名称（不影响主机底层功能，自动通过 E2EE 同步到其他主控端）。
              </div>
              <div className="field" style={{ marginBottom: 4 }}>
                <label>分组显示名称（默认：{renameGroupModal.defaultLabel}）</label>
                <input
                  type="text"
                  autoFocus
                  maxLength={32}
                  value={renameGroupInput}
                  placeholder={renameGroupModal.defaultLabel}
                  onChange={(e) => setRenameGroupInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSaveGroupRename();
                    }
                  }}
                />
              </div>
              <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
                <div>
                  {renameGroupModal.isRenamed && (
                    <button type="button" className="btn btn-sm" onClick={handleResetGroupRename}>
                      <RotateCcw size={12} />
                      恢复默认
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="button" className="btn" onClick={() => setRenameGroupModal(null)}>
                    取消
                  </button>
                  <button type="button" className="btn btn-primary" onClick={handleSaveGroupRename}>
                    <Check size={13} />
                    保存名称
                  </button>
                </div>
              </div>
            </div>
          </div>,
          document.body
        )}

      {moveDeviceModal &&
        (() => {
          const defaultKey = canonicalDefaultGroupKey(moveDeviceModal);
          const defaultMeta = getGroupDisplayMeta(defaultKey, groupNames);
          const currentKey = (deviceGroups[moveDeviceModal.id] || '').trim() || defaultKey;
          const hasOverride = Boolean(deviceGroups[moveDeviceModal.id]);
          const candidateKeys = Array.from(
            new Set<string>([
              ...grouped.map(([k]) => k).filter((k) => k !== RELAY_VPS_GROUP_KEY || moveDeviceModal.is_relay_host),
              defaultKey,
              'Home LAN',
              'Overseas VPS',
              'Unraid',
            ])
          ).filter((k) => k !== RELAY_VPS_GROUP_KEY || moveDeviceModal.is_relay_host);
          const countByGroup = new Map<string, number>(grouped.map(([k, list]) => [k, list.length]));

          return createPortal(
            <div className="modal-backdrop">
              <div className="modal-card" style={{ width: 432 }}>
                <div className="modal-title" style={{ marginBottom: 8 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
                    <span className="settings-nav-icon blue">
                      <FolderInput size={14} />
                    </span>
                    <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      移动主机到分组
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-icon"
                    title="关闭"
                    aria-label="关闭"
                    onClick={() => setMoveDeviceModal(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
                <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
                  为主机「<strong style={{ color: 'var(--text-primary)' }}>{moveDeviceModal.name}</strong>」选择侧边栏分组，空分组将自动隐藏。
                </div>

                <div className="move-group-list">
                  {candidateKeys.map((gKey) => {
                    const meta = getGroupDisplayMeta(gKey, groupNames);
                    const selected = !moveCustomGroupInput.trim() && moveTargetGroup === gKey;
                    const cnt = countByGroup.get(gKey) || 0;
                    return (
                      <button
                        key={gKey}
                        type="button"
                        className={`move-group-option ${selected ? 'selected' : ''}`}
                        onClick={() => {
                          setMoveCustomGroupInput('');
                          setMoveTargetGroup(gKey);
                        }}
                      >
                        <span className={`group-icon ${meta.tone}`}>
                          {meta.tone === 'lan' ? (
                            <Home size={11} />
                          ) : meta.tone === 'unraid' ? (
                            <HardDrive size={11} />
                          ) : meta.tone === 'relay' ? (
                            <Globe size={11} />
                          ) : meta.tone === 'vps' ? (
                            <Cloud size={11} />
                          ) : meta.tone === 'vm' ? (
                            <Server size={11} />
                          ) : (
                            <Layers size={11} />
                          )}
                        </span>
                        <span className="move-group-option-label">{meta.label}</span>
                        {gKey === defaultKey && <span className="move-group-option-tag">默认</span>}
                        {gKey === currentKey && <span className="move-group-option-tag current">当前</span>}
                        <span className="move-group-option-count">{cnt} 台</span>
                        {selected && <Check size={13} color="#60a5fa" style={{ flexShrink: 0 }} />}
                      </button>
                    );
                  })}
                </div>

                <div className="field" style={{ marginTop: 12, marginBottom: 4 }}>
                  <label>或新建自定义分组</label>
                  <input
                    type="text"
                    maxLength={32}
                    value={moveCustomGroupInput}
                    placeholder="输入新分组名（如：常用电脑、天津机房）"
                    onChange={(e) => setMoveCustomGroupInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleConfirmMoveDevice();
                      }
                    }}
                  />
                </div>

                <div className="modal-footer" style={{ justifyContent: 'space-between' }}>
                  <div>
                    {hasOverride && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        title={`恢复自动分组（${defaultMeta.label}）`}
                        onClick={() => commitDeviceMove(moveDeviceModal, null)}
                      >
                        <RotateCcw size={12} />
                        恢复默认分组
                      </button>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" className="btn" onClick={() => setMoveDeviceModal(null)}>
                      取消
                    </button>
                    <button type="button" className="btn btn-primary" onClick={handleConfirmMoveDevice}>
                      <Check size={13} />
                      确认移动
                    </button>
                  </div>
                </div>
              </div>
            </div>,
            document.body
          );
        })()}
    </aside>
  );
};
