import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Globe, Monitor, PanelLeftOpen, Settings, Terminal, Wifi, X } from 'lucide-react';
import { DeviceInfo, DeviceTelemetry, ProbeTargetSpec } from './lib/protocol';
import {
  AgentRenameOutcome,
  AgentUninstallOutcome,
  AgentUpgradeOutcome,
  purgeDeviceFromRelays,
  RelayEnvInspectOutcome,
  RelayRoleSwitchOutcome,
  runHeadlessAgentRename,
  runHeadlessAgentUpgrade,
  runHeadlessInspectRelayEnv,
  runHeadlessRelayRoleSwitch,
  runHeadlessRelaySync,
  runHeadlessSelfUninstall,
  runHeadlessSetProbeTargets,
  TransportKind,
} from './lib/connection';
import { isHomeLanDevice, isUnraidDevice } from './lib/regions';
import {
  computeKeepLoopbackForHost,
  findSelfRelayEntry,
  getEnabledRelays,
  getRelaysForDevice,
  MultiRelayPool,
  normalizeRelayKey,
  RelayNodeStatus,
  resolveRelayList,
  VaultUpdateNotice,
} from './lib/relayClient';
import {
  applyVaultPayload,
  collectLocalVaultPayload,
  decryptVault,
  EncryptedVaultEnvelope,
  encryptVault,
  fetchVaultFromRelays,
  HiddenDeviceRecord,
  isDeviceHidden,
  loadHiddenDevices,
  loadSyncMeta,
  mergeVaultPayloads,
  parseEncryptedVaultEnvelope,
  pushVaultToRelays,
  RelayVaultNodeResult,
  saveHiddenDevices,
  saveSyncMeta,
  SyncMeta,
  VAULT_LOCAL_CHANGE_EVENT,
  VaultEnableResult,
  VaultPayload,
  VaultProbeRemoteInfo,
  VaultSyncApi,
} from './lib/vault';
import { compareVersions, normalizeVersion } from './lib/version';
import { AppSettings, LanProbeStatus, ManualDevice, OpenTab, RelayEntry, RouteMode, TabViewKind } from './types';
import { Sidebar } from './components/Sidebar';
import { RemoteWorkspace } from './components/RemoteWorkspace';
import { FleetDashboard } from './components/FleetDashboard';
import { VpsProviderModal } from './components/VpsProviderModal';
import {
  AddManualModal,
  DirectEndpointModal,
  PasswordPromptModal,
  RelayRoleSwitchModal,
  RemoveHostModal,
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
  const [hiddenDevices, setHiddenDevices] = useState<Record<string, HiddenDeviceRecord>>(loadHiddenDevices);
  const [directEndpointTarget, setDirectEndpointTarget] = useState<DeviceInfo | null>(null);
  const [removeTarget, setRemoveTarget] = useState<DeviceInfo | null>(null);
  const [vpsPanelTarget, setVpsPanelTarget] = useState<DeviceInfo | null>(null);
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
  const [settingsInitialRelayId, setSettingsInitialRelayId] = useState<string | null>(null);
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
        syncRelaysFn?: (
          relays: Array<{ url: string; secret: string }>,
          keepLoopback?: boolean
        ) => Promise<{ ok: boolean; message?: string; error?: string }>;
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
        uninstallFn?: () => Promise<AgentUninstallOutcome>;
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
      (
        relays: Array<{ url: string; secret: string }>,
        keepLoopback?: boolean
      ) => Promise<{ ok: boolean; message?: string; error?: string }>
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
  const remoteUninstallMapRef = useRef<
    Map<string, () => Promise<AgentUninstallOutcome>>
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
        | ((
            relays: Array<{ url: string; secret: string }>,
            keepLoopback?: boolean
          ) => Promise<{ ok: boolean; message?: string; error?: string }>)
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
      inspectRelayEnvFn?: (() => Promise<RelayEnvInspectOutcome>) | null,
      uninstallFn?: (() => Promise<AgentUninstallOutcome>) | null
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
          uninstallFn: uninstallFn || undefined,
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
        (
          relays: Array<{ url: string; secret: string }>,
          keepLoopback?: boolean
        ) => Promise<{ ok: boolean; message?: string; error?: string }>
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
      const nextUninstall = new Map<string, () => Promise<AgentUninstallOutcome>>();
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
        if (entry.uninstallFn) {
          nextUninstall.set(entry.deviceId, entry.uninstallFn);
        }
      }
      remoteRotateMapRef.current = nextRotate;
      remoteSyncRelaysMapRef.current = nextSync;
      remoteUpgradeMapRef.current = nextUpgrade;
      remoteRenameMapRef.current = nextRename;
      remoteRelayRoleMapRef.current = nextRelayRole;
      remoteInspectRelayEnvMapRef.current = nextInspectEnv;
      remoteUninstallMapRef.current = nextUninstall;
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
    scheduleVaultAutoPushRef.current();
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
    scheduleVaultAutoPushRef.current();
  };

  const addManualDevice = (dev: ManualDevice) => {
    const next = [...manualDevices, dev];
    setManualDevices(next);
    localStorage.setItem(MANUAL_KEY, JSON.stringify(next));
    scheduleVaultAutoPushRef.current();
  };

  const clearDeviceLocalMetadata = useCallback((deviceId: string) => {
    setDeviceSecrets((prev) => {
      if (!(deviceId in prev)) return prev;
      const next = { ...prev };
      delete next[deviceId];
      try {
        localStorage.setItem(DEVICE_SECRETS_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
    setDirectEndpoints((prev) => {
      if (!(deviceId in prev)) return prev;
      const next = { ...prev };
      delete next[deviceId];
      try {
        localStorage.setItem(DIRECT_ENDPOINTS_KEY, JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const removeManualDevice = (id: string) => {
    const target = manualDevices.find((d) => d.id === id);
    const next = manualDevices.filter((d) => d.id !== id);
    setManualDevices(next);
    localStorage.setItem(MANUAL_KEY, JSON.stringify(next));
    setTabs((prev) => {
      const remain = prev.filter((t) => t.device.id !== id);
      setActiveTabId((cur) => {
        if (cur && remain.some((t) => t.tabId === cur)) return cur;
        return remain.length > 0 ? remain[remain.length - 1].tabId : null;
      });
      return remain;
    });
    clearDeviceLocalMetadata(id);
    scheduleVaultAutoPushRef.current();
    if (target) {
      showScanHint(`已删除手动主机「${target.name}」`, 3200);
    }
  };

  // --- Unified E2EE Config Sync Controller (Multi-Relay + Google Drive + Local Cloud Mirror + .wangvault) ---
  const [syncMeta, setSyncMeta] = useState<SyncMeta>(loadSyncMeta);
  const syncMetaRef = useRef<SyncMeta>(syncMeta);
  syncMetaRef.current = syncMeta;
  const [syncUnlocked, setSyncUnlocked] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncRelayResults, setSyncRelayResults] = useState<RelayVaultNodeResult[]>([]);
  const [gdriveStatus, setGdriveStatus] = useState<{ connected: boolean; email: string }>({
    connected: false,
    email: '',
  });
  const syncPassphraseRef = useRef('');
  const applyingVaultRef = useRef(false);
  const pendingPushTimerRef = useRef<number | null>(null);
  const initialVaultSyncDoneRef = useRef(false);
  const scheduleVaultAutoPushRef = useRef<() => void>(() => {});
  const handleVaultNoticeRef = useRef<(notice: VaultUpdateNotice) => void>(() => {});

  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const deviceSecretsRef = useRef(deviceSecrets);
  deviceSecretsRef.current = deviceSecrets;
  const manualDevicesRef = useRef(manualDevices);
  manualDevicesRef.current = manualDevices;
  const directEndpointsRef = useRef(directEndpoints);
  directEndpointsRef.current = directEndpoints;

  const updateSyncMeta = useCallback((patch: Partial<SyncMeta>) => {
    setSyncMeta((prev) => {
      const next = { ...prev, ...patch };
      syncMetaRef.current = next;
      saveSyncMeta(next);
      return next;
    });
  }, []);

  const applyPayloadLocally = useCallback(
    (payload: VaultPayload, newRev?: number, updatedBy?: string) => {
      applyingVaultRef.current = true;
      const applied = applyVaultPayload(payload, settingsRef.current);
      setSettings(applied.nextSettings);
      settingsRef.current = applied.nextSettings;
      setDeviceSecrets(applied.nextDeviceSecrets);
      deviceSecretsRef.current = applied.nextDeviceSecrets;
      setManualDevices(applied.nextManualDevices);
      manualDevicesRef.current = applied.nextManualDevices;
      setDirectEndpoints(applied.nextDirectEndpoints);
      directEndpointsRef.current = applied.nextDirectEndpoints;
      setHiddenDevices(applied.nextHiddenDevices);
      setTabs((prev) => {
        const filtered = prev
          .filter((t) => !isDeviceHidden(applied.nextHiddenDevices[t.device.id]))
          .map((t) => {
            const sec = applied.nextDeviceSecrets[t.device.id];
            const ep = applied.nextDirectEndpoints[t.device.id];
            return {
              ...t,
              accessSecret: sec || t.accessSecret,
              directEndpoint: ep || t.directEndpoint,
            };
          });
        if (filtered.length !== prev.length) {
          setActiveTabId((cur) => {
            if (cur && filtered.some((t) => t.tabId === cur)) return cur;
            return filtered.length > 0 ? filtered[filtered.length - 1].tabId : null;
          });
        }
        return filtered;
      });
      const metaPatch: Partial<SyncMeta> = {
        lastSyncAt: Date.now(),
      };
      if (typeof newRev === 'number' && newRev > 0) metaPatch.lastRev = newRev;
      if (updatedBy) metaPatch.lastUpdatedBy = updatedBy;
      if (applied.updatedOAuth?.client_id && !syncMetaRef.current.gdriveClientId) {
        metaPatch.gdriveClientId = applied.updatedOAuth.client_id;
        if (applied.updatedOAuth.client_secret) {
          metaPatch.gdriveClientSecret = applied.updatedOAuth.client_secret;
        }
      }
      updateSyncMeta(metaPatch);
      window.setTimeout(() => {
        applyingVaultRef.current = false;
      }, 250);
    },
    [updateSyncMeta]
  );

  const pushCurrentVaultEverywhere = useCallback(
    async (opts?: { passphrase?: string; force?: boolean; silent?: boolean }) => {
      const pass = (opts?.passphrase || syncPassphraseRef.current).trim();
      if (!pass) {
        return { ok: false, error: '尚未解锁同步主密码' };
      }
      const meta = syncMetaRef.current;
      const payload = collectLocalVaultPayload(
        settingsRef.current,
        deviceSecretsRef.current,
        manualDevicesRef.current,
        directEndpointsRef.current,
        meta
      );
      const nextRev = Math.max(1, (meta.lastRev || 0) + 1);
      const envelope = await encryptVault(payload, pass, {
        rev: nextRev,
        updatedBy: meta.clientLabel,
        deviceId: meta.clientDeviceId,
      });

      const activeRelays = getEnabledRelays(settingsRef.current);
      let finalEnvelope = envelope;
      let relayOk = 0;

      if (meta.autoRelay && activeRelays.length > 0) {
        const res = await pushVaultToRelays(activeRelays, envelope, {
          expectedRev: meta.lastRev || 0,
          force: opts?.force,
        });
        setSyncRelayResults(res.results);
        if (res.conflictVault && !opts?.force) {
          // Non-destructive conflict resolution: decrypt remote, smart-merge, bump rev, force-push!
          try {
            const remotePayload = await decryptVault(res.conflictVault, pass);
            const merged = mergeVaultPayloads(payload, remotePayload);
            const mergedRev = Math.max(res.conflictVault.rev, nextRev) + 1;
            const mergedEnv = await encryptVault(merged, pass, {
              rev: mergedRev,
              updatedBy: meta.clientLabel,
              deviceId: meta.clientDeviceId,
            });
            const res2 = await pushVaultToRelays(activeRelays, mergedEnv, { force: true });
            setSyncRelayResults(res2.results);
            relayOk = res2.succeededCount;
            finalEnvelope = mergedEnv;
            applyPayloadLocally(merged, mergedRev, meta.clientLabel);
          } catch (mergeErr) {
            return {
              ok: false,
              error: `检测到云端冲突且自动合并失败：${mergeErr instanceof Error ? mergeErr.message : String(mergeErr)}`,
            };
          }
        } else {
          relayOk = res.succeededCount;
        }
      }

      const envelopeJson = JSON.stringify(finalEnvelope, null, 2);
      const notes: string[] = [];
      if (meta.autoRelay && activeRelays.length > 0) {
        notes.push(`中转 ${relayOk}/${activeRelays.length}`);
      }

      if (meta.autoGDrive && window.wangcontrol?.gdriveUploadVault) {
        const gd = await window.wangcontrol.gdriveUploadVault(envelopeJson);
        if (gd.ok) {
          notes.push('Google 云盘已备份');
        } else if (!opts?.silent && gd.error) {
          notes.push(`Google 云盘失败(${gd.error})`);
        }
      }

      if (meta.autoMirrorDir && meta.mirrorDir && window.wangcontrol?.vaultWriteMirror) {
        const mr = await window.wangcontrol.vaultWriteMirror(meta.mirrorDir, envelopeJson);
        if (mr.ok) {
          notes.push('本地网盘目录已双写');
        }
      }

      updateSyncMeta({
        lastRev: finalEnvelope.rev,
        lastSyncAt: Date.now(),
        lastUpdatedBy: meta.clientLabel,
      });
      return {
        ok: true,
        message: `已加密同步 rev #${finalEnvelope.rev}${notes.length ? `（${notes.join(' · ')}）` : ''}`,
      };
    },
    [applyPayloadLocally, updateSyncMeta]
  );

  const pullAndMergeFromCloud = useCallback(
    async (opts?: { passphrase?: string; preferMode?: 'merge' | 'replace'; silent?: boolean }) => {
      const pass = (opts?.passphrase || syncPassphraseRef.current).trim();
      if (!pass) return { ok: false, error: '尚未解锁同步主密码' };
      const meta = syncMetaRef.current;
      const activeRelays = getEnabledRelays(settingsRef.current);

      let best: EncryptedVaultEnvelope | null = null;
      let bestSource: 'relay' | 'gdrive' | 'mirror' = 'relay';
      let relayResults: RelayVaultNodeResult[] = [];

      if (activeRelays.length > 0) {
        const fetched = await fetchVaultFromRelays(activeRelays);
        relayResults = fetched.results;
        setSyncRelayResults(relayResults);
        if (fetched.best) {
          best = fetched.best;
          bestSource = 'relay';
        }
      }

      if (meta.autoGDrive && window.wangcontrol?.gdriveDownloadVault) {
        const gd = await window.wangcontrol.gdriveDownloadVault();
        if (gd.ok && gd.exists && gd.content) {
          try {
            const gdEnv = parseEncryptedVaultEnvelope(gd.content);
            if (!best || gdEnv.rev > best.rev || (gdEnv.rev === best.rev && gdEnv.updated_at > best.updated_at)) {
              best = gdEnv;
              bestSource = 'gdrive';
            }
          } catch {
            // ignore malformed external file
          }
        }
      }

      if (!best) {
        return { ok: true, updated: false, message: '云端暂无已保存的配置库' };
      }

      // Heal any relays that lagged behind the highest revision
      if (bestSource === 'relay' && relayResults.some((r) => (r.status === 'empty' || (r.status === 'ok' && (r.rev || 0) < best!.rev)))) {
        const lagging = activeRelays.filter((r) => {
          const st = relayResults.find((x) => x.relayId === r.id);
          return st && (st.status === 'empty' || (st.status === 'ok' && (st.rev || 0) < best!.rev));
        });
        if (lagging.length > 0) {
          void pushVaultToRelays(lagging, best, { force: true });
        }
      }

      if (best.rev <= (meta.lastRev || 0) && opts?.preferMode !== 'replace') {
        updateSyncMeta({ lastSyncAt: Date.now() });
        return { ok: true, updated: false, message: `当前已是最新同步版本 rev #${meta.lastRev}` };
      }

      const remotePayload = await decryptVault(best, pass);
      const localPayload = collectLocalVaultPayload(
        settingsRef.current,
        deviceSecretsRef.current,
        manualDevicesRef.current,
        directEndpointsRef.current,
        meta
      );
      const finalPayload = opts?.preferMode === 'replace' ? remotePayload : mergeVaultPayloads(localPayload, remotePayload);
      applyPayloadLocally(finalPayload, best.rev, best.updated_by || '');

      // Mirror the pulled envelope to local cloud folder if configured
      if (meta.autoMirrorDir && meta.mirrorDir && window.wangcontrol?.vaultWriteMirror) {
        void window.wangcontrol.vaultWriteMirror(meta.mirrorDir, JSON.stringify(best, null, 2));
      }

      return {
        ok: true,
        updated: true,
        message: `已从${bestSource === 'gdrive' ? ' Google 云盘' : '中转云端'}同步 rev #${best.rev}（来源：${best.updated_by || '另一台设备'}）`,
      };
    },
    [applyPayloadLocally, updateSyncMeta]
  );

  scheduleVaultAutoPushRef.current = () => {
    if (applyingVaultRef.current) return;
    const meta = syncMetaRef.current;
    if (!meta.enabled || !syncPassphraseRef.current) return;
    if (pendingPushTimerRef.current !== null) {
      window.clearTimeout(pendingPushTimerRef.current);
    }
    pendingPushTimerRef.current = window.setTimeout(() => {
      pendingPushTimerRef.current = null;
      void pushCurrentVaultEverywhere({ silent: true });
    }, 1500);
  };

  handleVaultNoticeRef.current = (notice: VaultUpdateNotice) => {
    const meta = syncMetaRef.current;
    if (!meta.enabled || !syncPassphraseRef.current) return;
    if (notice.device_id && notice.device_id === meta.clientDeviceId) return;
    if (notice.rev <= (meta.lastRev || 0)) return;
    void pullAndMergeFromCloud({ silent: true }).then((res) => {
      if (res.ok && res.updated && res.message) {
        showScanHint(`☁️ ${res.message}`, 3600);
      }
    });
  };

  // Load saved Keychain/DPAPI sync passphrase, real hostname, and Google Drive auth status on startup
  useEffect(() => {
    let active = true;
    void (async () => {
      const [savedPass, hostName, gdSt] = await Promise.all([
        window.wangcontrol?.vaultSecretGet?.('sync_passphrase').catch(() => '') ?? Promise.resolve(''),
        window.wangcontrol?.getHostname?.().catch(() => '') ?? Promise.resolve(''),
        window.wangcontrol?.gdriveStatus?.().catch(() => ({ connected: false, email: '' })) ??
          Promise.resolve({ connected: false, email: '' }),
      ]);
      if (!active) return;
      if (hostName && (!syncMetaRef.current.clientLabel || syncMetaRef.current.clientLabel.endsWith('主控端'))) {
        const osTag = isMac ? 'macOS' : 'Windows';
        updateSyncMeta({ clientLabel: `${hostName} (${osTag})` });
      }
      setGdriveStatus({ connected: Boolean(gdSt.connected), email: gdSt.email || '' });
      if (gdSt.email && gdSt.email !== syncMetaRef.current.gdriveEmail) {
        updateSyncMeta({ gdriveEmail: gdSt.email });
      }
      if (savedPass) {
        syncPassphraseRef.current = savedPass;
        setSyncUnlocked(true);
      }
    })();

    const onLocalChange = () => scheduleVaultAutoPushRef.current();
    window.addEventListener(VAULT_LOCAL_CHANGE_EVENT, onLocalChange);
    return () => {
      active = false;
      window.removeEventListener(VAULT_LOCAL_CHANGE_EVENT, onLocalChange);
      if (pendingPushTimerRef.current !== null) window.clearTimeout(pendingPushTimerRef.current);
    };
  }, [isMac, updateSyncMeta]);

  // Run one-time silent sync on startup once relays connect and passphrase is unlocked
  useEffect(() => {
    if (!syncMeta.enabled || !syncUnlocked || !relayConnected || initialVaultSyncDoneRef.current) return;
    initialVaultSyncDoneRef.current = true;
    void pullAndMergeFromCloud({ silent: true }).then((res) => {
      if (res.ok && res.updated && res.message) {
        showScanHint(`☁️ ${res.message}`, 3600);
      }
    });
  }, [syncMeta.enabled, syncUnlocked, relayConnected, pullAndMergeFromCloud]);

  const vaultSyncApi: VaultSyncApi = useMemo(
    () => ({
      meta: syncMeta,
      unlocked: syncUnlocked,
      busy: syncBusy,
      relayResults: syncRelayResults,
      gdriveStatus,
      enableOrUnlock: async (passphrase, strategy = 'auto'): Promise<VaultEnableResult> => {
        const pass = passphrase.trim();
        if (pass.length < 4) return { ok: false, error: '同步主密码至少需要 4 位字符' };
        setSyncBusy(true);
        try {
          const activeRelays = getEnabledRelays(settingsRef.current);
          let bestRemote: EncryptedVaultEnvelope | null = null;
          let bestSource: 'relay' | 'gdrive' | 'mirror' = 'relay';

          if (activeRelays.length > 0) {
            const fetched = await fetchVaultFromRelays(activeRelays);
            setSyncRelayResults(fetched.results);
            if (fetched.best) {
              bestRemote = fetched.best;
              bestSource = 'relay';
            }
          }
          if (gdriveStatus.connected && window.wangcontrol?.gdriveDownloadVault) {
            const gd = await window.wangcontrol.gdriveDownloadVault();
            if (gd.ok && gd.exists && gd.content) {
              try {
                const env = parseEncryptedVaultEnvelope(gd.content);
                if (!bestRemote || env.rev > bestRemote.rev) {
                  bestRemote = env;
                  bestSource = 'gdrive';
                }
              } catch {
                // ignore
              }
            }
          }

          if (bestRemote && strategy === 'auto') {
            // Verify passphrase can decrypt remote before asking how to merge/pull
            await decryptVault(bestRemote, pass);
            const remoteInfo: VaultProbeRemoteInfo = {
              source: bestSource,
              rev: bestRemote.rev,
              updatedAt: bestRemote.updated_at,
              updatedBy: bestRemote.updated_by || '另一台设备',
              summary: bestRemote.summary,
            };
            return { ok: true, needsChoice: true, remote: remoteInfo };
          }

          await window.wangcontrol?.vaultSecretSet?.('sync_passphrase', pass);
          syncPassphraseRef.current = pass;
          setSyncUnlocked(true);
          updateSyncMeta({ enabled: true });

          if (bestRemote && (strategy === 'pull' || strategy === 'merge')) {
            const remotePayload = await decryptVault(bestRemote, pass);
            const localPayload = collectLocalVaultPayload(
              settingsRef.current,
              deviceSecretsRef.current,
              manualDevicesRef.current,
              directEndpointsRef.current,
              syncMetaRef.current
            );
            const finalPayload = strategy === 'pull' ? remotePayload : mergeVaultPayloads(localPayload, remotePayload);
            applyPayloadLocally(finalPayload, bestRemote.rev, bestRemote.updated_by);
            if (strategy === 'merge') {
              const pushRes = await pushCurrentVaultEverywhere({ passphrase: pass, force: true });
              return { ok: pushRes.ok, message: pushRes.message || '已智能合并并开启自动同步', error: pushRes.error };
            }
            return { ok: true, message: `已从云端恢复 rev #${bestRemote.rev} 并开启自动同步` };
          }

          const pushRes = await pushCurrentVaultEverywhere({ passphrase: pass, force: strategy === 'push' });
          return { ok: pushRes.ok, message: pushRes.message || '已开启端到端加密自动同步', error: pushRes.error };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
      changePassphrase: async (newPassphrase) => {
        const pass = newPassphrase.trim();
        if (pass.length < 4) return { ok: false, error: '新同步主密码至少需要 4 位字符' };
        setSyncBusy(true);
        try {
          await window.wangcontrol?.vaultSecretSet?.('sync_passphrase', pass);
          syncPassphraseRef.current = pass;
          setSyncUnlocked(true);
          const res = await pushCurrentVaultEverywhere({ passphrase: pass, force: true });
          return res.ok
            ? { ok: true, message: `同步主密码已更新并重新加密推送（${res.message || ''}）` }
            : { ok: false, error: res.error };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
      lockSync: async (disableAuto = false) => {
        await window.wangcontrol?.vaultSecretDel?.('sync_passphrase');
        syncPassphraseRef.current = '';
        setSyncUnlocked(false);
        if (disableAuto) {
          updateSyncMeta({ enabled: false });
        }
      },
      updateMeta: updateSyncMeta,
      syncNow: async () => {
        if (!syncPassphraseRef.current) return { ok: false, error: '请先输入同步主密码解锁' };
        setSyncBusy(true);
        try {
          const pullRes = await pullAndMergeFromCloud();
          if (!pullRes.ok) return { ok: false, error: pullRes.error };
          if (pullRes.updated) {
            return { ok: true, message: pullRes.message };
          }
          const pushRes = await pushCurrentVaultEverywhere();
          return pushRes;
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
      exportVaultFile: async (overridePassphrase) => {
        const pass = (overridePassphrase || syncPassphraseRef.current).trim();
        if (pass.length < 4) return { ok: false, error: '请先输入至少 4 位加密密码' };
        if (!window.wangcontrol?.vaultExportFile) return { ok: false, error: '当前环境不支持导出文件' };
        setSyncBusy(true);
        try {
          const meta = syncMetaRef.current;
          const payload = collectLocalVaultPayload(
            settingsRef.current,
            deviceSecretsRef.current,
            manualDevicesRef.current,
            directEndpointsRef.current,
            meta
          );
          const env = await encryptVault(payload, pass, {
            rev: Math.max(1, meta.lastRev || 1),
            updatedBy: meta.clientLabel,
            deviceId: meta.clientDeviceId,
          });
          const res = await window.wangcontrol.vaultExportFile(
            `wangcontrol-backup-${new Date().toISOString().slice(0, 10)}.wangvault`,
            JSON.stringify(env, null, 2)
          );
          if (res.canceled) return { ok: false, canceled: true };
          if (!res.ok) return { ok: false, error: res.error || '导出失败' };
          return { ok: true, message: `已导出加密备份：${res.filePath}` };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
      importVaultFile: async (passphrase, mode, rawContent) => {
        const pass = passphrase.trim();
        if (!pass) return { ok: false, error: '请输入该备份文件的解密密码' };
        setSyncBusy(true);
        try {
          let content = rawContent;
          if (!content) {
            if (!window.wangcontrol?.vaultImportFile) return { ok: false, error: '当前环境不支持导入文件' };
            const picked = await window.wangcontrol.vaultImportFile();
            if (picked.canceled) return { ok: false, canceled: true };
            if (!picked.ok || !picked.content) return { ok: false, error: picked.error || '读取文件失败' };
            content = picked.content;
          }
          const env = parseEncryptedVaultEnvelope(content);
          const incoming = await decryptVault(env, pass);
          const local = collectLocalVaultPayload(
            settingsRef.current,
            deviceSecretsRef.current,
            manualDevicesRef.current,
            directEndpointsRef.current,
            syncMetaRef.current
          );
          const finalPayload = mode === 'replace' ? incoming : mergeVaultPayloads(local, incoming);
          applyPayloadLocally(finalPayload, Math.max(syncMetaRef.current.lastRev || 0, env.rev), env.updated_by);
          if (syncMetaRef.current.enabled && syncPassphraseRef.current) {
            void pushCurrentVaultEverywhere({ silent: true, force: true });
          }
          return {
            ok: true,
            message: `已${mode === 'replace' ? '完整恢复' : '智能合并'}加密备份（${finalPayload.relays.length} 台中转 · ${Object.keys(finalPayload.device_secrets).length} 条主机密钥）`,
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
      pickMirrorDir: async () => {
        if (!window.wangcontrol?.vaultPickMirrorDir) return { ok: false };
        const res = await window.wangcontrol.vaultPickMirrorDir();
        if (res.ok && res.dirPath) {
          updateSyncMeta({ mirrorDir: res.dirPath, autoMirrorDir: true });
          return { ok: true, dirPath: res.dirPath };
        }
        return { ok: false };
      },
      backupToMirrorNow: async (overridePassphrase) => {
        const pass = (overridePassphrase || syncPassphraseRef.current).trim();
        const dir = syncMetaRef.current.mirrorDir;
        if (!dir) return { ok: false, error: '请先选择本地云盘目录' };
        if (pass.length < 4) return { ok: false, error: '请先解锁同步主密码或输入至少 4 位加密密码' };
        if (!window.wangcontrol?.vaultWriteMirror) return { ok: false, error: '不支持写入本地目录' };
        setSyncBusy(true);
        try {
          const meta = syncMetaRef.current;
          const payload = collectLocalVaultPayload(
            settingsRef.current,
            deviceSecretsRef.current,
            manualDevicesRef.current,
            directEndpointsRef.current,
            meta
          );
          const env = await encryptVault(payload, pass, {
            rev: Math.max(1, meta.lastRev || 1),
            updatedBy: meta.clientLabel,
            deviceId: meta.clientDeviceId,
          });
          const res = await window.wangcontrol.vaultWriteMirror(dir, JSON.stringify(env, null, 2));
          if (!res.ok) return { ok: false, error: res.error || '写入失败' };
          return { ok: true, message: `已加密镜像到：${res.filePath}` };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
      restoreFromMirror: async (passphrase, mode) => {
        const dir = syncMetaRef.current.mirrorDir;
        if (!dir) return { ok: false, error: '请先选择本地云盘目录' };
        if (!window.wangcontrol?.vaultReadMirror) return { ok: false, error: '不支持读取本地目录' };
        const res = await window.wangcontrol.vaultReadMirror(dir);
        if (!res.ok) return { ok: false, error: res.error || '读取失败' };
        if (!res.exists || !res.content) return { ok: false, error: '该目录中尚未找到 wangcontrol-vault.wangvault 备份文件' };
        return vaultSyncApi.importVaultFile(passphrase, mode, res.content);
      },
      connectGDrive: async (clientId, clientSecret) => {
        if (!window.wangcontrol?.gdriveAuth) return { ok: false, error: '当前环境不支持 Google 云盘授权' };
        setSyncBusy(true);
        try {
          updateSyncMeta({
            gdriveClientId: clientId.trim(),
            gdriveClientSecret: (clientSecret || '').trim(),
          });
          const res = await window.wangcontrol.gdriveAuth({
            clientId: clientId.trim(),
            clientSecret: (clientSecret || '').trim() || undefined,
          });
          if (res.ok) {
            setGdriveStatus({ connected: true, email: res.email || '' });
            updateSyncMeta({ gdriveEmail: res.email || '', autoGDrive: true });
          }
          return res;
        } finally {
          setSyncBusy(false);
        }
      },
      disconnectGDrive: async () => {
        await window.wangcontrol?.gdriveDisconnect?.();
        setGdriveStatus({ connected: false, email: '' });
        updateSyncMeta({ gdriveEmail: '', autoGDrive: false });
      },
      backupToGDriveNow: async (overridePassphrase) => {
        const pass = (overridePassphrase || syncPassphraseRef.current).trim();
        if (pass.length < 4) return { ok: false, error: '请先解锁同步主密码或输入至少 4 位加密密码' };
        if (!window.wangcontrol?.gdriveUploadVault) return { ok: false, error: '当前环境不支持 Google 云盘上传' };
        setSyncBusy(true);
        try {
          const meta = syncMetaRef.current;
          const payload = collectLocalVaultPayload(
            settingsRef.current,
            deviceSecretsRef.current,
            manualDevicesRef.current,
            directEndpointsRef.current,
            meta
          );
          const env = await encryptVault(payload, pass, {
            rev: Math.max(1, meta.lastRev || 1),
            updatedBy: meta.clientLabel,
            deviceId: meta.clientDeviceId,
          });
          const res = await window.wangcontrol.gdriveUploadVault(JSON.stringify(env, null, 2));
          if (!res.ok) return { ok: false, error: res.error || '上传 Google 云盘失败' };
          updateSyncMeta({ lastSyncAt: Date.now() });
          return { ok: true, message: `已将加密配置库 rev #${env.rev} 备份至 Google 云盘` };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
      restoreFromGDrive: async (passphrase, mode) => {
        const pass = passphrase.trim();
        if (!pass) return { ok: false, error: '请输入同步主密码以解密 Google 云盘备份' };
        if (!window.wangcontrol?.gdriveDownloadVault) return { ok: false, error: '当前环境不支持 Google 云盘下载' };
        setSyncBusy(true);
        try {
          const dl = await window.wangcontrol.gdriveDownloadVault();
          if (!dl.ok) return { ok: false, error: dl.error || '读取 Google 云盘失败' };
          if (!dl.exists || !dl.content) return { ok: false, error: 'Google 云盘中尚未找到 wangcontrol-vault.wangvault 备份文件' };
          const env = parseEncryptedVaultEnvelope(dl.content);
          const incoming = await decryptVault(env, pass);
          const local = collectLocalVaultPayload(
            settingsRef.current,
            deviceSecretsRef.current,
            manualDevicesRef.current,
            directEndpointsRef.current,
            syncMetaRef.current
          );
          const finalPayload = mode === 'replace' ? incoming : mergeVaultPayloads(local, incoming);
          applyPayloadLocally(finalPayload, Math.max(syncMetaRef.current.lastRev || 0, env.rev), env.updated_by);
          // Also unlock sync with this passphrase so subsequent edits sync automatically
          await window.wangcontrol?.vaultSecretSet?.('sync_passphrase', pass);
          syncPassphraseRef.current = pass;
          setSyncUnlocked(true);
          updateSyncMeta({ enabled: true });
          return {
            ok: true,
            message: `已从 Google 云盘${mode === 'replace' ? '完整恢复' : '智能合并'} rev #${env.rev}（${finalPayload.relays.length} 台中转 · ${Object.keys(finalPayload.device_secrets).length} 条密钥）`,
          };
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        } finally {
          setSyncBusy(false);
        }
      },
    }),
    [
      syncMeta,
      syncUnlocked,
      syncBusy,
      syncRelayResults,
      gdriveStatus,
      updateSyncMeta,
      applyPayloadLocally,
      pushCurrentVaultEverywhere,
      pullAndMergeFromCloud,
    ]
  );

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
      },
      (notice) => handleVaultNoticeRef.current(notice)
    );
    relayPoolRef.current = pool;
    pool.start();
    return () => {
      if (relayPoolRef.current === pool) relayPoolRef.current = null;
      pool.stop();
    };
  }, [enabledRelaysKey]);

  // Propagate relay scope / hostDeviceId / name metadata changes into the live pool without
  // tearing down WebSocket connections, so scoped Relay VPS hosts stay under "中转 VPS".
  useEffect(() => {
    relayPoolRef.current?.updateEntriesMetadata(enabledRelays);
  }, [enabledRelays]);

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
    return Array.from(byId.values())
      .filter((d) => d.source === 'manual' || !isDeviceHidden(hiddenDevices[d.id]))
      .map((d) => {
        const lanTel = lanTelemetryById[d.id];
        const mergedTel = pickTelemetry(d.telemetry, lanTel);
        return mergedTel !== d.telemetry ? { ...d, telemetry: mergedTel } : d;
      });
  }, [relayDevices, lanDevices, manualDevices, lanTelemetryById, hiddenDevices]);

  // If a host that was previously removed via remote uninstall is freshly reinstalled on the same
  // device_id and comes back online (> 15s after uninstall), automatically restore it to the sidebar!
  useEffect(() => {
    const now = Date.now();
    const toRestore: Array<{ id: string; name: string }> = [];
    for (const d of [...relayDevices, ...lanDevices]) {
      if (!d.online) continue;
      const rec = hiddenDevices[d.id];
      if (rec && isDeviceHidden(rec) && rec.reason === 'uninstalled' && now - rec.hidden_at > 15_000) {
        if (!toRestore.some((x) => x.id === d.id)) {
          toRestore.push({ id: d.id, name: d.name || rec.name || d.id });
        }
      }
    }
    if (toRestore.length === 0) return;
    setHiddenDevices((prev) => {
      const next = { ...prev };
      for (const item of toRestore) {
        if (next[item.id]) {
          next[item.id] = { ...next[item.id], name: item.name, restored_at: now };
        }
      }
      saveHiddenDevices(next);
      return next;
    });
    scheduleVaultAutoPushRef.current();
    showScanHint(
      `检测到「${toRestore.map((x) => x.name).join('、')}」已重新上线，已自动恢复显示`,
      4200
    );
  }, [relayDevices, lanDevices, hiddenDevices, showScanHint]);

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
          os: d.os,
          group: d.group,
          online: Boolean(d.online),
          connected: connectedDeviceIds.includes(d.id),
          hasKey: Boolean(deviceSecrets[d.id] || d.access_secret),
          isRelayHost: Boolean(d.is_relay_host || d.self_relay_url),
          selfRelayUrl: d.self_relay_url || '',
          publicIp: d.public_ip || '',
          hasDirectPort: Boolean(
            directEndpoints[d.id] ||
              ((d.lan_port || 0) > 0 && ((d.public_ip || '').trim() || (d.ipv6s || []).some(Boolean)))
          ),
          mountedCount: (d.relay_endpoints || []).length,
          mountedNames: (d.relay_endpoints || []).map((r) => r.name || r.url),
          mountedUrls: (d.relay_endpoints || []).map((r) => normalizeRelayKey(r.url)).filter(Boolean),
        })),
    [allDevices, connectedDeviceIds, deviceSecrets, directEndpoints]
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
      targetIds?: string[],
      opts?: {
        includeHeadless?: boolean;
        onProgress?: (done: number, total: number, currentName: string) => void;
      }
    ): Promise<{ succeeded: string[]; failed: Array<{ name: string; error: string }>; warnings?: string[] }> => {
      const includeHeadless = Boolean(opts?.includeHeadless);
      let ids: string[];
      if (targetIds && targetIds.length > 0) {
        ids = Array.from(new Set(targetIds));
      } else if (includeHeadless) {
        const idSet = new Set<string>(remoteSyncRelaysMapRef.current.keys());
        for (const d of allDevices) {
          if (d.source === 'manual' || !d.online) continue;
          if (deviceSecrets[d.id] || d.access_secret) {
            idSet.add(d.id);
          }
        }
        ids = Array.from(idSet);
      } else {
        ids = Array.from(remoteSyncRelaysMapRef.current.keys());
      }

      // Build union of current + incoming enabled relays so headless dial can still reach hosts
      // currently mounted on a relay that is about to be removed.
      const dialRelayMap = new Map<string, { url: string; secret: string; name?: string }>();
      for (const r of [...enabledRelays, ...relays]) {
        if (!r.enabled || !r.url.trim()) continue;
        const k = normalizeRelayKey(r.url);
        if (!k) continue;
        dialRelayMap.set(k, { url: r.url.trim(), secret: r.secret, name: r.name });
      }
      const dialRelays = Array.from(dialRelayMap.values());

      const succeeded: string[] = [];
      const failed: Array<{ name: string; error: string }> = [];
      const warnings: string[] = [];
      let completedCount = 0;

      const syncOne = async (id: string) => {
        const devMatch = allDevices.find((d) => d.id === id);
        const devName =
          devMatch?.name ||
          tabs.find((t) => t.device.id === id)?.device.name ||
          id;

        const allowedRelays = getRelaysForDevice(relays, id);
        const selfEntry = devMatch ? findSelfRelayEntry(relays, devMatch) : undefined;
        const selfKey = devMatch?.self_relay_url
          ? normalizeRelayKey(devMatch.self_relay_url)
          : selfEntry?.url.trim()
          ? normalizeRelayKey(selfEntry.url)
          : '';
        const { keepLoopback, blockedBySafetyGuard } = devMatch
          ? computeKeepLoopbackForHost(relays, devMatch, Boolean(directEndpoints[id]))
          : { keepLoopback: true, blockedBySafetyGuard: false };

        const mountedKeys = new Set(
          (devMatch?.relay_endpoints || []).map((ep) => normalizeRelayKey(ep.url)).filter(Boolean)
        );
        const mountedSelf = Boolean(selfKey && mountedKeys.has(selfKey));

        // When keepLoopback is true AND the relay host is ALREADY mounted on its own local 127.0.0.1
        // loopback, omit its public self URL so we don't duplicate a second connection.
        // When keepLoopback is false, also omit selfKey so it actually disconnects from its own relay.
        // When keepLoopback is true AND NOT currently mounted on selfKey (re-enabling after removal),
        // INCLUDE selfKey so the agent re-registers onto its own relay cleanly!
        const perHostPayload = allowedRelays
          .map((r) => ({ url: r.url.trim(), secret: r.secret }))
          .filter((r) => {
            if (!selfKey) return true;
            const k = normalizeRelayKey(r.url);
            if (k !== selfKey) return true;
            if (!keepLoopback) return false;
            return !mountedSelf;
          });

        const effectiveHasRelay = perHostPayload.length > 0 || Boolean(selfKey && keepLoopback && mountedSelf);
        const hasLan = Boolean((devMatch?.lan_ips || []).some((ip) => ip && !ip.startsWith('127.')));
        const hasDirect = Boolean(
          directEndpoints[id] ||
            ((devMatch?.lan_port || 0) > 0 &&
              ((devMatch?.public_ip || '').trim() || (devMatch?.ipv6s || []).some(Boolean)))
        );
        if (!effectiveHasRelay && !hasLan && !hasDirect) {
          failed.push({ name: devName, error: '安全保护：至少保留 1 台中转或公网直连，避免主机失联' });
          completedCount += 1;
          opts?.onProgress?.(completedCount, ids.length, devName);
          return;
        }

        const fn = remoteSyncRelaysMapRef.current.get(id);
        let ok = false;
        let errMsg = '';
        if (fn) {
          try {
            const res = await fn(perHostPayload, keepLoopback);
            ok = res.ok;
            errMsg = res.error || '同步失败';
          } catch (e) {
            errMsg = e instanceof Error ? e.message : String(e);
          }
        } else if (includeHeadless && devMatch) {
          const sec = deviceSecrets[id] || devMatch.access_secret || '';
          if (!sec) {
            errMsg = '尚未保存访问密钥';
          } else {
            const res = await runHeadlessRelaySync({
              device: devMatch,
              accessSecret: sec,
              dialRelayUrl: settings.relayUrl,
              dialRelaySecret: settings.relaySecret,
              dialRelays,
              directEndpoint: directEndpoints[id] || undefined,
              relayLatencyByUrl,
              targetRelays: perHostPayload,
              keepLoopback,
            });
            ok = res.ok;
            errMsg = res.error || '后台同步失败';
          }
        } else {
          errMsg = '主机未连接';
        }

        if (ok) {
          succeeded.push(devName);
          if (blockedBySafetyGuard) {
            warnings.push(`「${devName}」无其他可用线路，已自动保留本机中转防失联`);
          }
          // Purge removed relays after giving the agent ~350ms to stop its old relay loop,
          // so offline ghost entries disappear immediately for both local & shared clients!
          const expectedKeySet = new Set(perHostPayload.map((r) => normalizeRelayKey(r.url)));
          if (keepLoopback && selfKey && mountedSelf) {
            expectedKeySet.add(selfKey);
          }
          const removedRelays = dialRelays.filter((r) => {
            const k = normalizeRelayKey(r.url);
            if (!k || expectedKeySet.has(k)) return false;
            return mountedKeys.has(k) || (selfKey === k && !keepLoopback);
          });
          if (removedRelays.length > 0) {
            await new Promise((resolve) => window.setTimeout(resolve, 350));
            await purgeDeviceFromRelays(id, removedRelays);
          }
        } else {
          failed.push({ name: devName, error: errMsg });
        }

        completedCount += 1;
        opts?.onProgress?.(completedCount, ids.length, devName);
      };

      const concurrency = includeHeadless ? 4 : Math.max(1, ids.length);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(concurrency, ids.length) }, async () => {
        while (cursor < ids.length) {
          const idx = cursor;
          cursor += 1;
          await syncOne(ids[idx]);
        }
      });
      await Promise.all(workers);

      if (succeeded.length > 0) {
        window.setTimeout(() => {
          relayPoolRef.current?.probeNow();
          void scanLan(true);
        }, 900);
      }

      return { succeeded, failed, warnings: warnings.length > 0 ? warnings : undefined };
    },
    [
      allDevices,
      deviceSecrets,
      directEndpoints,
      enabledRelays,
      relayLatencyByUrl,
      scanLan,
      settings.relaySecret,
      settings.relayUrl,
      tabs,
    ]
  );

  const handleSyncRelaysToSingleDevice = useCallback(
    async (device: DeviceInfo) => {
      if (enabledRelays.length === 0) {
        showScanHint('尚未启用任何中转 VPS，请先点「配置」添加中转', 4000);
        return;
      }
      const allowedCount = getRelaysForDevice(enabledRelays, device.id).length;
      showScanHint(`正在将 ${allowedCount} 台已分配中转推送至「${device.name}」...`, 0);
      const { succeeded, failed, warnings } = await handleSyncRelaysToHosts(enabledRelays, [device.id], {
        includeHeadless: true,
      });
      if (succeeded.length > 0) {
        const warnText = warnings && warnings.length > 0 ? `（${warnings[0]}）` : '（热加载即时生效）';
        showScanHint(`已同步 ${allowedCount} 台中转至「${device.name}」${warnText}`, 4800);
      } else {
        showScanHint(`同步中转至「${device.name}」失败：${failed[0]?.error || '未知错误'}`, 6000);
      }
    },
    [enabledRelays, handleSyncRelaysToHosts, showScanHint]
  );

  const handleConfigureRelayScope = useCallback(
    (device: DeviceInfo) => {
      const list = resolveRelayList(settings.relays, settings.relayUrl, settings.relaySecret);
      const match = findSelfRelayEntry(list, device);
      setSettingsInitialRelayId(match?.id || null);
      setSettingsModalTab('relay');
    },
    [settings.relays, settings.relayUrl, settings.relaySecret]
  );

  const handleInspectRelayEnv = useCallback(
    async (device: DeviceInfo, signal?: AbortSignal): Promise<RelayEnvInspectOutcome> => {
      const liveFn = remoteInspectRelayEnvMapRef.current.get(device.id);
      if (liveFn) {
        return liveFn();
      }
      const sec = deviceSecrets[device.id] || device.access_secret || settings.defaultAccessSecret || '';
      if (!sec) {
        return { ok: false, error: '尚未保存此主机访问密钥' };
      }
      return runHeadlessInspectRelayEnv({
        device,
        accessSecret: sec,
        relayUrl: settings.relayUrl,
        relaySecret: settings.relaySecret,
        relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
        directEndpoint: directEndpoints[device.id],
        signal,
      });
    },
    [deviceSecrets, directEndpoints, enabledRelays, settings.defaultAccessSecret, settings.relayUrl, settings.relaySecret]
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
        const sec = deviceSecrets[device.id] || device.access_secret || settings.defaultAccessSecret || '';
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
          directEndpoint: directEndpoints[device.id],
          githubRepo: repo,
          githubToken: token,
        });
      }

      if (!res.ok) return res;

      const latestSettings = settingsRef.current;
      const curRelays = latestSettings.relays || [];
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
            hostDeviceId: device.id,
          };
        } else {
          nextRelays.push({
            id: `relay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            name: device.name || '中转 VPS',
            url: res.relayUrl,
            secret: res.relaySecret || opts.relaySecret || '',
            enabled: true,
            hostDeviceId: device.id,
          });
        }
        saveSettings({ ...latestSettings, relays: nextRelays });
        setRelayDevices((prev) =>
          prev.map((d) =>
            d.id === device.id ? { ...d, is_relay_host: true, self_relay_url: newKey } : d
          )
        );
        showScanHint(`「${device.name}」已升级为中转 VPS 并自动加入中转列表`, 5000);
      } else if (opts.action === 'demote') {
        const nextRelays = curRelays.filter((r) => {
          if (r.hostDeviceId && r.hostDeviceId === device.id) return false;
          if (selfKey && normalizeRelayKey(r.url) === selfKey) return false;
          return true;
        });
        if (nextRelays.length !== curRelays.length) {
          saveSettings({ ...latestSettings, relays: nextRelays });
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
    [settings, enabledRelays, deviceSecrets, directEndpoints, handleSyncRelaysToHosts, showScanHint]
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
    scheduleVaultAutoPushRef.current();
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

  const handleDisconnectDevice = useCallback((deviceId: string) => {
    setTabs((prev) => {
      const next = prev.filter((t) => t.device.id !== deviceId);
      setActiveTabId((cur) => {
        if (cur && next.some((t) => t.tabId === cur)) return cur;
        return next.length > 0 ? next[next.length - 1].tabId : null;
      });
      return next;
    });
  }, []);

  const handleHideDevice = useCallback(
    (device: DeviceInfo, opts: { clearSecrets: boolean }) => {
      setHiddenDevices((prev) => {
        const next: Record<string, HiddenDeviceRecord> = {
          ...prev,
          [device.id]: {
            name: device.name,
            os: device.os,
            hidden_at: Date.now(),
            reason: 'hidden',
          },
        };
        saveHiddenDevices(next);
        return next;
      });
      handleDisconnectDevice(device.id);
      if (opts.clearSecrets) {
        clearDeviceLocalMetadata(device.id);
      }
      scheduleVaultAutoPushRef.current();
      showScanHint(`已从列表隐藏「${device.name}」（可在偏好设置 → 安全与操控恢复）`, 4200);
    },
    [handleDisconnectDevice, clearDeviceLocalMetadata, showScanHint]
  );

  // Live online device IDs (before hidden-device filtering) so Settings can distinguish
  // genuinely hidden live hosts ("仍在线") from stale/uninstalled ghosts ("已离线").
  const liveOnlineDeviceIds = useMemo(() => {
    const ids = new Set<string>();
    for (const d of [...relayDevices, ...lanDevices]) {
      if (d.online) ids.add(d.id);
    }
    return Array.from(ids);
  }, [relayDevices, lanDevices]);

  // Auto-expire stale remote-uninstall entries once they have stayed offline for > 10 minutes
  // so old uninstalled hosts never accumulate forever inside "已隐藏的主机".
  useEffect(() => {
    const EXPIRE_MS = 10 * 60 * 1000;
    const now = Date.now();
    const onlineSet = new Set(liveOnlineDeviceIds);
    const expiredIds: string[] = [];
    let nextDueMs = Infinity;
    for (const [devId, rec] of Object.entries(hiddenDevices)) {
      if (!isDeviceHidden(rec) || rec.reason !== 'uninstalled' || onlineSet.has(devId)) {
        continue;
      }
      const elapsed = now - (rec.hidden_at || 0);
      if (elapsed >= EXPIRE_MS) {
        expiredIds.push(devId);
      } else {
        nextDueMs = Math.min(nextDueMs, EXPIRE_MS - elapsed + 1000);
      }
    }
    if (expiredIds.length > 0) {
      setHiddenDevices((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const id of expiredIds) {
          const cur = next[id];
          if (cur && isDeviceHidden(cur)) {
            next[id] = { ...cur, restored_at: now, purged_at: now };
            changed = true;
          }
        }
        if (!changed) return prev;
        saveHiddenDevices(next);
        return next;
      });
      scheduleVaultAutoPushRef.current();
      return;
    }
    if (Number.isFinite(nextDueMs)) {
      const timer = window.setTimeout(() => {
        const ts = Date.now();
        setHiddenDevices((prev) => {
          const next = { ...prev };
          let changed = false;
          for (const [devId, cur] of Object.entries(prev)) {
            if (
              isDeviceHidden(cur) &&
              cur.reason === 'uninstalled' &&
              !onlineSet.has(devId) &&
              ts - (cur.hidden_at || 0) >= EXPIRE_MS
            ) {
              next[devId] = { ...cur, restored_at: ts, purged_at: ts };
              changed = true;
            }
          }
          if (!changed) return prev;
          saveHiddenDevices(next);
          return next;
        });
        scheduleVaultAutoPushRef.current();
      }, Math.max(1000, nextDueMs));
      return () => window.clearTimeout(timer);
    }
  }, [hiddenDevices, liveOnlineDeviceIds]);

  const handleDeleteHiddenDevices = useCallback(
    (deviceIds: string[]) => {
      const uniqueIds = Array.from(new Set(deviceIds.filter(Boolean)));
      if (uniqueIds.length === 0) return;
      const targets = uniqueIds.filter((id) => isDeviceHidden(hiddenDevices[id]));
      if (targets.length === 0) return;
      const now = Date.now();
      const onlineSet = new Set(liveOnlineDeviceIds);
      const removedNames = targets.map((id) => hiddenDevices[id]?.name || id);
      const targetSet = new Set(targets);

      setHiddenDevices((prev) => {
        const next: Record<string, HiddenDeviceRecord> = { ...prev };
        let changed = false;
        for (const id of targetSet) {
          const existing = next[id];
          if (!existing || !isDeviceHidden(existing)) continue;
          // Write both restored_at and purged_at tombstones so newer AND older (< v1.6.6)
          // synced clients drop these entries cleanly without resurrecting on Vault merge.
          next[id] = {
            ...existing,
            restored_at: now,
            purged_at: now,
          };
          changed = true;
        }
        if (!changed) return prev;
        saveHiddenDevices(next);
        return next;
      });

      const relayRefs = enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name }));
      for (const id of targets) {
        if (!onlineSet.has(id)) {
          setRelayDevices((prev) => prev.filter((d) => d.id !== id));
          setLanDevices((prev) => prev.filter((d) => d.id !== id));
          if (hiddenDevices[id]?.reason === 'uninstalled') {
            clearDeviceLocalMetadata(id);
          }
          if (relayRefs.length > 0) {
            void purgeDeviceFromRelays(id, relayRefs);
          }
        }
      }
      scheduleVaultAutoPushRef.current();
      showScanHint(
        removedNames.length === 1
          ? `已彻底清除记录「${removedNames[0]}」`
          : `已彻底清理 ${removedNames.length} 条已离线记录`,
        3200
      );
    },
    [liveOnlineDeviceIds, enabledRelays, hiddenDevices, clearDeviceLocalMetadata, showScanHint]
  );

  const handleRestoreHiddenDevice = useCallback(
    (deviceId: string) => {
      const recName = hiddenDevices[deviceId]?.name || deviceId;
      setHiddenDevices((prev) => {
        const existing = prev[deviceId];
        if (!existing) return prev;
        const next: Record<string, HiddenDeviceRecord> = {
          ...prev,
          [deviceId]: {
            ...existing,
            restored_at: Date.now(),
          },
        };
        saveHiddenDevices(next);
        return next;
      });
      scheduleVaultAutoPushRef.current();
      showScanHint(`已恢复显示「${recName}」`, 3200);
      void scanLan(true);
    },
    [hiddenDevices, showScanHint, scanLan]
  );

  const handleRemoteUninstallDevice = useCallback(
    async (device: DeviceInfo): Promise<AgentUninstallOutcome> => {
      const liveFn = remoteUninstallMapRef.current.get(device.id);
      let res: AgentUninstallOutcome;
      if (liveFn) {
        res = await liveFn();
      } else {
        const sec = deviceSecrets[device.id] || device.access_secret || '';
        if (!sec) {
          return { ok: false, error: '尚未保存此主机访问密钥，请先填写或保存访问密钥' };
        }
        res = await runHeadlessSelfUninstall({
          device,
          accessSecret: sec,
          relayUrl: settings.relayUrl,
          relaySecret: settings.relaySecret,
          relays: enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name })),
          directEndpoint: directEndpoints[device.id] || undefined,
          relayLatencyByUrl,
        });
      }

      if (res.ok) {
        handleDisconnectDevice(device.id);
        setRelayDevices((prev) => prev.filter((d) => d.id !== device.id));
        setLanDevices((prev) => prev.filter((d) => d.id !== device.id));
        // Also record as hidden (reason: 'uninstalled') so older relays (< v1.4.4) that keep offline
        // ghosts in RAM never resurrect it; if reinstalled later and seen online > 15s after uninstall,
        // it automatically unhides!
        setHiddenDevices((prev) => {
          const next: Record<string, HiddenDeviceRecord> = {
            ...prev,
            [device.id]: {
              name: device.name,
              os: device.os,
              hidden_at: Date.now(),
              reason: 'uninstalled',
            },
          };
          saveHiddenDevices(next);
          return next;
        });
        clearDeviceLocalMetadata(device.id);
        scheduleVaultAutoPushRef.current();
        void purgeDeviceFromRelays(
          device.id,
          enabledRelays.map((r) => ({ url: r.url, secret: r.secret, name: r.name }))
        );
        showScanHint(`已向「${device.name}」下发卸载指令并移出列表`, 4500);
      }
      return res;
    },
    [
      deviceSecrets,
      directEndpoints,
      enabledRelays,
      relayLatencyByUrl,
      settings.relayUrl,
      settings.relaySecret,
      handleDisconnectDevice,
      clearDeviceLocalMetadata,
      showScanHint,
    ]
  );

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
        onOpenSettings={(tab = 'security') => {
          setSettingsInitialRelayId(null);
          setSettingsModalTab(tab);
        }}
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
        onConfigureRelayScope={handleConfigureRelayScope}
        onSyncRelaysToDevice={(dev) => void handleSyncRelaysToSingleDevice(dev)}
        onOpenRDP={(dev) => void handleOpenRDP(dev)}
        onRemoveManual={removeManualDevice}
        onRequestRemoveDevice={(dev) => setRemoveTarget(dev)}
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
            onOpenVpsPanel={(dev) => setVpsPanelTarget(dev)}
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
              onOpenVpsPanel={(dev) => setVpsPanelTarget(dev)}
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
          initialExpandedRelayId={settingsInitialRelayId}
          latestReleaseVersion={latestReleaseVersion}
          onLatestVersionFound={(v) => setLatestReleaseVersion(v)}
          relayStatusById={relayStatusById}
          connectedHosts={connectedDeviceSummaries}
          hostRelayStatuses={hostRelayStatuses}
          hostUpgradeTargets={hostUpgradeTargets}
          onUpgradeHost={handleUpgradeSingleHost}
          onSyncRelaysToHosts={handleSyncRelaysToHosts}
          vaultSync={vaultSyncApi}
          hiddenDevices={hiddenDevices}
          liveOnlineDeviceIds={liveOnlineDeviceIds}
          onRestoreHiddenDevice={handleRestoreHiddenDevice}
          onDeleteHiddenDevices={handleDeleteHiddenDevices}
          onSave={saveSettings}
          onClose={() => {
            setSettingsModalTab(null);
            setSettingsInitialRelayId(null);
          }}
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

      {vpsPanelTarget && (
        <VpsProviderModal
          open={true}
          deviceId={vpsPanelTarget.id}
          hostLabel={vpsPanelTarget.name}
          onClose={() => setVpsPanelTarget(null)}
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

      {removeTarget && (() => {
        const liveTarget = allDevices.find((d) => d.id === removeTarget.id) || removeTarget;
        const matchedUpgradeInfo = hostUpgradeTargets.find((h) => h.id === liveTarget.id);
        const isRelayHost = Boolean(
          matchedUpgradeInfo?.isRelayHost || liveTarget.is_relay_host || liveTarget.self_relay_url
        );
        return (
          <RemoveHostModal
            device={liveTarget}
            isConnected={connectedDeviceIds.includes(liveTarget.id)}
            hasSavedKey={Boolean(deviceSecrets[liveTarget.id] || liveTarget.access_secret)}
            isRelayHost={isRelayHost}
            effectiveVersion={liveAgentVersions[liveTarget.id] || liveTarget.version}
            onHideOnly={(opts) => handleHideDevice(liveTarget, opts)}
            onRemoteUninstall={() => handleRemoteUninstallDevice(liveTarget)}
            onRemoveManual={() => removeManualDevice(liveTarget.id)}
            onOpenSecret={() => handleEditDeviceSecret(liveTarget)}
            onOpenUpdate={() => setSettingsModalTab('update')}
            onClose={() => setRemoveTarget(null)}
          />
        );
      })()}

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
            hasSavedKey={Boolean(
              deviceSecrets[liveTarget.id] || liveTarget.access_secret || settings.defaultAccessSecret
            )}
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
