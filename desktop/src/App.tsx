import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Globe, Monitor, PanelLeftOpen, Settings, Terminal, Wifi, X } from 'lucide-react';
import { DeviceInfo, DeviceTelemetry, ProbeTargetSpec } from './lib/protocol';
import {
  AgentRenameOutcome,
  AgentUpgradeOutcome,
  RelayEnvInspectOutcome,
  RelayRoleSwitchOutcome,
  runHeadlessAgentRename,
  runHeadlessAgentUpgrade,
  runHeadlessInspectRelayEnv,
  runHeadlessRelayRoleSwitch,
  runHeadlessSetProbeTargets,
  TransportKind,
} from './lib/connection';
import { isHomeLanDevice, isUnraidDevice } from './lib/regions';
import { getEnabledRelays, MultiRelayPool, normalizeRelayKey, RelayNodeStatus, resolveRelayList } from './lib/relayClient';
import { compareVersions, normalizeVersion } from './lib/version';
import { AppSettings, LanProbeStatus, ManualDevice, OpenTab, RelayEntry, RouteMode, TabViewKind } from './types';
import { Sidebar } from './components/Sidebar';
import { RemoteWorkspace } from './components/RemoteWorkspace';
import { FleetDashboard } from './components/FleetDashboard';
import {
  AddManualModal,
  DirectEndpointModal,
  PasswordPromptModal,
  RelayRoleSwitchModal,
  RenameDeviceModal,
  SettingsModal,
  SettingsTab,
} from './components/Modals';

const SETTINGS_KEY = 'wangcontrol_settings_v1';
const LEGACY_SETTINGS_KEY = 'timcontrol_settings_v1';
const MANUAL_KEY = 'wangcontrol_manual_devices_v1';
const LEGACY_MANUAL_KEY = 'timcontrol_manual_devices_v1';
const DEVICE_SECRETS_KEY = 'wangcontrol_device_secrets_v1';
const LEGACY_DEVICE_SECRETS_KEY = 'timcontrol_device_secrets_v1';
const DIRECT_ENDPOINTS_KEY = 'wangcontrol_direct_endpoints_v1';
const DEFAULT_GITHUB_REPO = 'wwintj/wangcontrol';

const DEFAULT_SETTINGS: AppSettings = {
  relayUrl: '',
  relaySecret: '',
  relays: [],
  defaultAccessSecret: '',
  macKeymapMode: 'cmd-to-ctrl',
  defaultQuality: 65,
  defaultMaxFps: 24,
  defaultScale: 1.0,
  preferLan: true,
  githubRepo: DEFAULT_GITHUB_REPO,
  githubToken: '',
};

function normalizeGithubRepo(repo?: string): string {
  const clean = (repo || '').trim();
  if (!clean) return DEFAULT_GITHUB_REPO;
  const lower = clean.toLowerCase();
  if (lower === 'ww7argentina-debug/timcontrol' || lower === 'wwintj/timcontrol') {
    return DEFAULT_GITHUB_REPO;
  }
  return clean;
}

function readStorageWithLegacyMigration(newKey: string, legacyKey: string): string | null {
  try {
    const existing = localStorage.getItem(newKey);
    if (existing !== null) return existing;
    const legacy = localStorage.getItem(legacyKey);
    if (legacy !== null) {
      localStorage.setItem(newKey, legacy);
      return legacy;
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function normalizeSettings(raw: Partial<AppSettings>): AppSettings {
  const merged: AppSettings = {
    ...DEFAULT_SETTINGS,
    ...raw,
    githubRepo: normalizeGithubRepo(raw.githubRepo),
  };
  const relays = resolveRelayList(raw.relays, merged.relayUrl, merged.relaySecret);
  const firstEnabled = relays.find((r) => r.enabled && r.url.trim());
  return {
    ...merged,
    relays,
    relayUrl: firstEnabled ? firstEnabled.url.trim() : '',
    relaySecret: firstEnabled ? firstEnabled.secret : '',
  };
}

function loadSettings(): AppSettings {
  try {
    const raw = readStorageWithLegacyMigration(SETTINGS_KEY, LEGACY_SETTINGS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      const normalized = normalizeSettings(parsed);
      if (parsed.githubRepo !== normalized.githubRepo) {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(normalized));
      }
      return normalized;
    }
  } catch {
    // ignore
  }
  return DEFAULT_SETTINGS;
}

function loadManualDevices(): ManualDevice[] {
  try {
    const raw = readStorageWithLegacyMigration(MANUAL_KEY, LEGACY_MANUAL_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return [];
}

function loadDirectEndpoints(): Record<string, string> {
  try {
    const raw = localStorage.getItem(DIRECT_ENDPOINTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === 'string' && v.trim()) out[k] = v.trim();
        }
        return out;
      }
    }
  } catch {
    // ignore
  }
  return {};
}

function loadDeviceSecrets(): Record<string, string> {
  try {
    const raw = readStorageWithLegacyMigration(DEVICE_SECRETS_KEY, LEGACY_DEVICE_SECRETS_KEY);
    if (raw) return JSON.parse(raw);
  } catch {
    // ignore
  }
  return {};
}

export const App: React.FC = () => {
  const plat = (window.wangcontrol?.platform || navigator.platform || '').toLowerCase();
  const isMac = plat === 'darwin' || plat.includes('mac');

  const [settings, setSettings] = useState<AppSettings>(loadSettings);
  const [manualDevices, setManualDevices] = useState<ManualDevice[]>(loadManualDevices);
  const [deviceSecrets, setDeviceSecrets] = useState<Record<string, string>>(loadDeviceSecrets);
  const [directEndpoints, setDirectEndpoints] = useState<Record<string, string>>(loadDirectEndpoints);
  const [directEndpointTarget, setDirectEndpointTarget] = useState<DeviceInfo | null>(null);
  const [relayDevices, setRelayDevices] = useState<DeviceInfo[]>([]);
  const [lanDevices, setLanDevices] = useState<DeviceInfo[]>([]);
  const [relayConnected, setRelayConnected] = useState(false);
  const [relayStatusText, setRelayStatusText] = useState('未配置中转 VPS');
  const [relayStatusById, setRelayStatusById] = useState<Record<string, RelayNodeStatus>>({});
  const [scanningLan, setScanningLan] = useState(false);
  const [scanHint, setScanHint] = useState('');
  const scanHintTimerRef = useRef<number | null>(null);
  const lanScanInFlightRef = useRef(false);
  const pendingSilentLanScanRef = useRef(false);
  const lastLanScanAtRef = useRef(0);
  const knownLanTargetsRef = useRef<Array<{ ip: string; port?: number }>>([]);
  const probedRelayLanKeyRef = useRef('');
  const relayPoolRef = useRef<MultiRelayPool | null>(null);

  const showScanHint = useCallback((msg: string, autoHideMs = 3500) => {
    setScanHint(msg);
    if (scanHintTimerRef.current) {
      window.clearTimeout(scanHintTimerRef.current);
      scanHintTimerRef.current = null;
    }
    if (msg && autoHideMs > 0) {
      scanHintTimerRef.current = window.setTimeout(() => {
        setScanHint('');
        scanHintTimerRef.current = null;
      }, autoHideMs);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (scanHintTimerRef.current) window.clearTimeout(scanHintTimerRef.current);
    };
  }, []);

  const [tabs, setTabs] = useState<OpenTab[]>([]);
  const [activeTabId, setActiveTabId] = useState<string | null>(null);
  const [showFleetDashboard, setShowFleetDashboard] = useState(false);
  const [lanTelemetryById, setLanTelemetryById] = useState<Record<string, DeviceTelemetry>>({});
  const [lanProbesById, setLanProbesById] = useState<Record<string, LanProbeStatus>>({});
  const [settingsModalTab, setSettingsModalTab] = useState<SettingsTab | null>(null);
  const [addManualMode, setAddManualMode] = useState<'vps' | 'unraid' | 'macos' | 'lan' | null>(null);
  const [pendingConnect, setPendingConnect] = useState<{
    device: DeviceInfo;
    routeMode: RouteMode;
    preferredRelayUrl?: string;
    preferredRelayName?: string;
    initialView?: TabViewKind;
    editOnly?: boolean;
  } | null>(null);
  const [renameTarget, setRenameTarget] = useState<DeviceInfo | null>(null);
  const [roleSwitchTarget, setRoleSwitchTarget] = useState<DeviceInfo | null>(null);
  const [windowFullscreen, setWindowFullscreen] = useState(false);
  const [sidebarHidden, setSidebarHidden] = useState(false);
  const [fullscreenBarPinned, setFullscreenBarPinned] = useState(false);
  const [connectedDeviceIds, setConnectedDeviceIds] = useState<string[]>([]);
  const [sessionRouteVersion, setSessionRouteVersion] = useState(0);
  const [appVersion, setAppVersion] = useState<string>('');
  const [latestReleaseVersion, setLatestReleaseVersion] = useState<string>('');
  const [liveAgentVersions, setLiveAgentVersions] = useState<Record<string, string>>({});
  const liveAgentVersionsRef = useRef<Record<string, string>>({});
  liveAgentVersionsRef.current = liveAgentVersions;
  const sessionRegistryRef = useRef<
    Map<
      string,
      {
        deviceId: string;
        rotateFn: (newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
        syncRelaysFn?: (relays: Array<{ url: string; secret: string }>) => Promise<{ ok: boolean; message?: string; error?: string }>;
        upgradeFn?: (repo: string, token: string, force?: boolean) => Promise<AgentUpgradeOutcome>;
        renameFn?: (newName: string) => Promise<AgentRenameOutcome>;
        relayRoleFn?: (opts: {
          action: 'promote' | 'demote';
          domain?: string;
          relayPort?: number;
          tlsPort?: number;
          relaySecret?: string;
          certPath?: string;
          keyPath?: string;
          fallbackRelays?: Array<{ url: string; secret: string }>;
          githubRepo?: string;
          githubToken?: string;
        }) => Promise<RelayRoleSwitchOutcome>;
        inspectRelayEnvFn?: () => Promise<RelayEnvInspectOutcome>;
        transport?: TransportKind;
        relayName?: string;
        relayUrl?: string;
      }
    >
  >(new Map());
  const remoteRotateMapRef = useRef<
    Map<string, (newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>>
  >(new Map());
  const remoteSyncRelaysMapRef = useRef<
    Map<
      string,
      (relays: Array<{ url: string; secret: string }>) => Promise<{ ok: boolean; message?: string; error?: string }>
    >
  >(new Map());
  const remoteUpgradeMapRef = useRef<
    Map<string, (repo: string, token: string, force?: boolean) => Promise<AgentUpgradeOutcome>>
  >(new Map());
  const remoteRenameMapRef = useRef<
    Map<string, (newName: string) => Promise<AgentRenameOutcome>>
  >(new Map());
  const remoteRelayRoleMapRef = useRef<
    Map<
      string,
      (opts: {
        action: 'promote' | 'demote';
        domain?: string;
        relayPort?: number;
        tlsPort?: number;
        relaySecret?: string;
        certPath?: string;
        keyPath?: string;
        fallbackRelays?: Array<{ url: string; secret: string }>;
        githubRepo?: string;
        githubToken?: string;
      }) => Promise<RelayRoleSwitchOutcome>
    >
  >(new Map());
  const remoteInspectRelayEnvMapRef = useRef<
    Map<string, () => Promise<RelayEnvInspectOutcome>>
  >(new Map());

  const handleAgentVersionChange = useCallback((deviceId: string, version: string) => {
    if (!version) return;
    setLiveAgentVersions((prev) => (prev[deviceId] === version ? prev : { ...prev, [deviceId]: version }));
  }, []);

  useEffect(() => {
    void window.wangcontrol?.getVersion?.().then((v) => {
      if (v) setAppVersion(v);
    });
  }, []);

  useEffect(() => {
    if (!window.wangcontrol?.checkUpdate) return;
    let cancelled = false;
    void window.wangcontrol
      .checkUpdate({
        repo: settings.githubRepo || DEFAULT_GITHUB_REPO,
        token: settings.githubToken || '',
      })
      .then((res) => {
        if (!cancelled && res?.latestVersion) {
          setLatestReleaseVersion(res.latestVersion);
        }
      })
      .catch(() => {
        // Silent background check; user can still check manually in Settings or Upgrade modal
      });
    return () => {
      cancelled = true;
    };
  }, [settings.githubRepo, settings.githubToken]);

  const handleSessionConnectionChange = useCallback(
    (
      deviceId: string,
      connected: boolean,
      rotateFn: ((newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>) | null,
      syncRelaysFn?:
        | ((relays: Array<{ url: string; secret: string }>) => Promise<{ ok: boolean; message?: string; error?: string }>)
        | null,
      tabId?: string,
      routeInfo?: { transport?: TransportKind; relayName?: string; relayUrl?: string },
      upgradeFn?: ((repo: string, token: string, force?: boolean) => Promise<AgentUpgradeOutcome>) | null,
      renameFn?: ((newName: string) => Promise<AgentRenameOutcome>) | null,
      relayRoleFn?:
        | ((opts: {
            action: 'promote' | 'demote';
            domain?: string;
            relayPort?: number;
            tlsPort?: number;
            relaySecret?: string;
            certPath?: string;
            keyPath?: string;
            fallbackRelays?: Array<{ url: string; secret: string }>;
            githubRepo?: string;
            githubToken?: string;
          }) => Promise<RelayRoleSwitchOutcome>)
        | null,
      inspectRelayEnvFn?: (() => Promise<RelayEnvInspectOutcome>) | null
    ) => {
      const key = tabId || deviceId;
      if (connected && rotateFn) {
        sessionRegistryRef.current.set(key, {
          deviceId,
          rotateFn,
          syncRelaysFn: syncRelaysFn || undefined,
          upgradeFn: upgradeFn || undefined,
          renameFn: renameFn || undefined,
          relayRoleFn: relayRoleFn || undefined,
          inspectRelayEnvFn: inspectRelayEnvFn || undefined,
          transport: routeInfo?.transport,
          relayName: routeInfo?.relayName,
          relayUrl: routeInfo?.relayUrl,
        });
      } else {
        sessionRegistryRef.current.delete(key);
      }

      const nextRotate = new Map<
        string,
        (newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>
      >();
      const nextSync = new Map<
        string,
        (relays: Array<{ url: string; secret: string }>) => Promise<{ ok: boolean; message?: string; error?: string }>
      >();
      const nextUpgrade = new Map<
        string,
        (repo: string, token: string, force?: boolean) => Promise<AgentUpgradeOutcome>
      >();
      const nextRename = new Map<string, (newName: string) => Promise<AgentRenameOutcome>>();
      const nextRelayRole = new Map<
        string,
        (opts: {
          action: 'promote' | 'demote';
          domain?: string;
          relayPort?: number;
          tlsPort?: number;
          relaySecret?: string;
          certPath?: string;
          keyPath?: string;
          fallbackRelays?: Array<{ url: string; secret: string }>;
          githubRepo?: string;
          githubToken?: string;
        }) => Promise<RelayRoleSwitchOutcome>
      >();
      const nextInspectEnv = new Map<string, () => Promise<RelayEnvInspectOutcome>>();
      for (const entry of sessionRegistryRef.current.values()) {
        nextRotate.set(entry.deviceId, entry.rotateFn);
        if (entry.syncRelaysFn) {
          nextSync.set(entry.deviceId, entry.syncRelaysFn);
        }
        if (entry.upgradeFn) {
          nextUpgrade.set(entry.deviceId, entry.upgradeFn);
        }
        if (entry.renameFn) {
          nextRename.set(entry.deviceId, entry.renameFn);
        }
        if (entry.relayRoleFn) {
          nextRelayRole.set(entry.deviceId, entry.relayRoleFn);
        }
        if (entry.inspectRelayEnvFn) {
          nextInspectEnv.set(entry.deviceId, entry.inspectRelayEnvFn);
        }
      }
      remoteRotateMapRef.current = nextRotate;
      remoteSyncRelaysMapRef.current = nextSync;
      remoteUpgradeMapRef.current = nextUpgrade;
      remoteRenameMapRef.current = nextRename;
      remoteRelayRoleMapRef.current = nextRelayRole;
      remoteInspectRelayEnvMapRef.current = nextInspectEnv;
      setConnectedDeviceIds(Array.from(nextRotate.keys()));
      setSessionRouteVersion((v) => v + 1);
    },
    []
  );

  const activeRoutesByDevice = useMemo(() => {
    const out: Record<
      string,
      { transport?: TransportKind; relayName?: string; relayUrl?: string; routeMode?: RouteMode }
    > = {};
    for (const [tabKey, entry] of sessionRegistryRef.current.entries()) {
      const isFocusedTab = Boolean(activeTabId && tabKey === activeTabId);
      const tabMatch = tabs.find((t) => t.tabId === tabKey);
      if (!out[entry.deviceId] || isFocusedTab) {
        out[entry.deviceId] = {
          transport: entry.transport,
          relayName: entry.relayName,
          relayUrl: entry.relayUrl,
          routeMode: tabMatch?.routeMode,
        };
      }
    }
    return out;
  }, [activeTabId, sessionRouteVersion, tabs]);

  useEffect(() => {
    void window.wangcontrol?.isFullscreen?.().then((fs) => {
      setWindowFullscreen(Boolean(fs));
    });
    const unsub = window.wangcontrol?.onFullscreenChanged?.((isFs) => {
      setWindowFullscreen(isFs);
      setSidebarHidden(isFs);
      if (!isFs) {
        setFullscreenBarPinned(false);
      }
    });
    return () => {
      unsub?.();
    };
  }, []);

  const saveSettings = (next: AppSettings) => {
    const normalized = normalizeSettings(next);
    setSettings(normalized);
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(normalized));
  };

  const saveDeviceSecret = (deviceId: string, secret: string) => {
    setDeviceSecrets((prev) => {
      const next = { ...prev };
      if (secret) {
        next[deviceId] = secret;
      } else {
        delete next[deviceId];
      }
      localStorage.setItem(DEVICE_SECRETS_KEY, JSON.stringify(next));
      return next;
    });
    // Also update any currently open tabs for this device so reconnect picks up the new secret immediately
    if (secret) {
      setTabs((prev) => prev.map((t) => (t.device.id === deviceId ? { ...t, accessSecret: secret } : t)));
    }
  };

  const addManualDevice = (dev: ManualDevice) => {
    const next = [...manualDevices, dev];
    setManualDevices(next);
    localStorage.setItem(MANUAL_KEY, JSON.stringify(next));
  };

  const removeManualDevice = (id: string) => {
    const next = manualDevices.filter((d) => d.id !== id);
    setManualDevices(next);
    localStorage.setItem(MANUAL_KEY, JSON.stringify(next));
  };

  const enabledRelays = useMemo(() => getEnabledRelays(settings), [settings]);
  // Live relay RTT map (keyed by normalizeRelayKey(url)) for smart auto-ordering in WangControlSession
  const relayLatencyByUrl = useMemo(() => {
    const map: Record<string, number> = {};
    for (const r of enabledRelays) {
      const st = relayStatusById[r.id];
      if (st?.connected && typeof st.rttMs === 'number' && st.rttMs > 0) {
        map[normalizeRelayKey(r.url)] = st.rttMs;
      }
    }
    return map;
  }, [enabledRelays, relayStatusById]);
  const relayOnlineCount = useMemo(
    () => enabledRelays.filter((r) => relayStatusById[r.id]?.connected).length,
    [enabledRelays, relayStatusById]
  );
  const relayTotalCount = enabledRelays.length;
  const relayStatusTooltip = useMemo(() => {
    if (enabledRelays.length === 0) {
      return '尚未配置中转 VPS，点击右侧「配置」添加';
    }
    return enabledRelays
      .map((r, idx) => {
        const st = relayStatusById[r.id];
        const name = r.name.trim() || `中转 #${idx + 1}`;
        const label = st ? (st.connected ? '在线' : '重连中') : '连接中';
        return `${name}：${label}`;
      })
      .join(' ｜ ');
  }, [enabledRelays, relayStatusById]);
  const enabledRelaysKey = useMemo(
    () => JSON.stringify(enabledRelays.map((r) => [r.id, r.name, r.url, r.secret])),
    [enabledRelays]
  );

  // Subscribe to all enabled VPS Relays concurrently (active-active multi-relay pool)
  useEffect(() => {
    const pool = new MultiRelayPool(
      enabledRelays,
      (devs) => setRelayDevices(devs),
      (ok, text, byId) => {
        setRelayConnected(ok);
        setRelayStatusText(text);
        setRelayStatusById(byId);
      }
    );
    relayPoolRef.current = pool;
    pool.start();
    return () => {
      if (relayPoolRef.current === pool) relayPoolRef.current = null;
      pool.stop();
    };
  }, [enabledRelaysKey]);

  // Keep a live list of known LAN IPs (from relay & manual devices) so Electron can probe them directly
  useEffect(() => {
    const targets: Array<{ ip: string; port?: number }> = [];
    for (const d of relayDevices) {
      if (d.lan_port === 0) continue;
      const port = d.lan_port || 17890;
      for (const ip of d.lan_ips || []) {
        if (ip) targets.push({ ip, port });
      }
    }
    for (const m of manualDevices) {
      if (m.host) targets.push({ ip: m.host, port: m.port || 17890 });
    }
    knownLanTargetsRef.current = targets;
  }, [relayDevices, manualDevices]);

  // Scan home LAN via Electron UDP broadcast + direct known-IP probe + parallel /24 HTTP health sweep
  const scanLan = useCallback(
    async (silent = false) => {
      if (!window.wangcontrol) {
        if (!silent) showScanHint('仅桌面客户端支持局域网扫描', 3500);
        return;
      }
      if (lanScanInFlightRef.current) {
        if (silent) pendingSilentLanScanRef.current = true;
        return;
      }
      lanScanInFlightRef.current = true;
      pendingSilentLanScanRef.current = false;
      if (!silent) {
        setScanningLan(true);
        showScanHint('正在扫描局域网（UDP + 全网段探测）...', 0);
      }
      let foundIds = new Set<string>();
      try {
        const res = await window.wangcontrol.discoverLAN(knownLanTargetsRef.current);
        const found = Array.isArray(res) ? res : res.devices || [];
        const subnets = Array.isArray(res) ? [] : res.subnets || [];
        foundIds = new Set(found.map((d) => d.id));
        setLanDevices(found.map((d) => ({ ...d, source: 'lan', online: true })));
        lastLanScanAtRef.current = Date.now();
        if (!silent) {
          const netLabel = subnets.length > 0 ? subnets.join(', ') : '本地网段';
          if (found.length > 0) {
            showScanHint(`已扫描 ${netLabel}：发现 ${found.length} 台设备`, 3500);
          } else {
            showScanHint(`已扫描 ${netLabel}：暂未发现设备（请确认目标电脑已启动被控端）`, 5000);
          }
        }
      } catch (e) {
        if (!silent) {
          showScanHint(`扫描失败: ${e instanceof Error ? e.message : String(e)}`, 5000);
        }
      } finally {
        lanScanInFlightRef.current = false;
        if (!silent) setScanningLan(false);
        if (pendingSilentLanScanRef.current) {
          pendingSilentLanScanRef.current = false;
          // Only run queued follow-up if we still have known targets not yet discovered
          const hasUndiscovered = knownLanTargetsRef.current.length > 0 && foundIds.size < knownLanTargetsRef.current.length;
          if (hasUndiscovered) {
            window.setTimeout(() => void scanLan(true), 200);
          }
        }
      }
    },
    [showScanHint]
  );

  useEffect(() => {
    void scanLan(false);
  }, [scanLan]);

  // Silently re-verify LAN reachability once relay device list reports new LAN IPs
  useEffect(() => {
    const key = relayDevices
      .filter((d) => d.online && d.lan_port !== 0 && (d.lan_ips || []).length > 0)
      .map((d) => `${d.id}:${(d.lan_ips || []).join(',')}:${d.lan_port || 17890}`)
      .sort()
      .join('|');
    if (!key || key === probedRelayLanKeyRef.current) return;
    probedRelayLanKeyRef.current = key;
    const timer = window.setTimeout(() => {
      void scanLan(true);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [relayDevices, scanLan]);

  // Silently re-scan LAN & probe relays when network comes online, OS Wi-Fi/Hotspot subnet changes, or window regains focus
  useEffect(() => {
    const onNetRefresh = () => {
      relayPoolRef.current?.probeNow();
      void scanLan(true);
    };
    const onFocus = () => {
      relayPoolRef.current?.probeNow();
      if (Date.now() - lastLanScanAtRef.current > 60_000) {
        void scanLan(true);
      }
    };
    window.addEventListener('online', onNetRefresh);
    window.addEventListener('focus', onFocus);
    const unsubNet = window.wangcontrol?.onNetworkChanged?.(onNetRefresh);
    return () => {
      window.removeEventListener('online', onNetRefresh);
      window.removeEventListener('focus', onFocus);
      unsubNet?.();
    };
  }, [scanLan]);

  const lanReachableIds = useMemo(() => lanDevices.map((d) => d.id), [lanDevices]);

  // Merge Relay + LAN + Manual devices cleanly (deduplicated by device ID)
  const allDevices = useMemo<DeviceInfo[]>(() => {
    const pickTelemetry = (a?: DeviceTelemetry, b?: DeviceTelemetry): DeviceTelemetry | undefined => {
      if (a && b) return (b.sampled_at || 0) >= (a.sampled_at || 0) ? b : a;
      return b || a;
    };
    const byId = new Map<string, DeviceInfo>();
    for (const d of relayDevices) {
      byId.set(d.id, d);
    }
    for (const d of lanDevices) {
      const existing = byId.get(d.id);
      if (existing) {
        // Merge freshly discovered LAN IPs & freshest telemetry onto Relay device so home LAN direct works immediately!
        const mergedIPs = Array.from(new Set([...(d.lan_ips || []), ...(existing.lan_ips || [])]));
        byId.set(d.id, {
          ...existing,
          lan_ips: mergedIPs,
          online: true,
          telemetry: pickTelemetry(existing.telemetry, d.telemetry),
        });
      } else {
        byId.set(d.id, d);
      }
    }
    for (const m of manualDevices) {
      byId.set(m.id, {
        id: m.id,
        name: m.name,
        group: m.group,
        os: m.os,
        arch: 'amd64',
        version: '',
        lan_ips: [m.host],
        lan_port: m.port,
        privileged: true,
        privilege_label: 'Direct',
        online: true,
        last_seen: Math.floor(Date.now() / 1000),
        source: 'manual',
        access_secret: m.accessSecret,
      });
    }
    return Array.from(byId.values()).map((d) => {
      const lanTel = lanTelemetryById[d.id];
      const mergedTel = pickTelemetry(d.telemetry, lanTel);
      return mergedTel !== d.telemetry ? { ...d, telemetry: mergedTel } : d;
    });
  }, [relayDevices, lanDevices, manualDevices, lanTelemetryById]);

  // Keep live LAN TCP RTT + /health telemetry polling every 3.5s ONLY while Fleet Dashboard is visible
  const lanPollDevicesRef = useRef<DeviceInfo[]>([]);
  lanPollDevicesRef.current = allDevices;
  useEffect(() => {
    if (!showFleetDashboard) return;
    let cancelled = false;
    const pollLanHealthOnce = async () => {
      const targets = lanPollDevicesRef.current.filter(
        (d) => d.lan_ips && d.lan_ips.length > 0 && d.lan_port !== 0 && !d.is_relay_host
      );
      if (targets.length === 0) return;
      const telemetryUpdates: Record<string, DeviceTelemetry> = {};
      const probeSamples: Record<
        string,
        {
          reachable: boolean;
          rttMs: number | null;
          exactMs: number | null;
          localMedium: 'wifi' | 'ethernet' | 'unknown';
          localIface?: string;
          localPortName?: string;
        }
      > = {};

      await Promise.all(
        targets.map(async (dev) => {
          const ip = dev.lan_ips[0];
          const port = dev.lan_port || 17890;
          if (window.wangcontrol?.probeLanHost) {
            try {
              const res = await window.wangcontrol.probeLanHost(ip, port, 1800);
              probeSamples[dev.id] = {
                reachable: Boolean(res?.reachable),
                rttMs: res?.reachable && typeof res.rttMs === 'number' ? res.rttMs : null,
                exactMs: res?.reachable && typeof res.exactMs === 'number' ? res.exactMs : null,
                localMedium: res?.localMedium || 'unknown',
                localIface: res?.localIface || undefined,
                localPortName: res?.localPortName || undefined,
              };
              if (res?.telemetry) {
                telemetryUpdates[dev.id] = res.telemetry;
              }
              return;
            } catch {
              // fall through to unreachable
              probeSamples[dev.id] = {
                reachable: false,
                rttMs: null,
                exactMs: null,
                localMedium: 'unknown',
              };
              return;
            }
          }

          // Browser fallback when running outside Electron
          const ctrl = new AbortController();
          const timer = window.setTimeout(() => ctrl.abort(), 2000);
          const t0 = performance.now();
          try {
            const resp = await fetch(`http://${ip}:${port}/health`, { signal: ctrl.signal });
            if (!resp.ok) {
              probeSamples[dev.id] = { reachable: false, rttMs: null, exactMs: null, localMedium: 'unknown' };
              return;
            }
            const elapsed = performance.now() - t0;
            const info = (await resp.json()) as DeviceInfo;
            probeSamples[dev.id] = {
              reachable: true,
              rttMs: Math.max(1, Math.round(elapsed)),
              exactMs: Math.round(elapsed * 10) / 10,
              localMedium: 'unknown',
            };
            if (info?.telemetry) {
              telemetryUpdates[dev.id] = info.telemetry;
            }
          } catch {
            probeSamples[dev.id] = { reachable: false, rttMs: null, exactMs: null, localMedium: 'unknown' };
          } finally {
            window.clearTimeout(timer);
          }
        })
      );

      if (cancelled) return;
      if (Object.keys(telemetryUpdates).length > 0) {
        setLanTelemetryById((prev) => ({ ...prev, ...telemetryUpdates }));
      }
      if (Object.keys(probeSamples).length > 0) {
        const now = Date.now();
        setLanProbesById((prev) => {
          const next: Record<string, LanProbeStatus> = { ...prev };
          for (const [id, sample] of Object.entries(probeSamples)) {
            const oldHist = prev[id]?.history || [];
            const val = sample.reachable && sample.rttMs !== null ? sample.rttMs : -1;
            const hist = [...oldHist, val].slice(-20);
            next[id] = {
              reachable: sample.reachable,
              rttMs: sample.rttMs,
              exactMs: sample.exactMs,
              history: hist,
              localMedium: sample.localMedium,
              localIface: sample.localIface,
              localPortName: sample.localPortName,
              updatedAt: now,
            };
          }
          return next;
        });
      }
    };
    void pollLanHealthOnce();
    const timer = window.setInterval(() => void pollLanHealthOnce(), 3500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [showFleetDashboard]);

  const handlePushProbeTargets = useCallback(
    async (
      targets: ProbeTargetSpec[]
    ): Promise<{ succeeded: number; failed: number; error?: string }> => {
      const vpsNodes = allDevices.filter(
        (d) => d.online && d.os === 'linux' && !isHomeLanDevice(d) && !isUnraidDevice(d)
      );
      if (vpsNodes.length === 0) {
        return { succeeded: 0, failed: 0 };
      }
      let succeeded = 0;
      let failed = 0;
      await Promise.all(
        vpsNodes.map(async (dev) => {
          const sec = deviceSecrets[dev.id] || dev.access_secret || '';
          if (!sec) {
            failed += 1;
            return;
          }
          const res = await runHeadlessSetProbeTargets({
            device: dev,
            accessSecret: sec,
            targets,
            relayUrl: settings.relayUrl,
            relaySecret: settings.relaySecret,
            relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
          });
          if (res.ok) succeeded += 1;
          else failed += 1;
        })
      );
      return { succeeded, failed };
    },
    [allDevices, deviceSecrets, enabledRelays, settings.relayUrl, settings.relaySecret]
  );

  // Keep open tab display names and discovered LAN IPs synchronized with live device updates
  useEffect(() => {
    if (allDevices.length === 0) return;
    const byId = new Map(allDevices.map((d) => [d.id, d]));
    setTabs((prev) => {
      let changed = false;
      const next = prev.map((t) => {
        const live = byId.get(t.device.id);
        if (!live) return t;
        const nameChanged = Boolean(live.name && live.name !== t.device.name);
        const oldLan = (t.device.lan_ips || []).join(',');
        const newLan = (live.lan_ips || []).join(',');
        const lanChanged = Boolean(newLan && newLan !== oldLan);
        if (nameChanged || lanChanged) {
          changed = true;
          return {
            ...t,
            device: {
              ...t.device,
              ...(nameChanged ? { name: live.name } : {}),
              ...(lanChanged ? { lan_ips: live.lan_ips, lan_port: live.lan_port } : {}),
            },
          };
        }
        return t;
      });
      return changed ? next : prev;
    });
  }, [allDevices]);

  const applyLocalDeviceNameUpdate = useCallback((deviceId: string, newName: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.device.id === deviceId && t.device.name !== newName
          ? { ...t, device: { ...t.device, name: newName } }
          : t
      )
    );
    setRelayDevices((prev) =>
      prev.map((d) => (d.id === deviceId && d.name !== newName ? { ...d, name: newName } : d))
    );
    setLanDevices((prev) =>
      prev.map((d) => (d.id === deviceId && d.name !== newName ? { ...d, name: newName } : d))
    );
    setManualDevices((prev) => {
      if (!prev.some((m) => m.id === deviceId && m.name !== newName)) return prev;
      const next = prev.map((m) => (m.id === deviceId ? { ...m, name: newName } : m));
      localStorage.setItem(MANUAL_KEY, JSON.stringify(next));
      return next;
    });
  }, []);

  const handleRenameDevice = useCallback(
    async (device: DeviceInfo, rawNewName: string): Promise<AgentRenameOutcome> => {
      const trimmed = rawNewName.trim();
      if (!trimmed) {
        return { ok: false, error: '主机名称不能为空' };
      }

      const existingRenameFn = remoteRenameMapRef.current.get(device.id);
      let res: AgentRenameOutcome;
      if (existingRenameFn) {
        res = await existingRenameFn(trimmed);
      } else {
        const sec = deviceSecrets[device.id] || device.access_secret || '';
        if (!sec) {
          if (device.source === 'manual') {
            applyLocalDeviceNameUpdate(device.id, trimmed);
            showScanHint(`已将手动主机重命名为「${trimmed}」`, 3200);
            return { ok: true, deviceName: trimmed };
          }
          return { ok: false, error: '尚未保存此主机访问密钥，请先连接一次或通过「设置此设备密钥」保存密钥' };
        }
        res = await runHeadlessAgentRename({
          device,
          accessSecret: sec,
          newName: trimmed,
          relayUrl: settings.relayUrl,
          relaySecret: settings.relaySecret,
          relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
        });
      }

      if (res.ok) {
        const finalName = res.deviceName || trimmed;
        applyLocalDeviceNameUpdate(device.id, finalName);
        showScanHint(`已将主机重命名为「${finalName}」（全端同步生效）`, 3800);
        if (device.lan_ips && device.lan_ips.length > 0) {
          window.setTimeout(() => void scanLan(true), 600);
        }
      }
      return res;
    },
    [
      deviceSecrets,
      enabledRelays,
      settings.relayUrl,
      settings.relaySecret,
      applyLocalDeviceNameUpdate,
      showScanHint,
      scanLan,
    ]
  );

  const existingGroups = useMemo<string[]>(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const d of allDevices) {
      const g = (d.group || '').trim();
      if (!g || seen.has(g.toLowerCase())) continue;
      seen.add(g.toLowerCase());
      out.push(g);
    }
    return out;
  }, [allDevices]);

  const openDeviceTab = (
    device: DeviceInfo,
    routeMode: RouteMode,
    secret: string,
    preferredRelay?: { url: string; name?: string },
    initialView?: TabViewKind
  ) => {
    const relayUrlKey = preferredRelay?.url || '';
    const existing = tabs.find(
      (t) =>
        t.device.id === device.id &&
        t.routeMode === routeMode &&
        (t.preferredRelayUrl || '') === relayUrlKey
    );
    if (existing) {
      if (initialView && existing.activeView !== initialView) {
        changeTabView(existing.tabId, initialView);
      }
      setShowFleetDashboard(false);
      setActiveTabId(existing.tabId);
      return;
    }

    const newTab: OpenTab = {
      tabId: `${device.id}-${Date.now()}`,
      device,
      accessSecret: secret,
      routeMode,
      preferredRelayUrl: preferredRelay?.url,
      preferredRelayName: preferredRelay?.name,
      directEndpoint: directEndpoints[device.id] || undefined,
      activeView: initialView || 'desktop',
    };
    setTabs((prev) => [...prev, newTab]);
    setShowFleetDashboard(false);
    setActiveTabId(newTab.tabId);
  };

  const handleConnect = (
    device: DeviceInfo,
    routeMode: RouteMode,
    preferredRelay?: { url: string; name?: string },
    initialView?: TabViewKind
  ) => {
    const relayUrlKey = preferredRelay?.url || '';
    if (routeMode === 'auto' && !relayUrlKey) {
      const anyExisting =
        tabs.find((t) => t.tabId === activeTabId && t.device.id === device.id) ||
        tabs.find((t) => t.device.id === device.id);
      if (anyExisting) {
        if (initialView && anyExisting.activeView !== initialView) {
          changeTabView(anyExisting.tabId, initialView);
        }
        setShowFleetDashboard(false);
        setActiveTabId(anyExisting.tabId);
        return;
      }
    }
    const existing = tabs.find(
      (t) =>
        t.device.id === device.id &&
        t.routeMode === routeMode &&
        (t.preferredRelayUrl || '') === relayUrlKey
    );
    if (existing) {
      if (initialView && existing.activeView !== initialView) {
        changeTabView(existing.tabId, initialView);
      }
      setShowFleetDashboard(false);
      setActiveTabId(existing.tabId);
      return;
    }
    const perDeviceSecret = deviceSecrets[device.id] || device.access_secret || '';
    if (!perDeviceSecret) {
      // Never silently guess the global default secret on a newly discovered host:
      // always prompt the user explicitly (with a 1-click option to fill the default secret if desired).
      setPendingConnect({
        device,
        routeMode,
        preferredRelayUrl: preferredRelay?.url,
        preferredRelayName: preferredRelay?.name,
        initialView,
      });
      return;
    }
    openDeviceTab(device, routeMode, perDeviceSecret, preferredRelay, initialView);
  };

  const handleSwitchRoute = (
    device: DeviceInfo,
    routeMode: RouteMode,
    preferredRelay?: { url: string; name?: string }
  ) => {
    const relayUrlKey = preferredRelay?.url || '';
    const existingForDevice =
      tabs.find((t) => t.tabId === activeTabId && t.device.id === device.id) ||
      tabs.find((t) => t.device.id === device.id);

    if (existingForDevice) {
      const sameRoute =
        existingForDevice.routeMode === routeMode &&
        (existingForDevice.preferredRelayUrl || '') === relayUrlKey;
      setShowFleetDashboard(false);
      setActiveTabId(existingForDevice.tabId);
      if (!sameRoute) {
        setTabs((prev) =>
          prev.map((t) =>
            t.tabId === existingForDevice.tabId
              ? {
                  ...t,
                  routeMode,
                  preferredRelayUrl: preferredRelay?.url,
                  preferredRelayName: preferredRelay?.name,
                }
              : t
          )
        );
      }
      return;
    }

    handleConnect(device, routeMode, preferredRelay);
  };

  const connectedDeviceSummaries = useMemo(
    () =>
      connectedDeviceIds.map((id) => {
        const found = allDevices.find((d) => d.id === id) || tabs.find((t) => t.device.id === id)?.device;
        return { id, name: found?.name || id };
      }),
    [connectedDeviceIds, allDevices, tabs]
  );

  const hostRelayStatuses = useMemo(
    () =>
      allDevices
        .filter((d) => d.source !== 'manual')
        .map((d) => ({
          id: d.id,
          name: d.name,
          connected: connectedDeviceIds.includes(d.id),
          mountedCount: (d.relay_endpoints || []).length,
          mountedNames: (d.relay_endpoints || []).map((r) => r.name || r.url),
        })),
    [allDevices, connectedDeviceIds]
  );

  const hostUpgradeTargets = useMemo(() => {
    const relayHostnames = new Set<string>();
    for (const r of enabledRelays) {
      const raw = (r.url || '').trim();
      if (!raw) continue;
      try {
        const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `wss://${raw}`);
        const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        if (host) relayHostnames.add(host);
      } catch {
        // ignore
      }
    }
    return allDevices.map((d) => ({
      id: d.id,
      name: d.name,
      os: d.os,
      version: normalizeVersion(liveAgentVersions[d.id] || d.version),
      online: Boolean(d.online),
      connected: connectedDeviceIds.includes(d.id),
      hasKey: Boolean(deviceSecrets[d.id] || d.access_secret),
      isRelayHost:
        Boolean(d.is_relay_host) ||
        Boolean(d.self_relay_url) ||
        Boolean(d.public_ip && relayHostnames.has(d.public_ip.toLowerCase())),
    }));
  }, [allDevices, enabledRelays, liveAgentVersions, connectedDeviceIds, deviceSecrets]);

  const handleUpgradeSingleHost = useCallback(
    async (
      deviceId: string,
      onStage?: (stage: 'connecting' | 'upgrading') => void
    ): Promise<AgentUpgradeOutcome> => {
      const repo = settings.githubRepo || DEFAULT_GITHUB_REPO;
      const token = settings.githubToken || '';
      const targetVer = normalizeVersion(latestReleaseVersion || appVersion);
      const readLiveVersion = (): string => {
        const live = liveAgentVersionsRef.current[deviceId];
        const cur = lanPollDevicesRef.current.find((d) => d.id === deviceId);
        return normalizeVersion(live || cur?.version || '');
      };

      const existingUpgradeFn = remoteUpgradeMapRef.current.get(deviceId);
      if (existingUpgradeFn) {
        onStage?.('upgrading');
        const res = await existingUpgradeFn(repo, token, false);
        if (!res.ok && targetVer) {
          const curVer = readLiveVersion();
          if (curVer && compareVersions(curVer, targetVer) >= 0) {
            return {
              ok: true,
              updated: true,
              restarting: false,
              version: curVer,
              message: `已确认升级至 v${curVer}`,
            };
          }
        }
        if (res.ok && res.restarting) {
          window.setTimeout(() => void scanLan(true), 7500);
        }
        return res;
      }

      const dev = allDevices.find((d) => d.id === deviceId);
      if (!dev) {
        return { ok: false, error: '未找到该主机' };
      }
      const sec = deviceSecrets[deviceId] || dev.access_secret || '';
      if (!sec) {
        return { ok: false, error: '尚未保存此主机访问密钥，请先连接一次并记住密钥' };
      }
      const res = await runHeadlessAgentUpgrade({
        device: dev,
        accessSecret: sec,
        relayUrl: settings.relayUrl,
        relaySecret: settings.relaySecret,
        relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
        directEndpoint: directEndpoints[deviceId] || undefined,
        relayLatencyByUrl,
        githubRepo: repo,
        githubToken: token,
        force: false,
        targetVersion: targetVer,
        getLiveVersion: readLiveVersion,
        onStage,
      });
      if (res.ok && res.restarting) {
        window.setTimeout(() => void scanLan(true), 7500);
      }
      return res;
    },
    [allDevices, appVersion, deviceSecrets, directEndpoints, enabledRelays, latestReleaseVersion, relayLatencyByUrl, settings.githubRepo, settings.githubToken, settings.relayUrl, settings.relaySecret, scanLan]
  );

  const handleSyncRelaysToHosts = useCallback(
    async (
      relays: RelayEntry[],
      targetIds?: string[]
    ): Promise<{ succeeded: string[]; failed: Array<{ name: string; error: string }> }> => {
      const payload = relays
        .filter((r) => r.enabled && r.url.trim())
        .map((r) => ({ url: r.url.trim(), secret: r.secret }));
      const ids = targetIds && targetIds.length > 0 ? targetIds : Array.from(remoteSyncRelaysMapRef.current.keys());
      const succeeded: string[] = [];
      const failed: Array<{ name: string; error: string }> = [];

      await Promise.all(
        ids.map(async (id) => {
          const devMatch = allDevices.find((d) => d.id === id);
          const devName =
            devMatch?.name ||
            tabs.find((t) => t.device.id === id)?.device.name ||
            id;
          const fn = remoteSyncRelaysMapRef.current.get(id);
          if (!fn) {
            failed.push({ name: devName, error: '主机未连接' });
            return;
          }
          // Skip a relay VPS's own public URL since keepLoopback preserves its zero-hop 127.0.0.1 link
          const selfKey = devMatch?.self_relay_url || '';
          const perHostPayload = selfKey
            ? payload.filter((r) => normalizeRelayKey(r.url) !== selfKey)
            : payload;
          try {
            const res = await fn(perHostPayload);
            if (res.ok) {
              succeeded.push(devName);
            } else {
              failed.push({ name: devName, error: res.error || '同步失败' });
            }
          } catch (e) {
            failed.push({ name: devName, error: e instanceof Error ? e.message : String(e) });
          }
        })
      );

      return { succeeded, failed };
    },
    [allDevices, tabs]
  );

  const handleSyncRelaysToSingleDevice = useCallback(
    async (device: DeviceInfo) => {
      if (enabledRelays.length === 0) {
        showScanHint('尚未启用任何中转 VPS，请先点「配置」添加中转', 4000);
        return;
      }
      showScanHint(`正在将 ${enabledRelays.length} 台中转配置推送至「${device.name}」...`, 0);
      const { succeeded, failed } = await handleSyncRelaysToHosts(enabledRelays, [device.id]);
      if (succeeded.length > 0) {
        showScanHint(`已同步 ${enabledRelays.length} 台中转至「${device.name}」（热加载即时生效）`, 4500);
      } else {
        showScanHint(`同步中转至「${device.name}」失败：${failed[0]?.error || '未知错误'}`, 6000);
      }
    },
    [enabledRelays, handleSyncRelaysToHosts, showScanHint]
  );

  const handleInspectRelayEnv = useCallback(
    async (device: DeviceInfo): Promise<RelayEnvInspectOutcome> => {
      const liveFn = remoteInspectRelayEnvMapRef.current.get(device.id);
      if (liveFn) {
        return liveFn();
      }
      const sec = deviceSecrets[device.id] || device.access_secret || '';
      if (!sec) {
        return { ok: false, error: '尚未保存此主机访问密钥' };
      }
      return runHeadlessInspectRelayEnv({
        device,
        accessSecret: sec,
        relayUrl: settings.relayUrl,
        relaySecret: settings.relaySecret,
        relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
      });
    },
    [deviceSecrets, enabledRelays, settings.relayUrl, settings.relaySecret]
  );

  const handleSwitchRelayRole = useCallback(
    async (
      device: DeviceInfo,
      opts: {
        action: 'promote' | 'demote';
        domain?: string;
        relayPort?: number;
        relaySecret?: string;
        certPath?: string;
        keyPath?: string;
      }
    ): Promise<RelayRoleSwitchOutcome> => {
      const repo = settings.githubRepo || DEFAULT_GITHUB_REPO;
      const token = settings.githubToken || '';
      const selfKey = normalizeRelayKey(device.self_relay_url || '');
      const fallbackRelays = enabledRelays
        .filter((r) => !selfKey || normalizeRelayKey(r.url) !== selfKey)
        .map((r) => ({ url: r.url.trim(), secret: r.secret }));

      let res: RelayRoleSwitchOutcome;
      const liveFn = remoteRelayRoleMapRef.current.get(device.id);
      if (liveFn) {
        res = await liveFn({
          action: opts.action,
          domain: opts.domain,
          relayPort: opts.relayPort,
          relaySecret: opts.relaySecret,
          certPath: opts.certPath,
          keyPath: opts.keyPath,
          fallbackRelays,
          githubRepo: repo,
          githubToken: token,
        });
      } else {
        const sec = deviceSecrets[device.id] || device.access_secret || '';
        if (!sec) {
          return { ok: false, error: '尚未保存此主机访问密钥，请先连接一次或设置密钥' };
        }
        res = await runHeadlessRelayRoleSwitch({
          device,
          accessSecret: sec,
          action: opts.action,
          domain: opts.domain,
          relayPort: opts.relayPort,
          relaySecretForNew: opts.relaySecret,
          certPath: opts.certPath,
          keyPath: opts.keyPath,
          fallbackRelays,
          relayUrl: settings.relayUrl,
          relaySecret: settings.relaySecret,
          relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
          githubRepo: repo,
          githubToken: token,
        });
      }

      if (!res.ok) return res;

      const curRelays = settings.relays || [];
      if (opts.action === 'promote' && res.relayUrl) {
        const newKey = normalizeRelayKey(res.relayUrl);
        const existsIdx = curRelays.findIndex((r) => normalizeRelayKey(r.url) === newKey);
        const nextRelays = [...curRelays];
        if (existsIdx >= 0) {
          nextRelays[existsIdx] = {
            ...nextRelays[existsIdx],
            url: res.relayUrl,
            secret: res.relaySecret || opts.relaySecret || nextRelays[existsIdx].secret,
            enabled: true,
          };
        } else {
          nextRelays.push({
            id: `relay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: device.name || '中转 VPS',
            url: res.relayUrl,
            secret: res.relaySecret || opts.relaySecret || '',
            enabled: true,
          });
        }
        saveSettings({ ...settings, relays: nextRelays });
        setRelayDevices((prev) =>
          prev.map((d) =>
            d.id === device.id ? { ...d, is_relay_host: true, self_relay_url: newKey } : d
          )
        );
        showScanHint(`「${device.name}」已升级为中转 VPS 并自动加入中转列表`, 5000);
      } else if (opts.action === 'demote') {
        const nextRelays = selfKey
          ? curRelays.filter((r) => normalizeRelayKey(r.url) !== selfKey)
          : curRelays;
        if (nextRelays.length !== curRelays.length) {
          saveSettings({ ...settings, relays: nextRelays });
        }
        relayPoolRef.current?.clearKnownRelayHost(device.id);
        setRelayDevices((prev) =>
          prev.map((d) =>
            d.id === device.id ? { ...d, is_relay_host: undefined, self_relay_url: undefined } : d
          )
        );
        // Proactively push updated relay list to any other currently connected hosts
        const otherConnected = Array.from(remoteSyncRelaysMapRef.current.keys()).filter((id) => id !== device.id);
        if (otherConnected.length > 0) {
          void handleSyncRelaysToHosts(nextRelays, otherConnected);
        }
        showScanHint(`「${device.name}」已取消中转服务并转为公网 VPS`, 5000);
      }
      return res;
    },
    [settings, enabledRelays, deviceSecrets, handleSyncRelaysToHosts, showScanHint]
  );

  const handleEditDeviceSecret = (device: DeviceInfo) => {
    setPendingConnect({ device, routeMode: 'auto', editOnly: true });
  };

  const saveDirectEndpoint = (deviceId: string, endpoint: string) => {
    const clean = endpoint.trim();
    setDirectEndpoints((prev) => {
      const next = { ...prev };
      if (clean) next[deviceId] = clean;
      else delete next[deviceId];
      try {
        localStorage.setItem(DIRECT_ENDPOINTS_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
    setTabs((prev) =>
      prev.map((t) => {
        if (t.device.id !== deviceId) return t;
        // If this tab was previously pinned to a specific Relay VPS (e.g. TIM-US), unlock back to
        // 'auto' so the newly saved Direct IPv4/DDNS endpoint takes effect immediately!
        if (clean && t.routeMode === 'relay') {
          return {
            ...t,
            directEndpoint: clean,
            routeMode: 'auto',
            preferredRelayUrl: undefined,
            preferredRelayName: undefined,
          };
        }
        return { ...t, directEndpoint: clean || undefined };
      })
    );
    showScanHint(
      clean
        ? `已保存公网直连地址 ${clean}，已自动切回智能直连优先模式`
        : '已清除该主机的公网直连地址',
      4000
    );
  };

  const handleOpenRDP = async (device: DeviceInfo) => {
    const ip = device.lan_ips?.[0];
    if (!ip) return;
    if (!window.wangcontrol?.openRDP) {
      showScanHint(`请用系统 RDP 客户端连接 ${ip}:3389`, 4500);
      return;
    }
    const res = await window.wangcontrol.openRDP(ip);
    if (!res.ok && res.error) {
      showScanHint(res.error, 5000);
    } else {
      showScanHint(`已唤起系统 RDP 连接 ${ip}:3389`, 4000);
    }
  };

  const closeTab = (tabId: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => t.tabId !== tabId);
      if (activeTabId === tabId) {
        setActiveTabId(next.length > 0 ? next[next.length - 1].tabId : null);
      }
      return next;
    });
  };

  const handleDisconnectDevice = (deviceId: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => t.device.id !== deviceId);
      setActiveTabId((cur) => {
        if (cur && next.some((t) => t.tabId === cur)) return cur;
        return next.length > 0 ? next[next.length - 1].tabId : null;
      });
      return next;
    });
  };

  const handleDisconnectAll = () => {
    setTabs([]);
    setActiveTabId(null);
    showScanHint('已断开全部主机连接', 2500);
  };

  const changeTabView = (tabId: string, view: TabViewKind) => {
    setTabs((prev) => prev.map((t) => (t.tabId === tabId ? { ...t, activeView: view } : t)));
  };

  const activeTab = tabs.find((t) => t.tabId === activeTabId) || null;
  const hideTabBarInFs = windowFullscreen && !fullscreenBarPinned && activeTab?.activeView === 'desktop';

  return (
    <div className={`app-shell ${windowFullscreen ? 'is-fullscreen' : ''}`}>
      <Sidebar
        isMac={isMac && !windowFullscreen}
        collapsed={sidebarHidden}
        appVersion={appVersion}
        latestReleaseVersion={latestReleaseVersion}
        liveAgentVersions={liveAgentVersions}
        devices={allDevices}
        savedSecretIds={deviceSecrets}
        directEndpoints={directEndpoints}
        hasDefaultSecret={Boolean(settings.defaultAccessSecret.trim())}
        connectedDeviceIds={connectedDeviceIds}
        lanReachableIds={lanReachableIds}
        activeDeviceId={showFleetDashboard ? null : activeTab?.device.id || null}
        activeRoutesByDevice={activeRoutesByDevice}
        hasRelay={enabledRelays.length > 0}
        enabledRelays={enabledRelays}
        relayConnected={relayConnected}
        relayOnlineCount={relayOnlineCount}
        relayTotalCount={relayTotalCount}
        relayStatusText={relayStatusText}
        relayStatusTooltip={relayStatusTooltip}
        scanningLan={scanningLan}
        scanHint={scanHint}
        onCollapse={() => setSidebarHidden(true)}
        fleetActive={showFleetDashboard}
        onToggleFleet={() => setShowFleetDashboard((v) => !v)}
        onScanLan={() => void scanLan()}
        onOpenSettings={(tab = 'security') => setSettingsModalTab(tab)}
        onOpenAddManual={() => setAddManualMode(enabledRelays.length > 0 ? 'vps' : 'lan')}
        onOpenAddUnraid={() => setAddManualMode('unraid')}
        onConnect={handleConnect}
        onSwitchRoute={handleSwitchRoute}
        onDisconnectDevice={handleDisconnectDevice}
        onDisconnectAll={handleDisconnectAll}
        onEditSecret={handleEditDeviceSecret}
        onEditDirectEndpoint={(dev) => setDirectEndpointTarget(dev)}
        onRenameDevice={(dev) => setRenameTarget(dev)}
        onSwitchRelayRole={(dev) => setRoleSwitchTarget(dev)}
        onSyncRelaysToDevice={(dev) => void handleSyncRelaysToSingleDevice(dev)}
        onOpenRDP={(dev) => void handleOpenRDP(dev)}
        onRemoveManual={removeManualDevice}
      />

      <main className="main-area">
        {tabs.length > 0 && !hideTabBarInFs && (
          <div className={`tab-bar ${windowFullscreen ? 'no-drag' : ''} ${sidebarHidden && isMac && !windowFullscreen ? 'mac-inset-left' : ''}`}>
            {sidebarHidden && (
              <button
                type="button"
                className="btn btn-icon btn-sidebar-expand no-drag"
                title="展开左侧设备边栏"
                aria-label="展开左侧设备边栏"
                onClick={() => setSidebarHidden(false)}
              >
                <PanelLeftOpen size={14} />
              </button>
            )}
            {tabs.map((t) => {
              const tabLabel =
                t.routeMode === 'relay' && t.preferredRelayName
                  ? `${t.device.name} · ${t.preferredRelayName}`
                  : t.routeMode === 'lan'
                  ? `${t.device.name} · LAN`
                  : t.device.name;
              const tabTitle =
                t.routeMode === 'relay' && t.preferredRelayName
                  ? `${t.device.name}（指定通过中转 VPS：${t.preferredRelayName}）`
                  : t.routeMode === 'lan'
                  ? `${t.device.name}（仅局域网直连）`
                  : t.device.name;
              return (
                <div
                  key={t.tabId}
                  className={`tab-item ${!showFleetDashboard && t.tabId === activeTabId ? 'active' : ''}`}
                  title={tabTitle}
                  onClick={() => {
                    setShowFleetDashboard(false);
                    setActiveTabId(t.tabId);
                  }}
                >
                  {t.routeMode === 'relay' ? <Globe size={13} /> : <Monitor size={13} />}
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {tabLabel}
                  </span>
                  <span
                    className="tab-close"
                    onClick={(e) => {
                      e.stopPropagation();
                      closeTab(t.tabId);
                    }}
                  >
                    <X size={12} />
                  </span>
                </div>
              );
            })}
          </div>
        )}

        <div
          className="fleet-shell"
          style={{ display: showFleetDashboard ? 'flex' : 'none' }}
        >
          <FleetDashboard
            visible={showFleetDashboard}
            devices={allDevices}
            lanProbesById={lanProbesById}
            sidebarHidden={sidebarHidden}
            isMac={isMac}
            isWindowFullscreen={windowFullscreen}
            onExpandSidebar={() => setSidebarHidden(false)}
            onSelectDevice={(dev, initialView) => handleConnect(dev, 'auto', undefined, initialView)}
            onOpenUpdateSettings={() => setSettingsModalTab('update')}
            onPushProbeTargets={handlePushProbeTargets}
          />
        </div>

        {!showFleetDashboard && tabs.length === 0 ? (
          <div className="welcome">
            {sidebarHidden && (
              <div className={`welcome-topbar ${isMac && !windowFullscreen ? 'mac-inset-left' : ''}`}>
                <button
                  type="button"
                  className="btn btn-icon no-drag"
                  title="展开左侧设备边栏"
                  aria-label="展开左侧设备边栏"
                  onClick={() => setSidebarHidden(false)}
                >
                  <PanelLeftOpen size={15} />
                </button>
                <button
                  type="button"
                  className="btn btn-icon no-drag"
                  title="偏好设置（密钥、键位与软件更新）"
                  onClick={() => setSettingsModalTab('security')}
                >
                  <Settings size={15} />
                </button>
              </div>
            )}
            <div className="welcome-hero">
              <img
                src="./icon.png"
                alt="WANG Control"
                style={{ width: 88, height: 88, marginBottom: 14, display: 'inline-block' }}
              />
              <h1>欢迎使用 WANG Control</h1>
              <p>
                为你量身打造的私有全权限远程控制中心：在家自动局域网极速直连 UNRAID 虚拟机与 Windows 主机，外出无缝通过你的海外 Ubuntu VPS 加密中转访问。
              </p>
            </div>

            <div className="feature-grid">
              <div className="feature-card">
                <Wifi size={20} color="#34d399" />
                <h3>智能双通道直连</h3>
                <p>优先探测家庭局域网直连（1~5ms，不走国外流量），外出自动秒切 VPS 加密中转，断网自动重连。</p>
              </div>
              <div className="feature-card">
                <Globe size={20} color="#60a5fa" />
                <h3>真正完全权限</h3>
                <p>Windows LocalSystem 服务支持 UAC 弹窗、锁屏与 Ctrl+Alt+Del；Ubuntu root 服务支持无头虚拟桌面。</p>
              </div>
              <div className="feature-card">
                <Terminal size={20} color="#a78bfa" />
                <h3>桌面 + 终端 + 文件</h3>
                <p>内置 SYSTEM PowerShell / Root Bash 终端与全盘拖拽文件管理器，全程 ECDH + AES-256-GCM 端到端加密。</p>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 10 }}>
              <button className="btn btn-primary" onClick={() => setSettingsModalTab('relay')}>
                配置中转 VPS 与密钥
              </button>
              <button className="btn" onClick={() => setAddManualMode(enabledRelays.length > 0 ? 'vps' : 'lan')}>
                添加主机
              </button>
            </div>
          </div>
        ) : (
          tabs.map((t) => (
            <RemoteWorkspace
              key={t.tabId}
              tab={t}
              visible={!showFleetDashboard && t.tabId === activeTabId}
              isMac={isMac}
              isWindowFullscreen={windowFullscreen}
              fullscreenBarPinned={fullscreenBarPinned}
              onToggleFullscreenPin={() => setFullscreenBarPinned((v) => !v)}
              sidebarHidden={sidebarHidden}
              onToggleSidebar={() => setSidebarHidden((v) => !v)}
              appVersion={appVersion}
              latestReleaseVersion={latestReleaseVersion}
              onLatestVersionFound={(v) => setLatestReleaseVersion(v)}
              onAgentVersionChange={handleAgentVersionChange}
              onOpenSettings={(tabName) => setSettingsModalTab(tabName)}
              onEditSecret={handleEditDeviceSecret}
              onDisconnect={() => closeTab(t.tabId)}
              settings={settings}
              relayLatencyByUrl={relayLatencyByUrl}
              isLanReachable={lanReachableIds.includes(t.device.id)}
              onChangeView={(v) => changeTabView(t.tabId, v)}
              onConnectionChange={handleSessionConnectionChange}
            />
          ))
        )}
      </main>

      {settingsModalTab && (
        <SettingsModal
          settings={settings}
          initialTab={settingsModalTab}
          latestReleaseVersion={latestReleaseVersion}
          onLatestVersionFound={(v) => setLatestReleaseVersion(v)}
          relayStatusById={relayStatusById}
          connectedHosts={connectedDeviceSummaries}
          hostRelayStatuses={hostRelayStatuses}
          hostUpgradeTargets={hostUpgradeTargets}
          onUpgradeHost={handleUpgradeSingleHost}
          onSyncRelaysToHosts={handleSyncRelaysToHosts}
          onSave={saveSettings}
          onClose={() => setSettingsModalTab(null)}
        />
      )}

      {addManualMode && (
        <AddManualModal
          existingGroups={existingGroups}
          enabledRelays={enabledRelays}
          defaultAccessSecret={settings.defaultAccessSecret}
          githubRepo={settings.githubRepo}
          initialMode={addManualMode}
          onOpenRelaySettings={() => {
            setAddManualMode(null);
            setSettingsModalTab('relay');
          }}
          onAdd={addManualDevice}
          onClose={() => setAddManualMode(null)}
        />
      )}

      {directEndpointTarget && (
        <DirectEndpointModal
          device={directEndpointTarget}
          initialEndpoint={directEndpoints[directEndpointTarget.id] || ''}
          onSave={(ep) => {
            saveDirectEndpoint(directEndpointTarget.id, ep);
            setDirectEndpointTarget(null);
          }}
          onClose={() => setDirectEndpointTarget(null)}
        />
      )}

      {renameTarget && (
        <RenameDeviceModal
          device={renameTarget}
          isConnected={connectedDeviceIds.includes(renameTarget.id)}
          hasSavedKey={Boolean(deviceSecrets[renameTarget.id] || renameTarget.access_secret)}
          onRename={handleRenameDevice}
          onOpenSecret={() => handleEditDeviceSecret(renameTarget)}
          onOpenUpdate={() => setSettingsModalTab('update')}
          onClose={() => setRenameTarget(null)}
        />
      )}

      {roleSwitchTarget && (() => {
        const liveTarget = allDevices.find((d) => d.id === roleSwitchTarget.id) || roleSwitchTarget;
        const selfKey = normalizeRelayKey(liveTarget.self_relay_url || '');
        const matchedSelfRelay = selfKey
          ? (settings.relays || []).find((r) => normalizeRelayKey(r.url) === selfKey) || null
          : null;
        return (
          <RelayRoleSwitchModal
            device={liveTarget}
            isConnected={connectedDeviceIds.includes(liveTarget.id)}
            hasSavedKey={Boolean(deviceSecrets[liveTarget.id] || liveTarget.access_secret)}
            enabledRelays={enabledRelays}
            matchedSelfRelay={matchedSelfRelay}
            connectedHostsCount={connectedDeviceIds.filter((id) => id !== liveTarget.id).length}
            onInspectRelayEnv={handleInspectRelayEnv}
            onSwitchRole={handleSwitchRelayRole}
            onSyncAllConnected={() =>
              handleSyncRelaysToHosts(
                settings.relays || [],
                connectedDeviceIds.filter((id) => id !== liveTarget.id)
              )
            }
            onOpenSecret={() => handleEditDeviceSecret(liveTarget)}
            onOpenUpdate={() => setSettingsModalTab('update')}
            onClose={() => setRoleSwitchTarget(null)}
          />
        );
      })()}

      {pendingConnect && (() => {
        const devId = pendingConnect.device.id;
        const perDeviceSec = deviceSecrets[devId] || pendingConnect.device.access_secret || '';
        const defaultSec = settings.defaultAccessSecret || '';
        const secretSource: 'device' | 'default' | 'none' = perDeviceSec
          ? 'device'
          : defaultSec
          ? 'default'
          : 'none';
        const resolvedSecret = perDeviceSec || defaultSec;
        const rotateFn = remoteRotateMapRef.current.get(devId);
        return (
          <PasswordPromptModal
            deviceName={pendingConnect.device.name}
            initialSecret={pendingConnect.editOnly ? resolvedSecret : ''}
            defaultSecret={defaultSec}
            secretSource={secretSource}
            editOnly={Boolean(pendingConnect.editOnly)}
            canRotateRemote={Boolean(rotateFn)}
            onRotateRemoteSecret={rotateFn}
            onClose={() => setPendingConnect(null)}
            onConfirm={(sec, rememberDevice) => {
              if (rememberDevice || pendingConnect.editOnly) {
                saveDeviceSecret(devId, sec);
              }
              if (!pendingConnect.editOnly && sec) {
                openDeviceTab(
                  pendingConnect.device,
                  pendingConnect.routeMode,
                  sec,
                  pendingConnect.preferredRelayUrl
                    ? { url: pendingConnect.preferredRelayUrl, name: pendingConnect.preferredRelayName }
                    : undefined,
                  pendingConnect.initialView
                );
              }
              setPendingConnect(null);
            }}
          />
        );
      })()}
    </div>
  );
};
