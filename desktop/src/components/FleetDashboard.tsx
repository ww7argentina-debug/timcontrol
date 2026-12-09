import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  Activity,
  ArrowDown,
  ArrowUp,
  ArrowUpCircle,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Cloud,
  EthernetPort,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  Home,
  LayoutGrid,
  List,
  Moon,
  PanelLeftOpen,
  Pencil,
  RefreshCw,
  RotateCcw,
  Search,
  Server,
  SlidersHorizontal,
  Sun,
  Terminal,
  Wifi,
  X,
} from 'lucide-react';
import { DeviceInfo, DeviceTelemetry, ProbeTargetSpec } from '../lib/protocol';
import { LanProbeStatus, TabViewKind } from '../types';
import { formatBytesShort, meterTone } from '../lib/trafficFormat';
import {
  inferDeviceRegion,
  isHomeLanDevice,
  isUnraidDevice,
  REGION_CATALOG,
  RegionFlag,
} from '../lib/regions';
import { DotGlobe, GlobeClusterPin } from './DotGlobe';
import { notifyLocalVaultChanged, VAULT_APPLIED_EVENT } from '../lib/vault';
import {
  fetchKiwiLiveInfo,
  getCachedKiwiLiveInfo,
  isVpsBindingActive,
  KiwiLiveInfo,
  loadVpsBindings,
  VPS_PROVIDERS_CHANGED_EVENT,
  VpsProviderBinding,
} from '../lib/vpsProvider';

export interface NodeLocalMeta {
  regionCode?: string; // "AUTO" | "" | ISO-2 | "LAN"
  expiryDate?: string; // "YYYY-MM-DD"
  note?: string;
}

export interface FleetDashboardProps {
  visible: boolean;
  devices: DeviceInfo[];
  lanProbesById?: Record<string, LanProbeStatus>;
  sidebarHidden: boolean;
  isMac: boolean;
  isWindowFullscreen: boolean;
  onExpandSidebar: () => void;
  onSelectDevice: (device: DeviceInfo, initialView?: TabViewKind) => void;
  onOpenUpdateSettings: () => void;
  onOpenVpsPanel?: (device: DeviceInfo) => void;
  onPushProbeTargets?: (
    targets: ProbeTargetSpec[]
  ) => Promise<{ succeeded: number; failed: number; error?: string }>;
}

const FLEET_THEME_KEY = 'wangcontrol_fleet_theme_v1';
const LEGACY_FLEET_THEME_KEY = 'timcontrol_fleet_theme_v1';
const NODE_META_KEY = 'wangcontrol_node_meta_v1';
const LEGACY_NODE_META_KEY = 'timcontrol_node_meta_v1';
const PROBE_TARGETS_KEY = 'wangcontrol_probe_targets_v1';
const LEGACY_PROBE_TARGETS_KEY = 'timcontrol_probe_targets_v1';
const FLEET_ORDER_KEY = 'wangcontrol_fleet_order_v1';
const FLEET_HERO_COLLAPSED_KEY = 'wangcontrol_fleet_hero_collapsed_v1';
const FLEET_DRAG_THRESHOLD_PX = 6;

function readFleetStorage(newKey: string, legacyKey: string): string | null {
  try {
    const cur = localStorage.getItem(newKey);
    if (cur !== null) return cur;
    const legacy = localStorage.getItem(legacyKey);
    if (legacy !== null) {
      localStorage.setItem(newKey, legacy);
      return legacy;
    }
  } catch {
    // ignore
  }
  return null;
}

const PROBE_PRESETS: Array<{ id: string; name: string; targets: ProbeTargetSpec[] }> = [
  {
    id: 'sh',
    name: '上海三网',
    targets: [
      { key: 'CT', label: '电信', target: 'sh.189.cn:443' },
      { key: 'CU', label: '联通', target: 'sh-cu-v4.ip.zstaticcdn.com:80' },
      { key: 'CM', label: '移动', target: 'sh-cm-v4.ip.zstaticcdn.com:80' },
    ],
  },
  {
    id: 'gd',
    name: '广州三网',
    targets: [
      { key: 'CT', label: '电信', target: 'gd-ct-v4.ip.zstaticcdn.com:80' },
      { key: 'CU', label: '联通', target: 'gd-cu-v4.ip.zstaticcdn.com:80' },
      { key: 'CM', label: '移动', target: 'gd-cm-v4.ip.zstaticcdn.com:80' },
    ],
  },
  {
    id: 'bj',
    name: '北京三网',
    targets: [
      { key: 'CT', label: '电信', target: 'bj-ct-v4.ip.zstaticcdn.com:80' },
      { key: 'CU', label: '联通', target: 'bj-cu-v4.ip.zstaticcdn.com:80' },
      { key: 'CM', label: '移动', target: 'bj-cm-v4.ip.zstaticcdn.com:80' },
    ],
  },
];

const DEFAULT_PROBE_TARGETS: ProbeTargetSpec[] = PROBE_PRESETS[0].targets;

type GroupFilter = 'all' | 'lan' | 'unraid' | 'relay' | 'vps';
type SortMode = 'default' | 'latency' | 'cpu' | 'mem' | 'speed' | 'traffic' | 'expiry';

interface FleetDragState {
  mode: 'grid' | 'list';
  sourceId: string;
  label: string;
  regionCode: string;
  isRelay: boolean;
  targetId: string | null;
  targetPosition: 'before' | 'after' | null;
  clientX: number;
  clientY: number;
}

interface PendingFleetDrag {
  mode: 'grid' | 'list';
  sourceId: string;
  label: string;
  regionCode: string;
  isRelay: boolean;
  startX: number;
  startY: number;
}

function loadFleetOrder(): string[] {
  try {
    const raw = localStorage.getItem(FLEET_ORDER_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter((id): id is string => typeof id === 'string' && id.length > 0);
      }
    }
  } catch {
    // ignore
  }
  return [];
}

function loadHeroCollapsed(): boolean {
  try {
    return localStorage.getItem(FLEET_HERO_COLLAPSED_KEY) === '1';
  } catch {
    // ignore
  }
  return false;
}

function loadFleetTheme(): 'dark' | 'light' {
  try {
    const v = readFleetStorage(FLEET_THEME_KEY, LEGACY_FLEET_THEME_KEY);
    if (v === 'light' || v === 'dark') return v;
  } catch {
    // ignore
  }
  return 'dark';
}

function loadNodeMetaMap(): Record<string, NodeLocalMeta> {
  try {
    const raw = readFleetStorage(NODE_META_KEY, LEGACY_NODE_META_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return {};
}

function loadSavedProbeTargets(): ProbeTargetSpec[] {
  try {
    const raw = readFleetStorage(PROBE_TARGETS_KEY, LEGACY_PROBE_TARGETS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as ProbeTargetSpec[];
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Auto-migrate legacy v0.6.43 port-53 DNS targets that blocked overseas IPs
        const hasLegacyBlocked = parsed.some(
          (p) => p.target === '202.96.209.133:53' || p.target === '211.136.112.50:53'
        );
        if (!hasLegacyBlocked) return parsed;
      }
    }
  } catch {
    // ignore
  }
  return DEFAULT_PROBE_TARGETS;
}

function splitRateDisplay(bps: number): { num: string; unit: string } {
  if (!Number.isFinite(bps) || bps <= 0) return { num: '0', unit: 'B/s' };
  if (bps < 1024) return { num: String(Math.round(bps)), unit: 'B/s' };
  if (bps < 1024 * 1024) return { num: (bps / 1024).toFixed(bps < 10 * 1024 ? 1 : 0), unit: 'KB/s' };
  if (bps < 1024 * 1024 * 1024) return { num: (bps / (1024 * 1024)).toFixed(1), unit: 'MB/s' };
  return { num: (bps / (1024 * 1024 * 1024)).toFixed(2), unit: 'GB/s' };
}

function formatRateCompact(bps: number): string {
  const { num, unit } = splitRateDisplay(bps);
  return `${num} ${unit}`;
}

function formatUptimeDays(sec?: number): string {
  if (!sec || sec <= 0) return '--';
  const days = Math.floor(sec / 86400);
  if (days >= 1) return `${days} 天`;
  const hrs = Math.floor(sec / 3600);
  if (hrs >= 1) return `${hrs} 小时`;
  return `${Math.max(1, Math.floor(sec / 60))} 分`;
}

function daysUntilExpiry(isoDate?: string): number | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return null;
  const [y, m, d] = isoDate.split('-').map(Number);
  const target = new Date(y, m - 1, d, 23, 59, 59).getTime();
  const diff = Math.ceil((target - Date.now()) / 86400000);
  return diff;
}

function probeBarTone(ms: number): 'empty' | 'fast' | 'good' | 'fair' | 'warn' | 'crit' {
  if (ms === -2) return 'empty';
  if (ms < 0 || ms >= 240) return 'crit';
  if (ms >= 160) return 'warn';
  if (ms >= 110) return 'fair';
  if (ms >= 60) return 'good';
  return 'fast';
}

function probeBarHeightPx(ms: number): number {
  if (ms === -2) return 2;
  if (ms < 0) return 11;
  const clamped = Math.max(15, Math.min(240, ms));
  const ratio = (clamped - 15) / (240 - 15);
  return Math.round((3 + ratio * 8) * 10) / 10;
}

function lanProbeBarTone(ms: number): 'empty' | 'fast' | 'good' | 'fair' | 'warn' | 'crit' {
  if (ms === -2) return 'empty';
  if (ms < 0 || ms >= 80) return 'crit';
  if (ms >= 30) return 'warn';
  if (ms >= 12) return 'fair';
  if (ms >= 4) return 'good';
  return 'fast';
}

function lanProbeBarHeightPx(ms: number): number {
  if (ms === -2) return 2;
  if (ms < 0) return 11;
  const clamped = Math.max(1, Math.min(80, ms));
  const ratio = (clamped - 1) / (80 - 1);
  return Math.round((3 + ratio * 8) * 10) / 10;
}

function formatRemoteNicSummary(tel?: DeviceTelemetry): string {
  if (!tel?.net_medium) return '';
  const kind = tel.net_medium === 'wifi' ? 'Wi-Fi' : '有线';
  const mbps = tel.net_link_mbps || 0;
  if (mbps >= 1000) {
    const gbps = mbps % 1000 === 0 ? `${mbps / 1000}G` : `${(mbps / 1000).toFixed(1)}G`;
    return `${kind} ${gbps}`;
  }
  if (mbps > 0) return `${kind} ${mbps}M`;
  return kind;
}

function classifyGroup(dev: DeviceInfo): 'lan' | 'unraid' | 'relay' | 'vps' {
  if (dev.is_relay_host) return 'relay';
  if (isUnraidDevice(dev)) return 'unraid';
  if (isHomeLanDevice(dev)) return 'lan';
  return 'vps';
}

export const FleetDashboard: React.FC<FleetDashboardProps> = ({
  visible,
  devices,
  lanProbesById = {},
  sidebarHidden,
  isMac,
  isWindowFullscreen,
  onExpandSidebar,
  onSelectDevice,
  onOpenUpdateSettings,
  onOpenVpsPanel,
  onPushProbeTargets,
}) => {
  const [vpsBindings, setVpsBindings] = useState<Record<string, VpsProviderBinding>>(loadVpsBindings);
  const [kiwiById, setKiwiById] = useState<Record<string, KiwiLiveInfo>>(() => {
    const initial: Record<string, KiwiLiveInfo> = {};
    for (const [id, b] of Object.entries(loadVpsBindings())) {
      if (isVpsBindingActive(b)) {
        const c = getCachedKiwiLiveInfo(b.veid);
        if (c) initial[id] = c;
      }
    }
    return initial;
  });
  const [theme, setTheme] = useState<'dark' | 'light'>(loadFleetTheme);
  const [heroCollapsed, setHeroCollapsed] = useState<boolean>(loadHeroCollapsed);
  const [customOrder, setCustomOrder] = useState<string[]>(loadFleetOrder);
  const [fleetDrag, setFleetDrag] = useState<FleetDragState | null>(null);
  const [privacyMode, setPrivacyMode] = useState(false);
  const [groupFilter, setGroupFilter] = useState<GroupFilter>('all');
  const [regionFilter, setRegionFilter] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('default');
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [nodeMetaMap, setNodeMetaMap] = useState<Record<string, NodeLocalMeta>>(loadNodeMetaMap);
  const [editingDevice, setEditingDevice] = useState<DeviceInfo | null>(null);
  const [showProbeModal, setShowProbeModal] = useState(false);
  const [probeTargets, setProbeTargets] = useState<ProbeTargetSpec[]>(loadSavedProbeTargets);
  const [globeFocus, setGlobeFocus] = useState<{ lat: number; lon: number; seq: number } | null>(null);

  // Rolling 10-minute aggregate bandwidth history (sampled every 3s, up to 120 points)
  const [bwSeries, setBwSeries] = useState<Array<{ rx: number; tx: number }>>([]);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const fleetDragRef = useRef<FleetDragState | null>(null);
  const pendingDragRef = useRef<PendingFleetDrag | null>(null);
  const suppressClickRef = useRef(false);
  const suppressClickTimerRef = useRef<number | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const autoScrollRafRef = useRef<number | null>(null);
  const lastPointerRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const visibleIdsRef = useRef<string[]>([]);
  const fullOrderIdsRef = useRef<string[]>([]);
  const sortModeRef = useRef<SortMode>(sortMode);
  sortModeRef.current = sortMode;

  useEffect(() => {
    return () => {
      if (suppressClickTimerRef.current) window.clearTimeout(suppressClickTimerRef.current);
      if (autoScrollRafRef.current !== null) window.cancelAnimationFrame(autoScrollRafRef.current);
      if (dragCleanupRef.current) dragCleanupRef.current();
      document.body.classList.remove('fleet-reordering');
    };
  }, []);

  // Load cached/live BandwagonHost KiwiVM official billing & status for bound VPS nodes while Fleet is visible
  useEffect(() => {
    let active = true;
    const refreshBindingsAndKiwi = () => {
      const bindings = loadVpsBindings();
      setVpsBindings(bindings);
      if (!visible) return;
      for (const dev of devices) {
        const b = bindings[dev.id];
        if (!isVpsBindingActive(b)) continue;
        const cached = getCachedKiwiLiveInfo(b.veid);
        if (cached) {
          setKiwiById((prev) => (prev[dev.id]?.fetchedAt === cached.fetchedAt ? prev : { ...prev, [dev.id]: cached }));
        }
        void fetchKiwiLiveInfo(b, { force: false }).then((res) => {
          if (active && res.ok && res.info) {
            setKiwiById((prev) => ({ ...prev, [dev.id]: res.info! }));
          }
        });
      }
    };
    refreshBindingsAndKiwi();
    window.addEventListener(VPS_PROVIDERS_CHANGED_EVENT, refreshBindingsAndKiwi);
    const timer = visible ? window.setInterval(refreshBindingsAndKiwi, 120_000) : null;
    return () => {
      active = false;
      window.removeEventListener(VPS_PROVIDERS_CHANGED_EVENT, refreshBindingsAndKiwi);
      if (timer !== null) window.clearInterval(timer);
    };
  }, [visible, devices]);

  useEffect(() => {
    const onVaultApplied = () => {
      setCustomOrder(loadFleetOrder());
      setHeroCollapsed(loadHeroCollapsed());
      setTheme(loadFleetTheme());
      setNodeMetaMap(loadNodeMetaMap());
      setProbeTargets(loadSavedProbeTargets());
    };
    window.addEventListener(VAULT_APPLIED_EVENT, onVaultApplied);
    return () => window.removeEventListener(VAULT_APPLIED_EVENT, onVaultApplied);
  }, []);

  const toggleHeroCollapsed = () => {
    setHeroCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(FLEET_HERO_COLLAPSED_KEY, next ? '1' : '0');
        notifyLocalVaultChanged();
      } catch {
        // ignore
      }
      return next;
    });
  };

  const resetCustomOrder = () => {
    setCustomOrder([]);
    try {
      localStorage.removeItem(FLEET_ORDER_KEY);
      notifyLocalVaultChanged();
    } catch {
      // ignore
    }
  };

  const toggleTheme = () => {
    setTheme((prev) => {
      const next = prev === 'dark' ? 'light' : 'dark';
      try {
        localStorage.setItem(FLEET_THEME_KEY, next);
        notifyLocalVaultChanged();
      } catch {
        // ignore
      }
      return next;
    });
  };

  const saveNodeMeta = (deviceId: string, nextMeta: NodeLocalMeta) => {
    setNodeMetaMap((prev) => {
      const updated = { ...prev, [deviceId]: nextMeta };
      try {
        localStorage.setItem(NODE_META_KEY, JSON.stringify(updated));
        notifyLocalVaultChanged();
      } catch {
        // ignore
      }
      return updated;
    });
  };

  // Enrich every device with resolved region + expiry + group
  const enrichedNodes = useMemo(() => {
    return devices.map((dev, idx) => {
      const meta = nodeMetaMap[dev.id] || {};
      const region = inferDeviceRegion(dev, meta.regionCode);
      const grp = classifyGroup(dev);
      const expDays = daysUntilExpiry(meta.expiryDate);
      const tel = dev.telemetry;
      const cpuPct = tel?.cpu_pct ?? dev.cpu_percent ?? 0;
      const memPct = tel?.mem_pct ?? dev.mem_percent ?? 0;
      const rxRate = tel?.net_rx_rate ?? 0;
      const txRate = tel?.net_tx_rate ?? 0;
      const cycleRx = tel?.cycle_rx_bytes ?? 0;
      const cycleTx = tel?.cycle_tx_bytes ?? 0;
      const cycleBilled = tel?.cycle_billed ?? cycleRx + cycleTx;
      const yearRx = tel?.year_rx_bytes ?? cycleRx;
      const yearTx = tel?.year_tx_bytes ?? cycleTx;
      const lanProbe = lanProbesById[dev.id];
      let avgLatencyMs: number | null = null;
      if (tel?.probes && tel.probes.length > 0) {
        const valid = tel.probes
          .slice(0, 3)
          .map((p) => (p.last_ms >= 0 ? p.last_ms : p.avg_ms >= 0 ? p.avg_ms : -1))
          .filter((ms) => ms >= 0);
        if (valid.length > 0) {
          avgLatencyMs = valid.reduce((a, b) => a + b, 0) / valid.length;
        }
      } else if ((grp === 'lan' || grp === 'unraid') && lanProbe?.reachable && lanProbe.rttMs !== null) {
        avgLatencyMs = lanProbe.rttMs;
      }
      return {
        dev,
        index: idx,
        meta,
        region,
        grp,
        expDays,
        tel,
        lanProbe,
        cpuPct,
        memPct,
        rxRate,
        txRate,
        cycleRx,
        cycleTx,
        cycleBilled,
        yearRx,
        yearTx,
        avgLatencyMs,
      };
    });
  }, [devices, nodeMetaMap, lanProbesById]);

  // Global fleet aggregate metrics
  const fleetTotals = useMemo(() => {
    let onlineCount = 0;
    let totalRxRate = 0;
    let totalTxRate = 0;
    let monthRx = 0;
    let monthTx = 0;
    let yearRx = 0;
    let yearTx = 0;
    let topCpuName = '';
    let topCpuPct = -1;
    let nearestExpiry: { name: string; days: number; date: string } | null = null;
    let lanCount = 0;
    let unraidCount = 0;
    let relayCount = 0;
    let vpsCount = 0;

    for (const n of enrichedNodes) {
      if (n.grp === 'lan') lanCount++;
      else if (n.grp === 'unraid') unraidCount++;
      else if (n.grp === 'relay') relayCount++;
      else vpsCount++;

      if (n.dev.online) {
        onlineCount++;
        totalRxRate += n.rxRate;
        totalTxRate += n.txRate;
        if (n.cpuPct > topCpuPct) {
          topCpuPct = n.cpuPct;
          topCpuName = n.dev.name;
        }
      }
      monthRx += n.cycleRx;
      monthTx += n.cycleTx;
      yearRx += n.yearRx;
      yearTx += n.yearTx;

      if (n.expDays !== null && n.meta.expiryDate) {
        if (!nearestExpiry || n.expDays < nearestExpiry.days) {
          nearestExpiry = { name: n.dev.name, days: n.expDays, date: n.meta.expiryDate };
        }
      }
    }

    return {
      total: enrichedNodes.length,
      onlineCount,
      totalRxRate,
      totalTxRate,
      monthRx,
      monthTx,
      yearRx,
      yearTx,
      topCpuName,
      topCpuPct: topCpuPct < 0 ? 0 : topCpuPct,
      nearestExpiry,
      lanCount,
      unraidCount,
      relayCount,
      vpsCount,
    };
  }, [enrichedNodes]);

  // Keep latest live rates in ref so our 3s sparkline sampler doesn't restart its interval
  const latestTotalsRef = useRef({ rx: 0, tx: 0 });
  latestTotalsRef.current = { rx: fleetTotals.totalRxRate, tx: fleetTotals.totalTxRate };

  useEffect(() => {
    if (!visible) return;
    const sample = () => {
      const { rx, tx } = latestTotalsRef.current;
      setBwSeries((prev) => {
        const next = [...prev, { rx, tx }];
        return next.length > 120 ? next.slice(-120) : next;
      });
    };
    sample();
    const timer = window.setInterval(sample, 3000);
    return () => window.clearInterval(timer);
  }, [visible]);

  // Keyboard shortcut `/` focuses search input cleanly when dashboard is visible
  useEffect(() => {
    if (!visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !editingDevice && !showProbeModal) {
        const tag = (e.target as HTMLElement | null)?.tagName || '';
        if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
          e.preventDefault();
          searchInputRef.current?.focus();
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [visible, editingDevice, showProbeModal]);

  // Build globe cluster pins + region distribution pills
  const globeClusters = useMemo<GlobeClusterPin[]>(() => {
    const map = new Map<string, GlobeClusterPin>();
    for (const n of enrichedNodes) {
      const existing = map.get(n.region.code);
      if (existing) {
        existing.count += 1;
        if (n.dev.online) existing.onlineCount += 1;
      } else {
        map.set(n.region.code, {
          code: n.region.code,
          label: n.region.label,
          lat: n.region.lat,
          lon: n.region.lon,
          count: 1,
          onlineCount: n.dev.online ? 1 : 0,
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.code.localeCompare(b.code);
    });
  }, [enrichedNodes]);

  const handleToggleRegion = (code: string) => {
    setRegionFilter((prev) => {
      const next = prev === code ? null : code;
      if (next) {
        const cluster = globeClusters.find((c) => c.code === next);
        if (cluster) {
          setGlobeFocus({ lat: cluster.lat, lon: cluster.lon, seq: Date.now() });
        }
      }
      return next;
    });
  };

  // All nodes ordered by active sortMode (and customOrder in default mode)
  const sortedAllNodes = useMemo(() => {
    const orderIdx = new Map<string, number>();
    customOrder.forEach((id, i) => orderIdx.set(id, i));

    const sorted = [...enrichedNodes];
    sorted.sort((a, b) => {
      if (sortMode === 'latency') {
        const la = a.avgLatencyMs !== null ? a.avgLatencyMs : a.grp === 'lan' || a.grp === 'unraid' ? 900000 : 999999;
        const lb = b.avgLatencyMs !== null ? b.avgLatencyMs : b.grp === 'lan' || b.grp === 'unraid' ? 900000 : 999999;
        if (la !== lb) return la - lb;
      } else if (sortMode === 'cpu') {
        if (b.cpuPct !== a.cpuPct) return b.cpuPct - a.cpuPct;
      } else if (sortMode === 'mem') {
        if (b.memPct !== a.memPct) return b.memPct - a.memPct;
      } else if (sortMode === 'speed') {
        const sa = a.rxRate + a.txRate;
        const sb = b.rxRate + b.txRate;
        if (sb !== sa) return sb - sa;
      } else if (sortMode === 'traffic') {
        if (b.cycleBilled !== a.cycleBilled) return b.cycleBilled - a.cycleBilled;
      } else if (sortMode === 'expiry') {
        const ea = a.expDays === null ? 999999 : a.expDays;
        const eb = b.expDays === null ? 999999 : b.expDays;
        if (ea !== eb) return ea - eb;
      } else if (orderIdx.size > 0) {
        const ia = orderIdx.get(a.dev.id);
        const ib = orderIdx.get(b.dev.id);
        if (ia !== undefined && ib !== undefined) return ia - ib;
        if (ia !== undefined) return -1;
        if (ib !== undefined) return 1;
      }
      // default tie-breaker: online first, then Relay VPS -> Public VPS -> Unraid -> Home LAN, then name
      if (a.dev.online !== b.dev.online) return a.dev.online ? -1 : 1;
      const ord = { relay: 0, vps: 1, unraid: 2, lan: 3 };
      if (ord[a.grp] !== ord[b.grp]) return ord[a.grp] - ord[b.grp];
      return a.dev.name.localeCompare(b.dev.name);
    });
    return sorted;
  }, [enrichedNodes, sortMode, customOrder]);

  // Filtered & sorted nodes
  const visibleNodes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return sortedAllNodes.filter((n) => {
      if (groupFilter !== 'all' && n.grp !== groupFilter) return false;
      if (regionFilter && n.region.code !== regionFilter) return false;
      if (q) {
        const hay = `${n.dev.name} ${n.tel?.os_pretty || n.dev.os} ${n.region.label} ${n.region.code} ${n.meta.note || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [sortedAllNodes, groupFilter, regionFilter, searchQuery]);

  visibleIdsRef.current = visibleNodes.map((n) => n.dev.id);
  fullOrderIdsRef.current = sortedAllNodes.map((n) => n.dev.id);

  const computeFleetDropTarget = (
    drag: FleetDragState,
    clientX: number,
    clientY: number
  ): { targetId: string | null; targetPosition: 'before' | 'after' | null } => {
    const container = scrollRef.current;
    if (!container) return { targetId: null, targetPosition: null };

    if (drag.mode === 'grid') {
      const cards = Array.from(container.querySelectorAll<HTMLElement>('[data-fleet-drag-id]'));
      let hitId: string | null = null;
      let nearestId: string | null = null;
      let nearestDist = Infinity;
      for (const el of cards) {
        const id = el.dataset.fleetDragId || '';
        if (!id) continue;
        const r = el.getBoundingClientRect();
        if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
          hitId = id;
          break;
        }
        const pad = 16;
        if (
          clientX >= r.left - pad &&
          clientX <= r.right + pad &&
          clientY >= r.top - pad &&
          clientY <= r.bottom + pad
        ) {
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const d = Math.hypot(clientX - cx, clientY - cy);
          if (d < nearestDist) {
            nearestDist = d;
            nearestId = id;
          }
        }
      }
      const chosen = hitId || nearestId;
      if (!chosen || chosen === drag.sourceId) {
        return { targetId: null, targetPosition: null };
      }
      return { targetId: chosen, targetPosition: null };
    }

    const rows = Array.from(container.querySelectorAll<HTMLElement>('[data-fleet-row-id]'));
    if (rows.length < 2) return { targetId: null, targetPosition: null };
    const vis = visibleIdsRef.current;
    const fromIdx = vis.indexOf(drag.sourceId);
    if (fromIdx === -1) return { targetId: null, targetPosition: null };

    let chosenIdx = rows.length - 1;
    let pos: 'before' | 'after' = 'after';
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i].getBoundingClientRect();
      if (clientY < r.top + r.height / 2) {
        chosenIdx = i;
        pos = 'before';
        break;
      }
      if (clientY <= r.bottom) {
        chosenIdx = i;
        pos = 'after';
        break;
      }
    }
    const insertIdx = pos === 'before' ? chosenIdx : chosenIdx + 1;
    if (insertIdx === fromIdx || insertIdx === fromIdx + 1) {
      return { targetId: null, targetPosition: null };
    }
    const targetId = rows[chosenIdx]?.dataset.fleetRowId || null;
    if (!targetId || targetId === drag.sourceId) {
      return { targetId: null, targetPosition: null };
    }
    return { targetId, targetPosition: pos };
  };

  const beginFleetDragCandidate = (pending: PendingFleetDrag) => {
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
      const cur = fleetDragRef.current;
      const scroller = scrollRef.current;
      if (!cur || !scroller) {
        autoScrollRafRef.current = null;
        return;
      }
      const rect = scroller.getBoundingClientRect();
      const edge = 44;
      const py = lastPointerRef.current.y;
      let delta = 0;
      if (py < rect.top + edge) {
        delta = -Math.ceil(((rect.top + edge - py) / edge) * 10);
      } else if (py > rect.bottom - edge) {
        delta = Math.ceil(((py - (rect.bottom - edge)) / edge) * 10);
      }
      if (delta !== 0) {
        const before = scroller.scrollTop;
        scroller.scrollTop += delta;
        if (scroller.scrollTop !== before) {
          const hit = computeFleetDropTarget(cur, lastPointerRef.current.x, py);
          const next: FleetDragState = {
            ...cur,
            targetId: hit.targetId,
            targetPosition: hit.targetPosition,
          };
          fleetDragRef.current = next;
          setFleetDrag(next);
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
      const active = fleetDragRef.current;
      cleanup();
      if (active) {
        suppressClickRef.current = true;
        if (suppressClickTimerRef.current) window.clearTimeout(suppressClickTimerRef.current);
        suppressClickTimerRef.current = window.setTimeout(() => {
          suppressClickRef.current = false;
          suppressClickTimerRef.current = null;
        }, 140);

        if (commit && active.targetId && active.targetId !== active.sourceId) {
          const ids = [...fullOrderIdsRef.current];
          const fromIdx = ids.indexOf(active.sourceId);
          const toIdx = ids.indexOf(active.targetId);
          if (fromIdx !== -1 && toIdx !== -1 && fromIdx !== toIdx) {
            if (active.mode === 'grid') {
              ids.splice(fromIdx, 1);
              ids.splice(toIdx, 0, active.sourceId);
            } else {
              const rawInsert = active.targetPosition === 'before' ? toIdx : toIdx + 1;
              const adjusted = rawInsert > fromIdx ? rawInsert - 1 : rawInsert;
              ids.splice(fromIdx, 1);
              ids.splice(Math.max(0, Math.min(adjusted, ids.length)), 0, active.sourceId);
            }
            setCustomOrder(ids);
            try {
              localStorage.setItem(FLEET_ORDER_KEY, JSON.stringify(ids));
              notifyLocalVaultChanged();
            } catch {
              // ignore
            }
            if (sortModeRef.current !== 'default') {
              setSortMode('default');
            }
          }
        }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      lastPointerRef.current = { x: e.clientX, y: e.clientY };
      let cur = fleetDragRef.current;
      if (!cur) {
        const p = pendingDragRef.current;
        if (!p) return;
        if (Math.hypot(e.clientX - p.startX, e.clientY - p.startY) < FLEET_DRAG_THRESHOLD_PX) {
          return;
        }
        document.body.classList.add('fleet-reordering');
        cur = {
          mode: p.mode,
          sourceId: p.sourceId,
          label: p.label,
          regionCode: p.regionCode,
          isRelay: p.isRelay,
          targetId: null,
          targetPosition: null,
          clientX: e.clientX,
          clientY: e.clientY,
        };
      }
      const hit = computeFleetDropTarget(cur, e.clientX, e.clientY);
      const next: FleetDragState = {
        ...cur,
        clientX: e.clientX,
        clientY: e.clientY,
        targetId: hit.targetId,
        targetPosition: hit.targetPosition,
      };
      fleetDragRef.current = next;
      setFleetDrag(next);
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
      fleetDragRef.current = null;
      setFleetDrag(null);
      document.body.classList.remove('fleet-reordering');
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

  // Sparkline SVG geometry
  const sparkData = useMemo(() => {
    const pts = bwSeries.length > 0 ? bwSeries : [{ rx: 0, tx: 0 }];
    let peak = 1024;
    for (const p of pts) {
      if (p.rx > peak) peak = p.rx;
      if (p.tx > peak) peak = p.tx;
    }
    const W = 520;
    const H = 64;
    const maxSlots = 60;
    const slice = pts.slice(-maxSlots);
    const step = slice.length > 1 ? W / (maxSlots - 1) : W;
    const startX = W - (slice.length - 1) * step;

    const rxCoords: string[] = [];
    const txCoords: string[] = [];
    slice.forEach((p, idx) => {
      const x = slice.length === 1 ? W : startX + idx * step;
      const yRx = H - 3 - Math.min(H - 6, (p.rx / (peak * 1.15)) * (H - 8));
      const yTx = H - 3 - Math.min(H - 6, (p.tx / (peak * 1.15)) * (H - 8));
      rxCoords.push(`${x.toFixed(1)},${yRx.toFixed(1)}`);
      txCoords.push(`${x.toFixed(1)},${yTx.toFixed(1)}`);
    });

    const rxLine = rxCoords.join(' ');
    const txLine = txCoords.join(' ');
    const firstX = slice.length === 1 ? 0 : startX;
    const rxArea =
      slice.length > 1
        ? `M ${firstX.toFixed(1)},${H} L ${rxCoords.join(' L ')} L ${W},${H} Z`
        : '';
    return { rxLine, txLine, rxArea };
  }, [bwSeries]);

  const downDisp = splitRateDisplay(fleetTotals.totalRxRate);
  const upDisp = splitRateDisplay(fleetTotals.totalTxRate);
  const maskName = (name: string, idx: number) => (privacyMode ? `NODE-${String(idx + 1).padStart(2, '0')}` : name);

  return (
    <div className={`fleet-root fleet-theme-${theme}`}>
      {/* Sticky Top Header Bar */}
      <header className={`fleet-topbar ${sidebarHidden && isMac && !isWindowFullscreen ? 'mac-inset-left' : ''}`}>
        <div className="fleet-topbar-left">
          {sidebarHidden && (
            <button
              type="button"
              className="fleet-icon-btn no-drag"
              onClick={onExpandSidebar}
              title="展开左侧设备列表"
            >
              <PanelLeftOpen size={14} />
            </button>
          )}
          <span className="fleet-brand-mark">
            <Activity size={14} />
          </span>
          <span className="fleet-topbar-title">WANG Control · 全网节点监控大盘</span>
          <span className="fleet-live-pill">
            <span className="fleet-live-dot" />
            实时刷新
          </span>
        </div>

        <div className="fleet-topbar-actions no-drag">
          <button
            type="button"
            className={`fleet-tool-btn ${heroCollapsed ? 'active' : ''}`}
            style={{ width: 88 }}
            onClick={toggleHeroCollapsed}
            title={heroCollapsed ? '展开顶部全网概览与 3D 地球' : '收起顶部概览，一屏展示更多节点卡片'}
          >
            {heroCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            <span>{heroCollapsed ? '展开概览' : '收起概览'}</span>
          </button>

          <button
            type="button"
            className={`fleet-tool-btn ${privacyMode ? 'active' : ''}`}
            style={{ width: 80 }}
            onClick={() => setPrivacyMode((v) => !v)}
            title="隐藏/显示节点名称与 IP（方便截屏分享）"
          >
            {privacyMode ? <EyeOff size={13} /> : <Eye size={13} />}
            <span>{privacyMode ? '已脱敏' : '脱敏'}</span>
          </button>

          <button
            type="button"
            className="fleet-tool-btn"
            style={{ width: 84 }}
            onClick={toggleTheme}
            title={theme === 'dark' ? '切换为暖白极简浅色风格' : '切换回深色科技风格'}
          >
            {theme === 'dark' ? <Sun size={13} /> : <Moon size={13} />}
            <span>{theme === 'dark' ? '暖白浅色' : '深色模式'}</span>
          </button>

          <button
            type="button"
            className="fleet-tool-btn"
            style={{ width: 88 }}
            onClick={() => setShowProbeModal(true)}
            title="查看或自定义 VPS 电信/联通/移动三网 TCPing 探针目标"
          >
            <SlidersHorizontal size={13} />
            <span>三网探针</span>
          </button>
        </div>
      </header>

      <div className="fleet-scroll" ref={scrollRef}>
        <div className="fleet-inner">
          {/* Hero Section: Left Live Bandwidth & Totals + Right 3D DotGlobe */}
          {!heroCollapsed && (
          <section className="fleet-hero">
            <div className="fleet-hero-left">
              <div className="fleet-hero-badges fleet-num">
                <span className="fleet-online-pill">
                  <span className="fleet-online-dot" />
                  {fleetTotals.onlineCount} / {fleetTotals.total} 在线
                </span>
                {fleetTotals.topCpuName && (
                  <span className="fleet-top-cpu">
                    Top CPU{' '}
                    <strong>
                      {privacyMode ? 'NODE' : fleetTotals.topCpuName}
                    </strong>{' '}
                    {fleetTotals.topCpuPct.toFixed(1)}%
                  </span>
                )}
              </div>

              <div className="fleet-bw-row fleet-num">
                <div className="fleet-bw-block">
                  <div className="fleet-bw-label">
                    <ArrowDown size={12} />
                    全网实时下行
                  </div>
                  <div className="fleet-bw-big">
                    <span className="val">{downDisp.num}</span>
                    <span className="unit">{downDisp.unit}</span>
                  </div>
                </div>
                <div className="fleet-bw-block">
                  <div className="fleet-bw-label">
                    <ArrowUp size={12} />
                    全网实时上行
                  </div>
                  <div className="fleet-bw-big">
                    <span className="val">{upDisp.num}</span>
                    <span className="unit">{upDisp.unit}</span>
                  </div>
                </div>
              </div>

              <div className="fleet-spark-wrap">
                <svg className="fleet-spark-svg" viewBox="0 0 520 64" preserveAspectRatio="none">
                  <line x1="0" y1="62" x2="520" y2="62" className="fleet-spark-base" />
                  {sparkData.rxArea && <path d={sparkData.rxArea} className="fleet-spark-area" />}
                  {sparkData.rxLine && (
                    <polyline fill="none" points={sparkData.rxLine} className="fleet-spark-rx" />
                  )}
                  {sparkData.txLine && (
                    <polyline fill="none" points={sparkData.txLine} className="fleet-spark-tx" />
                  )}
                </svg>
                <div className="fleet-spark-foot">
                  <span>实时汇总曲线</span>
                  <span className="fleet-spark-legend">
                    <i className="line-rx" /> 下行
                    <i className="line-tx" /> 上行
                    <span className="now-tag">Now</span>
                  </span>
                </div>
              </div>

              <div className="fleet-hero-summary fleet-num">
                <div className="fleet-summary-col">
                  <div className="fleet-summary-title">本周期汇总流量</div>
                  <div className="fleet-summary-main">
                    <span className="rx">↓ {formatBytesShort(fleetTotals.monthRx)}</span>
                    <span className="tx">↑ {formatBytesShort(fleetTotals.monthTx)}</span>
                  </div>
                  <div className="fleet-summary-sub">
                    年度累计 ↓ {formatBytesShort(fleetTotals.yearRx)} · ↑ {formatBytesShort(fleetTotals.yearTx)}
                  </div>
                </div>

                <div className="fleet-summary-col">
                  <div className="fleet-summary-title">最近到期提醒</div>
                  {fleetTotals.nearestExpiry ? (
                    <>
                      <div
                        className={`fleet-summary-main ${
                          fleetTotals.nearestExpiry.days <= 7
                            ? 'crit'
                            : fleetTotals.nearestExpiry.days <= 20
                            ? 'warn'
                            : ''
                        }`}
                      >
                        {privacyMode ? 'VPS 节点' : fleetTotals.nearestExpiry.name} ·{' '}
                        {fleetTotals.nearestExpiry.days >= 0
                          ? `剩 ${fleetTotals.nearestExpiry.days} 天`
                          : `已超 ${Math.abs(fleetTotals.nearestExpiry.days)} 天`}
                      </div>
                      <div className="fleet-summary-sub">
                        到期日 {fleetTotals.nearestExpiry.date}
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="fleet-summary-main muted">—</div>
                      <div className="fleet-summary-sub">点击卡片右上角铅笔可设到期日</div>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Right Hero Column: Interactive 3D Dot-Matrix Globe + Region Filter Pills */}
            <div className="fleet-hero-right">
              <DotGlobe
                pins={globeClusters}
                theme={theme}
                activeRegion={regionFilter}
                focusTarget={globeFocus}
                size={212}
                onSelectRegion={handleToggleRegion}
              />
              <div className="fleet-region-pills fleet-num">
                {globeClusters.map((c) => (
                  <button
                    key={c.code}
                    type="button"
                    className={`fleet-region-pill ${regionFilter === c.code ? 'active' : ''}`}
                    onClick={() => handleToggleRegion(c.code)}
                    title={`点击定位地球并筛选「${c.label}」节点`}
                  >
                    <RegionFlag code={c.code} width={15} height={11} />
                    <span>{c.label}</span>
                    <strong>{c.count}</strong>
                  </button>
                ))}
              </div>
            </div>
          </section>
          )}

          {/* Middle Filter & Sort Toolbar */}
          <div className="fleet-toolbar">
            <div className="fleet-toolbar-left fleet-num">
              <span className="fleet-nodes-heading">
                节点 <strong>{visibleNodes.length}</strong>
              </span>
              <div className="fleet-group-tabs">
                {(
                  [
                    { id: 'all', label: '全部', count: fleetTotals.total },
                    { id: 'relay', label: '中转 VPS', count: fleetTotals.relayCount },
                    { id: 'vps', label: '公网 VPS', count: fleetTotals.vpsCount },
                    { id: 'unraid', label: 'UNRAID', count: fleetTotals.unraidCount },
                    { id: 'lan', label: '家庭局域网', count: fleetTotals.lanCount },
                  ] as const
                ).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className={`fleet-group-tab ${groupFilter === g.id ? 'active' : ''}`}
                    onClick={() => setGroupFilter(g.id)}
                  >
                    {g.label}
                    <span className="cnt">{g.count}</span>
                  </button>
                ))}
              </div>
              {regionFilter && (
                <button
                  type="button"
                  className="fleet-clear-region"
                  onClick={() => setRegionFilter(null)}
                  title="清除地区筛选"
                >
                  <RegionFlag code={regionFilter} width={14} height={10} />
                  <span>{globeClusters.find((c) => c.code === regionFilter)?.label || regionFilter}</span>
                  <X size={11} />
                </button>
              )}
            </div>

            <div className="fleet-toolbar-right">
              <div className="fleet-search-box">
                <Search size={13} className="fleet-search-ico" />
                <input
                  ref={searchInputRef}
                  type="text"
                  placeholder="搜索主机..."
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                />
                {searchQuery ? (
                  <button
                    type="button"
                    className="fleet-search-clear"
                    onClick={() => setSearchQuery('')}
                  >
                    <X size={11} />
                  </button>
                ) : (
                  <span className="fleet-search-kbd">/</span>
                )}
              </div>

              <select
                className="fleet-sort-select"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value as SortMode)}
                title="排序方式"
              >
                <option value="default">{customOrder.length > 0 ? '自定义排序' : '默认排序'}</option>
                <option value="latency">延迟最低</option>
                <option value="cpu">CPU 最高</option>
                <option value="mem">内存最高</option>
                <option value="speed">实时网速</option>
                <option value="traffic">本月流量</option>
                <option value="expiry">最近到期</option>
              </select>

              {customOrder.length > 0 && sortMode === 'default' && (
                <button
                  type="button"
                  className="fleet-reset-order-btn"
                  onClick={resetCustomOrder}
                  title="重置为默认排序"
                  aria-label="重置为默认排序"
                >
                  <RotateCcw size={12} />
                </button>
              )}

              <div className="fleet-view-seg">
                <button
                  type="button"
                  className={`fleet-view-btn ${viewMode === 'grid' ? 'active' : ''}`}
                  onClick={() => setViewMode('grid')}
                  title="卡片网格视图"
                >
                  <LayoutGrid size={13} />
                </button>
                <button
                  type="button"
                  className={`fleet-view-btn ${viewMode === 'list' ? 'active' : ''}`}
                  onClick={() => setViewMode('list')}
                  title="紧凑列表视图"
                >
                  <List size={13} />
                </button>
              </div>
            </div>
          </div>

          {/* Node Cards Grid or Compact Table */}
          {visibleNodes.length === 0 ? (
            <div className="fleet-empty-box">
              <Server size={24} style={{ opacity: 0.45, marginBottom: 8 }} />
              <div>没有匹配当前筛选条件的主机节点</div>
            </div>
          ) : viewMode === 'grid' ? (
            <div className="fleet-grid">
              {visibleNodes.map((n) => {
                const { dev, tel, region, expDays, meta } = n;
                const displayName = maskName(dev.name, n.index);
                const osLabel =
                  tel?.os_pretty ||
                  (dev.os === 'windows' ? 'Windows' : dev.os === 'darwin' ? 'macOS' : dev.os === 'linux' ? 'Linux' : dev.os);
                const hasTelemetry = Boolean(tel);
                const isLan = n.grp === 'lan' || n.grp === 'unraid';
                const memTotal = tel?.mem_total || 0;
                const memUsed = tel?.mem_used || 0;
                const diskTotal = tel?.disk_total || 0;
                const diskUsed = tel?.disk_used || 0;
                const diskPct = tel?.disk_pct || 0;
                const kiwi = kiwiById[dev.id];
                const hasKiwi = isVpsBindingActive(vpsBindings[dev.id]);
                const effBilled = kiwi ? kiwi.usedBytes : n.cycleBilled;
                const quota = kiwi ? kiwi.quotaBytes : tel?.cycle_quota || 0;
                const quotaPct = kiwi ? kiwi.usedPct : quota > 0 ? Math.min(100, tel?.cycle_used_pct || 0) : 0;

                const isDraggingCard = fleetDrag?.mode === 'grid' && fleetDrag.sourceId === dev.id;
                const isDropTargetCard = fleetDrag?.mode === 'grid' && fleetDrag.targetId === dev.id;

                return (
                  <article
                    key={dev.id}
                    data-fleet-drag-id={dev.id}
                    className={`fleet-card ${dev.online ? '' : 'offline'} ${isDraggingCard ? 'is-dragging' : ''} ${isDropTargetCard ? 'is-drop-target' : ''}`}
                    onPointerDown={(e) => {
                      if (e.button !== 0 || visibleNodes.length < 2) return;
                      const target = e.target as HTMLElement | null;
                      if (target?.closest?.('button, input, select, a')) return;
                      beginFleetDragCandidate({
                        mode: 'grid',
                        sourceId: dev.id,
                        label: displayName,
                        regionCode: region.code,
                        isRelay: n.grp === 'relay',
                        startX: e.clientX,
                        startY: e.clientY,
                      });
                    }}
                    onClick={() => {
                      if (suppressClickRef.current) {
                        suppressClickRef.current = false;
                        return;
                      }
                      onSelectDevice(dev);
                    }}
                    title={`点击进入「${dev.name}」控制台${visibleNodes.length >= 2 ? ' · 可拖拽调整顺序' : ''}`}
                  >
                    {/* Card Header */}
                    <div className="fleet-card-head">
                      <div className="fleet-card-name-wrap">
                        <RegionFlag code={region.code} width={18} height={13} />
                        <span className="fleet-card-name">{displayName}</span>
                        {n.grp === 'relay' && (
                          <span className="fleet-role-badge relay" title="中转 VPS 节点">
                            中转
                          </span>
                        )}
                        {kiwi?.suspended && (
                          <span className="fleet-role-badge" style={{ background: 'rgba(239,68,68,0.2)', color: '#fca5a5' }}>
                            已暂停
                          </span>
                        )}
                        {!kiwi?.suspended && kiwi?.isCpuThrottled && (
                          <span className="fleet-role-badge" style={{ background: 'rgba(245,158,11,0.2)', color: '#fcd34d' }}>
                            CPU限速
                          </span>
                        )}
                      </div>
                      <div className="fleet-card-head-right fleet-num">
                        <span className={`fleet-uptime-badge ${dev.online ? 'online' : 'offline'}`}>
                          <i className="u-dot" />
                          {dev.online ? formatUptimeDays(tel?.uptime_sec) : '离线'}
                        </span>
                        <div className="fleet-card-actions">
                          {hasKiwi && onOpenVpsPanel && (
                            <button
                              type="button"
                              className="fleet-card-edit-btn"
                              title={`打开「${dev.name}」搬瓦工 KiwiVM 面板（电源 / 快照 / 换机房）`}
                              aria-label={`打开${dev.name}搬瓦工面板`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onOpenVpsPanel(dev);
                              }}
                            >
                              <Cloud size={11} color="#38bdf8" />
                            </button>
                          )}
                          {n.grp === 'unraid' && (
                            <button
                              type="button"
                              className="fleet-card-edit-btn"
                              title={`直接打开「${dev.name}」UNRAID 管理网页`}
                              aria-label={`打开${dev.name}网页`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectDevice(dev, 'web');
                              }}
                            >
                              <Globe size={11} color="#fb923c" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="fleet-card-edit-btn"
                            title={`直接打开「${dev.name}」终端`}
                            aria-label={`打开${dev.name}终端`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectDevice(dev, 'terminal');
                            }}
                          >
                            <Terminal size={11} />
                          </button>
                          <button
                            type="button"
                            className="fleet-card-edit-btn"
                            title={`直接打开「${dev.name}」文件管理`}
                            aria-label={`打开${dev.name}文件管理`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectDevice(dev, 'files');
                            }}
                          >
                            <FolderOpen size={11} />
                          </button>
                          <button
                            type="button"
                            className="fleet-card-edit-btn"
                            title="编辑该主机的地区旗帜、到期日与备注"
                            aria-label={`编辑${dev.name}元信息`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setEditingDevice(dev);
                            }}
                          >
                            <Pencil size={11} />
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* OS & Expiry Sub-row */}
                    <div className="fleet-card-sub fleet-num">
                      <span className="fleet-os-txt" title={`${osLabel} · ${dev.arch}`}>
                        {osLabel} · {dev.arch}
                      </span>
                      <span
                        className={`fleet-exp-txt ${
                          expDays !== null
                            ? expDays <= 7
                              ? 'crit'
                              : expDays <= 20
                              ? 'warn'
                              : ''
                            : ''
                        }`}
                      >
                        {expDays !== null
                          ? expDays >= 0
                            ? `剩 ${expDays} 天`
                            : `已过期`
                          : meta.note
                          ? meta.note
                          : isLan
                          ? '本地主机'
                          : '未设到期'}
                      </span>
                    </div>

                    {/* 2x2 Resource Meters */}
                    <div className="fleet-meters-2x2 fleet-num">
                      {/* CPU */}
                      <div className="fleet-mcell">
                        <div className="fleet-mhead">
                          <span className="fleet-mlabel">
                            CPU {tel?.cpu_cores ? `${tel.cpu_cores}核` : ''}
                          </span>
                          <span className="fleet-mval">
                            {hasTelemetry ? `${n.cpuPct.toFixed(1)}%` : '--'}
                          </span>
                        </div>
                        <div className="fleet-mtrack">
                          <div
                            className={`fleet-mfill ${meterTone(n.cpuPct)}`}
                            style={{ width: `${Math.min(100, Math.max(0, n.cpuPct))}%` }}
                          />
                        </div>
                        <div className="fleet-mfoot">
                          {dev.os === 'linux' && hasTelemetry
                            ? `负载 ${(tel?.load1 ?? 0).toFixed(2)} ${(tel?.load5 ?? 0).toFixed(2)} ${(tel?.load15 ?? 0).toFixed(2)}`
                            : dev.os === 'windows' && hasTelemetry
                            ? `${tel?.cpu_cores || 0} 逻辑核心`
                            : '等待遥测'}
                        </div>
                      </div>

                      {/* Memory */}
                      <div className="fleet-mcell">
                        <div className="fleet-mhead">
                          <span className="fleet-mlabel">内存</span>
                          <span className="fleet-mval">
                            {hasTelemetry ? `${n.memPct.toFixed(1)}%` : '--'}
                          </span>
                        </div>
                        <div className="fleet-mtrack">
                          <div
                            className={`fleet-mfill ${meterTone(n.memPct)}`}
                            style={{ width: `${Math.min(100, Math.max(0, n.memPct))}%` }}
                          />
                        </div>
                        <div className="fleet-mfoot">
                          {memTotal > 0
                            ? `${formatBytesShort(memUsed)} / ${formatBytesShort(memTotal)}`
                            : '--'}
                        </div>
                      </div>

                      {/* Disk */}
                      <div className="fleet-mcell">
                        <div className="fleet-mhead">
                          <span className="fleet-mlabel">磁盘</span>
                          <span className="fleet-mval">
                            {diskTotal > 0 ? `${diskPct.toFixed(0)}%` : '--'}
                          </span>
                        </div>
                        <div className="fleet-mtrack">
                          <div
                            className={`fleet-mfill ${meterTone(diskPct)}`}
                            style={{ width: `${Math.min(100, Math.max(0, diskPct))}%` }}
                          />
                        </div>
                        <div className="fleet-mfoot">
                          {diskTotal > 0
                            ? `${formatBytesShort(diskUsed)} / ${formatBytesShort(diskTotal)}`
                            : '--'}
                        </div>
                      </div>

                      {/* Monthly Traffic (prefers official BandwagonHost KiwiVM billing when bound!) */}
                      <div className="fleet-mcell">
                        <div className="fleet-mhead">
                          <span className="fleet-mlabel">
                            {kiwi ? '本月流量 · 官方' : '本月流量'}
                          </span>
                          <span className="fleet-mval">
                            {quota > 0 ? `${quotaPct.toFixed(0)}%` : '无限额'}
                          </span>
                        </div>
                        <div className="fleet-mtrack">
                          <div
                            className={`fleet-mfill ${quota > 0 ? meterTone(quotaPct) : 'neutral'}`}
                            style={{
                              width:
                                quota > 0
                                  ? `${quotaPct}%`
                                  : effBilled > 0
                                  ? '16%'
                                  : '0%',
                            }}
                          />
                        </div>
                        <div className="fleet-mfoot">
                          {kiwi || hasTelemetry
                            ? `${formatBytesShort(effBilled)} / ${quota > 0 ? formatBytesShort(quota) : '不限'}`
                            : '--'}
                        </div>
                      </div>
                    </div>

                    {/* Live Rate & Cumulative Totals */}
                    <div className="fleet-net-strip fleet-num">
                      <div className="fleet-net-col">
                        <span className="fleet-net-rate rx">↓ {formatRateCompact(n.rxRate)}</span>
                        <span className="fleet-net-tot">
                          ↓ 累计 {formatBytesShort(n.cycleRx || tel?.boot_rx_bytes || 0)}
                        </span>
                      </div>
                      <div className="fleet-net-col">
                        <span className="fleet-net-rate tx">↑ {formatRateCompact(n.txRate)}</span>
                        <span className="fleet-net-tot">
                          ↑ 累计 {formatBytesShort(n.cycleTx || tel?.boot_tx_bytes || 0)}
                        </span>
                      </div>
                    </div>

                    {/* Bottom Carrier Latency Heatmap (CT / CU / CM) or LAN Status */}
                    <div className="fleet-card-bottom fleet-num">
                      {tel?.probes && tel.probes.length > 0 ? (
                        <div className="fleet-probes">
                          {tel.probes.slice(0, 3).map((line) => {
                            const raw = line.history || [];
                            const padded: number[] =
                              raw.length >= 20
                                ? raw.slice(-20)
                                : [...Array(20 - raw.length).fill(-2), ...raw];
                            return (
                              <div
                                key={line.key}
                                className="fleet-probe-row"
                                title={`${line.key} (${line.label || ''}) → ${line.target || ''} · 均值 ${
                                  line.avg_ms >= 0 ? `${line.avg_ms}ms` : '超时'
                                } · 丢包 ${line.loss_pct}%`}
                              >
                                <span className="fleet-probe-key">{line.key}</span>
                                <div className="fleet-probe-bars">
                                  {padded.map((ms, bIdx) => (
                                    <span
                                      key={bIdx}
                                      className={`fleet-pbar ${probeBarTone(ms)}`}
                                      style={{ height: `${probeBarHeightPx(ms)}px` }}
                                      title={
                                        ms === -2
                                          ? `${line.key} ${line.label || ''} · 待采样`
                                          : ms < 0
                                          ? `${line.key} ${line.label || ''} · 超时`
                                          : `${line.key} ${line.label || ''} · ${ms} ms（均值 ${
                                              line.avg_ms >= 0 ? `${line.avg_ms}ms` : '超时'
                                            } · 丢包 ${line.loss_pct}%）`
                                      }
                                    />
                                  ))}
                                </div>
                                <span
                                  className={`fleet-probe-ms ${
                                    line.last_ms < 0 || line.loss_pct >= 20 || line.last_ms >= 240
                                      ? 'crit'
                                      : probeBarTone(line.last_ms)
                                  }`}
                                >
                                  {line.last_ms >= 0 ? `${line.last_ms} ms` : '超时'}
                                  {line.loss_pct > 0 && (
                                    <span className="fleet-probe-loss">{line.loss_pct}%</span>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      ) : isLan ? (() => {
                        const lp = n.lanProbe;
                        const rawHist = lp?.history || [];
                        const lanPadded: number[] =
                          rawHist.length >= 20
                            ? rawHist.slice(-20)
                            : [...Array(20 - rawHist.length).fill(-2), ...rawHist];
                        const isReachable = Boolean(lp?.reachable);
                        const isViaRelay = Boolean(lp && !lp.reachable && dev.online);
                        const localKind =
                          lp?.localMedium === 'ethernet'
                            ? '有线'
                            : lp?.localMedium === 'wifi'
                            ? 'Wi-Fi'
                            : '';
                        const remoteNic = formatRemoteNicSummary(tel);
                        const pillTone = isReachable
                          ? lp?.localMedium === 'ethernet'
                            ? 'is-eth'
                            : 'is-wifi'
                          : isViaRelay
                          ? 'is-relay'
                          : 'is-eth';
                        const pillLabel = isReachable
                          ? localKind
                            ? `${localKind} · LAN`
                            : '局域网直连'
                          : isViaRelay
                          ? n.grp === 'unraid'
                            ? 'UNRAID 穿透'
                            : '中转穿透'
                          : n.grp === 'unraid'
                          ? 'UNRAID NAS'
                          : '家庭局域网';
                        const exactStr =
                          isReachable && lp?.exactMs !== null && lp?.exactMs !== undefined
                            ? lp.exactMs < 1
                              ? '<1 ms'
                              : `${lp.exactMs} ms`
                            : '';
                        const localDesc = localKind
                          ? `本机 ${localKind}${lp?.localPortName && lp.localPortName !== lp.localIface ? ` (${lp.localPortName})` : lp?.localIface ? ` (${lp.localIface})` : ''}`
                          : '本机局域网直连';
                        const tipParts = [
                          isReachable ? localDesc : isViaRelay ? '当前不在同一局域网，自动经中转穿透' : '正在探测局域网直连状态',
                          remoteNic ? `远端 ${remoteNic}` : '',
                          exactStr ? `TCP 延迟 ${exactStr}` : '',
                          !privacyMode && dev.lan_ips?.[0] ? dev.lan_ips[0] : '',
                        ].filter(Boolean);
                        return (
                          <div className="fleet-lan-stack">
                            <div className="fleet-lan-foot">
                              <span className={`fleet-lan-pill ${pillTone}`} title={tipParts.join(' · ')}>
                                {isReachable ? (
                                  lp?.localMedium === 'ethernet' ? (
                                    <EthernetPort size={11} />
                                  ) : lp?.localMedium === 'wifi' ? (
                                    <Wifi size={11} />
                                  ) : (
                                    <Home size={11} />
                                  )
                                ) : isViaRelay ? (
                                  <Globe size={11} />
                                ) : (
                                  <Home size={11} />
                                )}
                                <span>{pillLabel}</span>
                              </span>
                              <span className="fleet-lan-ip">
                                {privacyMode ? '192.168.x.x' : dev.lan_ips?.[0] || 'LAN'}
                              </span>
                            </div>
                            <div className="fleet-probe-row">
                              <span className="fleet-probe-key">LAN</span>
                              <div className="fleet-probe-bars">
                                {lanPadded.map((ms, bIdx) => (
                                  <span
                                    key={bIdx}
                                    className={`fleet-pbar ${lanProbeBarTone(ms)}`}
                                    style={{ height: `${lanProbeBarHeightPx(ms)}px` }}
                                    title={
                                      ms === -2
                                        ? '局域网直连 · 待采样'
                                        : ms < 0
                                        ? '不在同一局域网 / 超时（经中转穿透）'
                                        : `${localKind ? `${localKind} ` : ''}局域网直连 · ${ms} ms`
                                    }
                                  />
                                ))}
                              </div>
                              <span
                                className={`fleet-probe-ms ${
                                  isReachable && lp?.rttMs !== null && lp?.rttMs !== undefined
                                    ? lanProbeBarTone(lp.rttMs)
                                    : ''
                                }`}
                              >
                                {isReachable && lp?.rttMs !== null && lp?.rttMs !== undefined
                                  ? `${lp.rttMs} ms`
                                  : isViaRelay
                                  ? '中转'
                                  : dev.online
                                  ? '测速中'
                                  : '离线'}
                              </span>
                            </div>
                          </div>
                        );
                      })() : hasTelemetry ? (
                        <div className="fleet-lan-foot">
                          <span className="fleet-lan-tag">三网 TCPing 初始化中...</span>
                          <span className="fleet-lan-ip">每 30 秒采样</span>
                        </div>
                      ) : (
                        <div className="fleet-upgrade-foot">
                          <span>升级至最新版解锁实时遥测与三网延迟</span>
                          <button
                            type="button"
                            className="fleet-upgrade-mini-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              onOpenUpdateSettings();
                            }}
                          >
                            <ArrowUpCircle size={11} />
                            升级
                          </button>
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          ) : (
            /* Compact List Table View */
            <div className="fleet-list-wrap">
              <table className="fleet-list-table fleet-num">
                <thead>
                  <tr>
                    <th style={{ width: 170 }}>主机节点</th>
                    <th style={{ width: 120 }}>系统</th>
                    <th style={{ width: 68, textAlign: 'right' }}>运行</th>
                    <th style={{ width: 66, textAlign: 'right' }}>CPU</th>
                    <th style={{ width: 66, textAlign: 'right' }}>内存</th>
                    <th style={{ width: 66, textAlign: 'right' }}>磁盘</th>
                    <th style={{ width: 144, textAlign: 'right' }}>实时 ↓ / ↑</th>
                    <th style={{ width: 96, textAlign: 'right' }}>本月流量</th>
                    <th>三网延迟 (CT / CU / CM)</th>
                    <th style={{ width: 72, textAlign: 'right' }}>到期</th>
                    <th style={{ width: 104, textAlign: 'right' }}>快捷</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleNodes.map((n) => {
                    const { dev, tel, region, expDays } = n;
                    const displayName = maskName(dev.name, n.index);
                    const isRowDragging = fleetDrag?.mode === 'list' && fleetDrag.sourceId === dev.id;
                    const isRowDropBefore =
                      fleetDrag?.mode === 'list' &&
                      fleetDrag.targetId === dev.id &&
                      fleetDrag.targetPosition === 'before';
                    const isRowDropAfter =
                      fleetDrag?.mode === 'list' &&
                      fleetDrag.targetId === dev.id &&
                      fleetDrag.targetPosition === 'after';
                    return (
                      <tr
                        key={dev.id}
                        data-fleet-row-id={dev.id}
                        className={`${isRowDragging ? 'is-dragging' : ''} ${isRowDropBefore ? 'is-drop-before' : ''} ${isRowDropAfter ? 'is-drop-after' : ''}`}
                        onPointerDown={(e) => {
                          if (e.button !== 0 || visibleNodes.length < 2) return;
                          const target = e.target as HTMLElement | null;
                          if (target?.closest?.('button, input, select, a')) return;
                          beginFleetDragCandidate({
                            mode: 'list',
                            sourceId: dev.id,
                            label: displayName,
                            regionCode: region.code,
                            isRelay: n.grp === 'relay',
                            startX: e.clientX,
                            startY: e.clientY,
                          });
                        }}
                        onClick={() => {
                          if (suppressClickRef.current) {
                            suppressClickRef.current = false;
                            return;
                          }
                          onSelectDevice(dev);
                        }}
                      >
                        <td>
                          <div className="fleet-list-host">
                            <span className={`fleet-list-dot ${dev.online ? 'on' : 'off'}`} />
                            <RegionFlag code={region.code} width={16} height={11} />
                            <span className="name">{displayName}</span>
                            {n.grp === 'relay' && (
                              <span className="fleet-role-badge relay" title="中转 VPS 节点">
                                中转
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="muted-cell">
                          {tel?.os_pretty || dev.os}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {dev.online ? formatUptimeDays(tel?.uptime_sec) : '离线'}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {tel ? `${n.cpuPct.toFixed(1)}%` : '--'}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {tel ? `${n.memPct.toFixed(1)}%` : '--'}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {tel?.disk_total ? `${tel.disk_pct.toFixed(0)}%` : '--'}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <span className="rx">↓{formatRateCompact(n.rxRate)}</span>{' '}
                          <span className="tx">↑{formatRateCompact(n.txRate)}</span>
                        </td>
                        <td style={{ textAlign: 'right', fontWeight: 600 }}>
                          {tel ? formatBytesShort(n.cycleBilled) : '--'}
                        </td>
                        <td>
                          {tel?.probes && tel.probes.length > 0 ? (
                            <div className="fleet-list-probes">
                              {tel.probes.slice(0, 3).map((p) => (
                                <span
                                  key={p.key}
                                  className={`fleet-list-ppill ${probeBarTone(p.last_ms)}`}
                                >
                                  {p.key} {p.last_ms >= 0 ? `${p.last_ms}ms` : '超时'}
                                </span>
                              ))}
                            </div>
                          ) : n.grp === 'lan' || n.grp === 'unraid' ? (() => {
                            const lp = n.lanProbe;
                            const isReachable = Boolean(lp?.reachable && lp.rttMs !== null);
                            const isViaRelay = Boolean(lp && !lp.reachable && dev.online);
                            const kindText =
                              lp?.localMedium === 'ethernet'
                                ? '有线'
                                : lp?.localMedium === 'wifi'
                                ? 'Wi-Fi'
                                : 'LAN';
                            const remoteNic = formatRemoteNicSummary(tel);
                            const tip = [
                              isReachable ? `本机 ${kindText}直连` : isViaRelay ? '经中转穿透' : '局域网检测中',
                              remoteNic ? `远端 ${remoteNic}` : '',
                            ]
                              .filter(Boolean)
                              .join(' · ');
                            return (
                              <div className="fleet-list-probes">
                                <span
                                  className={`fleet-list-ppill fleet-list-lan-pill ${
                                    isReachable && lp?.rttMs !== null && lp?.rttMs !== undefined
                                      ? lanProbeBarTone(lp.rttMs)
                                      : ''
                                  }`}
                                  title={tip}
                                >
                                  {isReachable ? (
                                    lp?.localMedium === 'ethernet' ? (
                                      <EthernetPort size={10} />
                                    ) : lp?.localMedium === 'wifi' ? (
                                      <Wifi size={10} />
                                    ) : (
                                      <Home size={10} />
                                    )
                                  ) : isViaRelay ? (
                                    <Globe size={10} />
                                  ) : (
                                    <Home size={10} />
                                  )}
                                  <span>
                                    {isReachable
                                      ? `${kindText} ${lp?.rttMs}ms`
                                      : isViaRelay
                                      ? '中转穿透'
                                      : '家庭局域网'}
                                  </span>
                                </span>
                              </div>
                            );
                          })() : (
                            <span className="muted-cell">--</span>
                          )}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          {expDays !== null ? (expDays >= 0 ? `剩 ${expDays}天` : '已过期') : '--'}
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <div className="fleet-list-actions">
                            {n.grp === 'unraid' && (
                              <button
                                type="button"
                                className="fleet-card-edit-btn"
                                title={`内置打开「${dev.name}」UNRAID 管理网页`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectDevice(dev, 'web');
                                }}
                              >
                                <Globe size={11} color="#fb923c" />
                              </button>
                            )}
                            <button
                              type="button"
                              className="fleet-card-edit-btn"
                              title={`直接打开「${dev.name}」终端`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectDevice(dev, 'terminal');
                              }}
                            >
                              <Terminal size={11} />
                            </button>
                            <button
                              type="button"
                              className="fleet-card-edit-btn"
                              title={`直接打开「${dev.name}」文件管理`}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectDevice(dev, 'files');
                              }}
                            >
                              <FolderOpen size={11} />
                            </button>
                            <button
                              type="button"
                              className="fleet-card-edit-btn"
                              title="编辑该主机的地区旗帜、到期日与备注"
                              onClick={(e) => {
                                e.stopPropagation();
                                setEditingDevice(dev);
                              }}
                            >
                              <Pencil size={11} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      </div>

      {/* Node Region & Expiry Metadata Modal (Explicit X / Cancel only — never backdrop-close) */}
      {editingDevice && (
        <NodeMetaModal
          device={editingDevice}
          initial={nodeMetaMap[editingDevice.id] || {}}
          onSave={(meta) => {
            saveNodeMeta(editingDevice.id, meta);
            setEditingDevice(null);
          }}
          onClose={() => setEditingDevice(null)}
        />
      )}

      {/* Carrier Probe Targets Modal (Explicit X / Cancel only — never backdrop-close) */}
      {showProbeModal && (
        <ProbeTargetsModal
          initialTargets={probeTargets}
          onSaveAndPush={async (nextTargets) => {
            setProbeTargets(nextTargets);
            try {
              localStorage.setItem(PROBE_TARGETS_KEY, JSON.stringify(nextTargets));
              notifyLocalVaultChanged();
            } catch {
              // ignore
            }
            if (onPushProbeTargets) {
              return onPushProbeTargets(nextTargets);
            }
            return { succeeded: 0, failed: 0 };
          }}
          onClose={() => setShowProbeModal(false)}
        />
      )}

      {fleetDrag &&
        createPortal(
          <div
            className={`fleet-drag-ghost fleet-theme-${theme}`}
            style={{
              transform: `translate3d(${Math.round(
                Math.max(12, Math.min(window.innerWidth - 242, fleetDrag.clientX + 14))
              )}px, ${Math.round(
                Math.max(12, Math.min(window.innerHeight - 54, fleetDrag.clientY - 21))
              )}px, 0)`,
            }}
            aria-hidden="true"
          >
            <RegionFlag code={fleetDrag.regionCode} width={18} height={13} />
            <span className="fleet-drag-ghost-name">{fleetDrag.label}</span>
            {fleetDrag.isRelay && <span className="fleet-role-badge relay">中转</span>}
            <span className="fleet-drag-ghost-hint">
              {fleetDrag.targetId ? '松手换位' : '拖动排序'}
            </span>
          </div>,
          document.body
        )}
    </div>
  );
};

// --- Sub-modal 1: Node Region & Expiry Editor (NO backdrop click-to-close) ---
const NodeMetaModal: React.FC<{
  device: DeviceInfo;
  initial: NodeLocalMeta;
  onSave: (meta: NodeLocalMeta) => void;
  onClose: () => void;
}> = ({ device, initial, onSave, onClose }) => {
  const [regionCode, setRegionCode] = useState(initial.regionCode || 'AUTO');
  const [expiryDate, setExpiryDate] = useState(initial.expiryDate || '');
  const [note, setNote] = useState(initial.note || '');

  const previewRegion = inferDeviceRegion(device, regionCode);

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 440 }}>
        <div className="modal-title" style={{ marginBottom: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <span className="settings-nav-icon blue">
              <Calendar size={14} />
            </span>
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              节点信息 — {device.name}
            </span>
          </div>
          <button type="button" className="btn btn-icon" onClick={onClose} title="关闭" aria-label="关闭">
            <X size={14} />
          </button>
        </div>
        <div className="settings-pane-sub" style={{ marginBottom: 14 }}>
          自定义此主机在 3D 地球仪上的归属地区旗帜、到期提醒日期与简短备注。
        </div>

        <div className="settings-group-card" style={{ marginBottom: 12 }}>
          <div className="field">
            <label>所属地区 / 旗帜</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
              <RegionFlag code={previewRegion.code} width={22} height={16} />
              <select
                style={{ flex: 1 }}
                value={regionCode}
                onChange={(e) => setRegionCode(e.target.value)}
              >
                <option value="AUTO">
                  自动识别（当前：{inferDeviceRegion(device, 'AUTO').label}）
                </option>
                {REGION_CATALOG.map((r) => (
                  <option key={r.code} value={r.code}>
                    {r.name} ({r.code})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="field">
            <label>到期日期（可选，用于大盘顶部最近到期提醒）</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="date"
                style={{ flex: 1, fontVariantNumeric: 'tabular-nums' }}
                value={expiryDate}
                onChange={(e) => setExpiryDate(e.target.value)}
              />
              {expiryDate && (
                <button type="button" className="btn btn-sm" onClick={() => setExpiryDate('')}>
                  清空
                </button>
              )}
            </div>
          </div>

          <div className="field" style={{ marginBottom: 0 }}>
            <label>简短备注（可选，如「年付 $19 / CN2 GIA」）</label>
            <input
              type="text"
              maxLength={32}
              placeholder="例如 移动快乐鸡 · 年付"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
        </div>

        <div className="modal-footer">
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: 96, justifyContent: 'center' }}
            onClick={() =>
              onSave({
                regionCode: regionCode === 'AUTO' ? '' : regionCode,
                expiryDate: expiryDate.trim(),
                note: note.trim(),
              })
            }
          >
            保存设置
          </button>
        </div>
      </div>
    </div>
  );
};

// --- Sub-modal 2: Three-Carrier CT / CU / CM Probe Target Editor (NO backdrop click-to-close) ---
const ProbeTargetsModal: React.FC<{
  initialTargets: ProbeTargetSpec[];
  onSaveAndPush: (targets: ProbeTargetSpec[]) => Promise<{ succeeded: number; failed: number; error?: string }>;
  onClose: () => void;
}> = ({ initialTargets, onSaveAndPush, onClose }) => {
  const [rows, setRows] = useState<ProbeTargetSpec[]>(() =>
    initialTargets.length >= 3 ? initialTargets.slice(0, 3) : DEFAULT_PROBE_TARGETS
  );
  const [pushing, setPushing] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);

  const updateRow = (idx: number, field: keyof ProbeTargetSpec, val: string) => {
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, [field]: val } : r)));
    if (feedback) setFeedback(null);
  };

  const handleApply = async () => {
    for (const r of rows) {
      if (!r.key.trim() || !r.target.trim() || !r.target.includes(':')) {
        setFeedback({ kind: 'err', text: `探针「${r.key || '?'}」的目标地址必须是 host:port 格式（例如 202.96.209.133:53）` });
        return;
      }
    }
    setPushing(true);
    setFeedback(null);
    try {
      const res = await onSaveAndPush(rows);
      if (res.error) {
        setFeedback({ kind: 'err', text: res.error });
      } else if (res.succeeded > 0) {
        setFeedback({
          kind: 'ok',
          text: `已推送至 ${res.succeeded} 台在线 VPS${res.failed > 0 ? `（${res.failed} 台未下发）` : ''}，30 秒内刷新延迟条`,
        });
      } else {
        setFeedback({ kind: 'ok', text: '已保存默认探针配置（暂无已存密钥的在线 VPS 可推送）' });
      }
    } finally {
      setPushing(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 492 }}>
        <div className="modal-title" style={{ marginBottom: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <span className="settings-nav-icon blue">
              <SlidersHorizontal size={14} />
            </span>
            <span>三网 TCPing 延迟探针设置 (CT / CU / CM)</span>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            onClick={() => !pushing && onClose()}
            disabled={pushing}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>
        <div className="settings-pane-sub" style={{ marginBottom: 14 }}>
          各海外 VPS 每 30 秒对下方 3 个目标做一次极轻量 TCP 握手测速（几乎零流量），实时绘制大盘延迟与丢包条。
        </div>

        <div className="settings-group-card" style={{ marginBottom: 10 }}>
          {rows.map((r, idx) => (
            <div key={idx} style={{ display: 'flex', gap: 8, marginBottom: idx < rows.length - 1 ? 10 : 0 }}>
              <input
                style={{ width: 64, fontFamily: 'ui-monospace, monospace', fontWeight: 600 }}
                value={r.key}
                disabled={pushing}
                onChange={(e) => updateRow(idx, 'key', e.target.value)}
                placeholder="CT"
              />
              <input
                style={{ width: 76 }}
                value={r.label}
                disabled={pushing}
                onChange={(e) => updateRow(idx, 'label', e.target.value)}
                placeholder="电信"
              />
              <input
                style={{ flex: 1, fontFamily: 'ui-monospace, monospace' }}
                value={r.target}
                disabled={pushing}
                onChange={(e) => updateRow(idx, 'target', e.target.value)}
                placeholder="202.96.209.133:53"
              />
            </div>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: 10 }}>
          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>一键预设：</span>
          {PROBE_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className="btn btn-sm"
              disabled={pushing}
              onClick={() => {
                setRows(preset.targets.map((t) => ({ ...t })));
                setFeedback(null);
              }}
            >
              {preset.name}
            </button>
          ))}
        </div>

        {feedback && (
          <div className={`modal-feedback ${feedback.kind}`} style={{ marginTop: 0, marginBottom: 10 }}>
            {feedback.text}
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn" disabled={pushing} onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: 146, justifyContent: 'center' }}
            disabled={pushing}
            onClick={() => void handleApply()}
          >
            {pushing ? (
              <>
                <RefreshCw size={12} className="spin" />
                正在推送...
              </>
            ) : (
              <>
                <Check size={12} />
                保存并推送全部 VPS
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
