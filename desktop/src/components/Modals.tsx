import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUp,
  ArrowUpCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  Keyboard,
  Laptop,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Send,
  Server,
  Shield,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import { AppSettings, ManualDevice, RelayEntry, UpdateCheckResult } from '../types';
import {
  AgentRenameOutcome,
  AgentUninstallOutcome,
  AgentUpgradeOutcome,
  RelayEnvInspectOutcome,
  RelayRoleSwitchOutcome,
} from '../lib/connection';
import { DetectedCert, DeviceInfo, RelayEnvInfo } from '../lib/protocol';
import { isUnraidDevice } from '../lib/regions';
import {
  computeKeepLoopbackForHost,
  findSelfRelayEntry,
  getDefaultNewHostRelays,
  getRelaysForDevice,
  normalizeRelayKey,
  RelayNodeStatus,
  resolveRelayList,
} from '../lib/relayClient';
import { isVersionOlder, normalizeVersion } from '../lib/version';
import { HiddenDeviceRecord, isDeviceHidden, VaultSyncApi } from '../lib/vault';
import { SyncSettingsPane } from './SyncSettingsPane';

export type SettingsTab = 'security' | 'relay' | 'sync' | 'update';

function generateRandomSecret(bytesLen = 8): string {
  const bytes = new Uint8Array(bytesLen);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function shellSafeArg(val: string): string {
  if (/^[a-zA-Z0-9._:/-]+$/.test(val)) return val;
  return `'${val.replace(/'/g, `'\\''`)}'`;
}

function describeRelayDeployTarget(rawUrl: string): { kind: 'empty' | 'domain' | 'ip'; text: string } {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) {
    return {
      kind: 'empty',
      text: '⚠ 如绑定了域名，请先填上方「中转地址」再点复制（才会带上域名）',
    };
  }
  try {
    const normalized = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
    const u = new URL(normalized);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const isIPv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    const isIPv6 = host.includes(':');
    if (host && !isIPv4 && !isIPv6) {
      return {
        kind: 'domain',
        text: `将携带域名 ${host}（自动检测证书，无证书则自动签发）`,
      };
    }
    if (host) {
      return {
        kind: 'ip',
        text: `将按 IP 直连端口模式部署（${host}${u.port ? `:${u.port}` : ':17880'}）`,
      };
    }
  } catch {
    // ignore
  }
  return {
    kind: 'empty',
    text: '⚠ 中转地址格式未识别，请填写如 wss://us1.yourdomain.com',
  };
}

function buildVpsDeployCommand(rawUrl: string, secret: string, repo: string): string {
  const cleanRepo = (repo || 'wwintj/wangcontrol').trim();
  const args: string[] = ['install-vps'];
  const trimmed = (rawUrl || '').trim();
  if (trimmed) {
    try {
      const normalized = /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `wss://${trimmed}`;
      const u = new URL(normalized);
      const host = u.hostname.replace(/^\[|\]$/g, '');
      const isIPv4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
      const isIPv6 = host.includes(':');
      const isTLS = u.protocol === 'wss:' || u.protocol === 'https:';
      if (host && !isIPv4 && !isIPv6) {
        args.push('--domain', shellSafeArg(host));
      }
      if (u.port) {
        if (isTLS && u.port !== '443') {
          args.push('--tls-port', shellSafeArg(u.port));
        } else if (!isTLS && u.port !== '17880') {
          args.push('--port', shellSafeArg(u.port));
        }
      }
    } catch {
      // ignore unparseable URL, still produce valid install-vps command
    }
  }
  const sec = (secret || '').trim();
  if (sec) {
    args.push('--relay-secret', shellSafeArg(sec));
  }
  return `curl -fsSL https://github.com/${cleanRepo}/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh ${args.join(' ')}`;
}

function buildNewAgentDeployCommand(
  relays: RelayEntry[],
  repo: string,
  opts?: { name?: string; accessSecret?: string; group?: string }
): string {
  const cleanRepo = (repo || 'wwintj/wangcontrol').trim();
  const active = relays.filter((r) => r.enabled && r.url.trim());
  const groupName = (opts?.group || 'Overseas VPS').trim() || 'Overseas VPS';
  // Public VPS defaults to direct-first TCP 17890 (E2EE mutual-auth, LAN UDP beacon disabled),
  // with mounted relays as automatic fallback & manual acceleration routes.
  const args: string[] = ['install-agent', '--no-beacon', '--group', shellSafeArg(groupName)];
  if (opts?.name && opts.name.trim()) {
    args.push('--name', shellSafeArg(opts.name.trim()));
  }
  if (opts?.accessSecret && opts.accessSecret.trim()) {
    args.push('--access-secret', shellSafeArg(opts.accessSecret.trim()));
  }
  if (active.length > 0) {
    args.push('--relay', shellSafeArg(active[0].url.trim()));
    const firstSec = active[0].secret.trim();
    if (firstSec) {
      args.push('--relay-secret', shellSafeArg(firstSec));
    }
    for (let i = 1; i < active.length; i++) {
      const pair = `${active[i].url.trim()}|${active[i].secret.trim()}`;
      args.push('--extra-relay', shellSafeArg(pair));
    }
  }
  return `curl -fsSL https://github.com/${cleanRepo}/releases/latest/download/wangcontrol-linux.sh -o /tmp/wc.sh && bash /tmp/wc.sh ${args.join(' ')}`;
}

function buildUnraidDeployCommand(
  relays: RelayEntry[],
  repo: string,
  opts?: { name?: string; accessSecret?: string; group?: string }
): string {
  const cleanRepo = (repo || 'wwintj/wangcontrol').trim();
  const active = relays.filter((r) => r.enabled && r.url.trim());
  const groupName = (opts?.group || 'Unraid').trim() || 'Unraid';
  const args: string[] = ['install', '--group', shellSafeArg(groupName)];
  if (opts?.name && opts.name.trim()) {
    args.push('--name', shellSafeArg(opts.name.trim()));
  }
  if (opts?.accessSecret && opts.accessSecret.trim()) {
    args.push('--access-secret', shellSafeArg(opts.accessSecret.trim()));
  }
  if (active.length > 0) {
    args.push('--relay', shellSafeArg(active[0].url.trim()));
    const firstSec = active[0].secret.trim();
    if (firstSec) {
      args.push('--relay-secret', shellSafeArg(firstSec));
    }
    for (let i = 1; i < active.length; i++) {
      const pair = `${active[i].url.trim()}|${active[i].secret.trim()}`;
      args.push('--extra-relay', shellSafeArg(pair));
    }
  }
  const rawUrl = `https://github.com/${cleanRepo}/releases/latest/download/wangcontrol-unraid.sh`;
  return `(curl -fsSL --max-time 20 ${rawUrl} -o /tmp/wc-unraid.sh || curl -fsSL --max-time 60 https://gh-proxy.com/${rawUrl} -o /tmp/wc-unraid.sh) && bash /tmp/wc-unraid.sh ${args.join(' ')}`;
}

function buildMacAgentDeployCommand(
  relays: RelayEntry[],
  repo: string,
  opts?: { name?: string; accessSecret?: string; group?: string; virtualDisplay?: string }
): string {
  const cleanRepo = (repo || 'wwintj/wangcontrol').trim();
  const active = relays.filter((r) => r.enabled && r.url.trim());
  const groupName = (opts?.group || 'Home LAN').trim() || 'Home LAN';
  const args: string[] = ['install', '--group', shellSafeArg(groupName)];
  if (opts?.name && opts.name.trim()) {
    args.push('--name', shellSafeArg(opts.name.trim()));
  }
  if (opts?.accessSecret && opts.accessSecret.trim()) {
    args.push('--access-secret', shellSafeArg(opts.accessSecret.trim()));
  }
  if (opts?.virtualDisplay && opts.virtualDisplay.trim()) {
    args.push('--virtual-display', shellSafeArg(opts.virtualDisplay.trim()));
  }
  if (active.length > 0) {
    args.push('--relay', shellSafeArg(active[0].url.trim()));
    const firstSec = active[0].secret.trim();
    if (firstSec) {
      args.push('--relay-secret', shellSafeArg(firstSec));
    }
    for (let i = 1; i < active.length; i++) {
      const pair = `${active[i].url.trim()}|${active[i].secret.trim()}`;
      args.push('--extra-relay', shellSafeArg(pair));
    }
  }
  const rawUrl = `https://github.com/${cleanRepo}/releases/latest/download/wangcontrol-mac-agent.sh`;
  return `(curl -fsSL --max-time 20 ${rawUrl} -o /tmp/wc-mac-agent.sh || curl -fsSL --max-time 60 https://gh-proxy.com/${rawUrl} -o /tmp/wc-mac-agent.sh) && bash /tmp/wc-mac-agent.sh ${args.join(' ')}`;
}

export interface HostRelayStatusSummary {
  id: string;
  name: string;
  os?: string;
  group?: string;
  online?: boolean;
  connected: boolean;
  hasKey?: boolean;
  isRelayHost?: boolean;
  selfRelayUrl?: string;
  publicIp?: string;
  hasDirectPort?: boolean;
  mountedCount: number;
  mountedNames: string[];
  mountedUrls?: string[];
}

export interface HostUpgradeTarget {
  id: string;
  name: string;
  os: string;
  version: string;
  online: boolean;
  connected: boolean;
  hasKey: boolean;
  isRelayHost?: boolean;
}

interface SettingsModalProps {
  settings: AppSettings;
  initialTab?: SettingsTab;
  initialExpandedRelayId?: string | null;
  latestReleaseVersion?: string;
  onLatestVersionFound?: (ver: string) => void;
  relayStatusById?: Record<string, RelayNodeStatus>;
  connectedHosts?: Array<{ id: string; name: string }>;
  hostRelayStatuses?: HostRelayStatusSummary[];
  hostUpgradeTargets?: HostUpgradeTarget[];
  onUpgradeHost?: (
    deviceId: string,
    onStage?: (stage: 'connecting' | 'upgrading') => void
  ) => Promise<AgentUpgradeOutcome>;
  onSyncRelaysToHosts?: (
    relays: RelayEntry[],
    targetIds?: string[],
    opts?: {
      includeHeadless?: boolean;
      onProgress?: (done: number, total: number, currentName: string) => void;
    }
  ) => Promise<{ succeeded: string[]; failed: Array<{ name: string; error: string }>; warnings?: string[] }>;
  vaultSync?: VaultSyncApi;
  hiddenDevices?: Record<string, HiddenDeviceRecord>;
  liveOnlineDeviceIds?: string[];
  onRestoreHiddenDevice?: (deviceId: string) => void;
  onDeleteHiddenDevices?: (deviceIds: string[]) => void;
  onSave: (next: AppSettings) => void;
  onClose: () => void;
}

function serializeRelaysForDiff(relays: RelayEntry[]): string {
  return JSON.stringify(
    relays
      .filter((r) => r.url.trim() || r.secret.trim() || r.name.trim())
      .map((r) => ({
        name: r.name.trim(),
        url: r.url.trim(),
        secret: r.secret,
        enabled: r.enabled,
        scopeMode: r.scopeMode === 'selected' ? 'selected' : 'all',
        allowedDeviceIds:
          r.scopeMode === 'selected'
            ? Array.from(new Set((r.allowedDeviceIds || []).filter(Boolean))).sort()
            : [],
      }))
  );
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  settings,
  initialTab = 'security',
  initialExpandedRelayId = null,
  latestReleaseVersion = '',
  onLatestVersionFound,
  relayStatusById = {},
  connectedHosts = [],
  hostRelayStatuses = [],
  hostUpgradeTargets = [],
  onUpgradeHost,
  onSyncRelaysToHosts,
  vaultSync,
  hiddenDevices = {},
  liveOnlineDeviceIds = [],
  onRestoreHiddenDevice,
  onDeleteHiddenDevices,
  onSave,
  onClose,
}) => {
  const initialRelays = resolveRelayList(settings.relays, settings.relayUrl, settings.relaySecret);
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab);
  const [form, setForm] = useState<AppSettings>({ ...settings, relays: initialRelays });
  const [appVersion, setAppVersion] = useState('1.2.0');
  const [showAccessSec, setShowAccessSec] = useState(false);
  const [shownRelaySecs, setShownRelaySecs] = useState<Record<string, boolean>>({});
  const [expandedRelayIds, setExpandedRelayIds] = useState<Record<string, boolean>>(() =>
    initialExpandedRelayId ? { [initialExpandedRelayId]: true } : {}
  );
  const [copiedRelayCmdId, setCopiedRelayCmdId] = useState<string | null>(null);
  const [copiedNewAgentCmd, setCopiedNewAgentCmd] = useState(false);
  const [copiedAccess, setCopiedAccess] = useState(false);
  const [syncingRelays, setSyncingRelays] = useState(false);
  const [syncProgress, setSyncProgress] = useState<{ done: number; total: number } | null>(null);
  const [syncJustSucceeded, setSyncJustSucceeded] = useState(false);
  const [relaySyncFeedback, setRelaySyncFeedback] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(
    null
  );
  const syncSuccessTimerRef = useRef<number | null>(null);
  const copiedAgentTimerRef = useRef<number | null>(null);

  const [updateMsg, setUpdateMsg] = useState('');
  const [updateMsgKind, setUpdateMsgKind] = useState<'info' | 'ok' | 'err'>('info');
  const [checking, setChecking] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [hostUpgradeStates, setHostUpgradeStates] = useState<
    Record<string, { phase: 'connecting' | 'upgrading' | 'restarting' | 'done' | 'error'; detail?: string }>
  >({});
  const [batchUpgrading, setBatchUpgrading] = useState(false);
  const [batchUpgradeFeedback, setBatchUpgradeFeedback] = useState<{
    kind: 'ok' | 'err' | 'info';
    text: string;
  } | null>(null);

  useEffect(() => {
    void window.wangcontrol?.getVersion?.().then((v) => {
      if (v) setAppVersion(v.replace(/^v/, ''));
    });
    return () => {
      if (syncSuccessTimerRef.current) window.clearTimeout(syncSuccessTimerRef.current);
      if (copiedAgentTimerRef.current) window.clearTimeout(copiedAgentTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!initialExpandedRelayId || activeTab !== 'relay') return;
    const raf = window.requestAnimationFrame(() => {
      const el = document.querySelector(`[data-relay-card-id="${CSS.escape(initialExpandedRelayId)}"]`);
      if (el instanceof HTMLElement) {
        el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    });
    return () => window.cancelAnimationFrame(raf);
  }, [initialExpandedRelayId, activeTab]);

  const formRelays = form.relays || [];
  const enabledRelayCount = formRelays.filter((r) => r.enabled && r.url.trim()).length;
  const defaultNewHostRelayCount = getDefaultNewHostRelays(formRelays).length;
  const scopedOnlyRelayCount = enabledRelayCount - defaultNewHostRelayCount;

  const connectedHostCount = connectedHosts.length;
  const headlessSyncableCount = hostRelayStatuses.filter((h) => !h.connected && h.online && h.hasKey).length;
  const missingKeyOnlineCount = hostRelayStatuses.filter((h) => !h.connected && h.online && !h.hasKey).length;
  const totalSyncableHosts = Math.max(
    connectedHostCount,
    hostRelayStatuses.filter((h) => h.connected || (h.online && h.hasKey)).length
  );

  const getHostExpectedRelayKeys = (h: HostRelayStatusSummary): Set<string> => {
    const expectedEntries = getRelaysForDevice(formRelays, h.id);
    const expectedKeys = new Set(expectedEntries.map((r) => normalizeRelayKey(r.url)).filter(Boolean));
    if (h.isRelayHost) {
      const selfEntry = findSelfRelayEntry(formRelays, {
        id: h.id,
        name: h.name,
        public_ip: h.publicIp,
        is_relay_host: h.isRelayHost,
        self_relay_url: h.selfRelayUrl,
      });
      const selfKey = h.selfRelayUrl
        ? normalizeRelayKey(h.selfRelayUrl)
        : selfEntry?.url.trim()
        ? normalizeRelayKey(selfEntry.url)
        : '';
      if (selfKey && selfEntry?.enabled) {
        const { keepLoopback } = computeKeepLoopbackForHost(
          formRelays,
          {
            id: h.id,
            name: h.name,
            public_ip: h.publicIp,
            lan_port: h.hasDirectPort ? 17890 : 0,
            is_relay_host: true,
            self_relay_url: selfKey,
          },
          Boolean(h.hasDirectPort)
        );
        if (keepLoopback) expectedKeys.add(selfKey);
      }
    }
    return expectedKeys;
  };

  const hasPendingSyncHosts =
    enabledRelayCount > 0 &&
    hostRelayStatuses.some((h) => {
      if (!h.connected && !(h.online && h.hasKey)) return false;
      const expectedKeys = getHostExpectedRelayKeys(h);
      const mountedSet = new Set((h.mountedUrls || []).filter(Boolean));
      const hasMissing = Array.from(expectedKeys).some((k) => !mountedSet.has(k));
      const hasExtra = Array.from(mountedSet).some((k) => !expectedKeys.has(k));
      return hasMissing || hasExtra;
    });

  const relaysDirty = serializeRelaysForDiff(formRelays) !== serializeRelaysForDiff(initialRelays);

  const isDirty =
    relaysDirty ||
    form.defaultAccessSecret !== settings.defaultAccessSecret ||
    form.macKeymapMode !== settings.macKeymapMode ||
    form.githubRepo !== settings.githubRepo ||
    form.githubToken !== settings.githubToken;

  const showFooterRelaySync =
    activeTab === 'relay' &&
    Boolean(onSyncRelaysToHosts) &&
    totalSyncableHosts > 0 &&
    (relaysDirty || hasPendingSyncHosts || syncingRelays || syncJustSucceeded);

  const addRelayEntry = () => {
    const nextIdx = formRelays.length + 1;
    const id = `relay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const entry: RelayEntry = {
      id,
      name: nextIdx === 1 ? '主中转 VPS' : `备用中转 #${nextIdx}`,
      url: '',
      secret: '',
      enabled: true,
    };
    setForm((prev) => ({ ...prev, relays: [...(prev.relays || []), entry] }));
    setExpandedRelayIds((prev) => ({ ...prev, [id]: true }));
  };

  const toggleRelayExpanded = (id: string) => {
    setExpandedRelayIds((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const updateRelayEntry = (id: string, patch: Partial<RelayEntry>) => {
    setForm((prev) => ({
      ...prev,
      relays: (prev.relays || []).map((r) => (r.id === id ? { ...r, ...patch } : r)),
    }));
  };

  const removeRelayEntry = (id: string) => {
    setForm((prev) => ({
      ...prev,
      relays: (prev.relays || []).filter((r) => r.id !== id),
    }));
  };

  const setRelayScopeMode = (id: string, mode: 'all' | 'selected') => {
    setForm((prev) => ({
      ...prev,
      relays: (prev.relays || []).map((r) => {
        if (r.id !== id) return r;
        if (mode === 'all') {
          const { scopeMode: _s, allowedDeviceIds: _a, ...rest } = r;
          return rest;
        }
        return {
          ...r,
          scopeMode: 'selected',
          allowedDeviceIds: Array.isArray(r.allowedDeviceIds) ? r.allowedDeviceIds : [],
        };
      }),
    }));
  };

  const toggleRelayAllowedDevice = (relayId: string, deviceId: string) => {
    setForm((prev) => ({
      ...prev,
      relays: (prev.relays || []).map((r) => {
        if (r.id !== relayId) return r;
        const cur = Array.isArray(r.allowedDeviceIds) ? r.allowedDeviceIds : [];
        const exists = cur.includes(deviceId);
        const nextIds = exists ? cur.filter((x) => x !== deviceId) : [...cur, deviceId];
        return {
          ...r,
          scopeMode: 'selected',
          allowedDeviceIds: nextIds,
        };
      }),
    }));
  };

  const setRelayAllowedDevices = (relayId: string, deviceIds: string[]) => {
    setForm((prev) => ({
      ...prev,
      relays: (prev.relays || []).map((r) =>
        r.id === relayId ? { ...r, scopeMode: 'selected', allowedDeviceIds: Array.from(new Set(deviceIds)) } : r
      ),
    }));
  };

  const buildCleanedForm = (): AppSettings => {
    const cleanedRelays = (form.relays || [])
      .filter((r) => r.url.trim() || r.secret.trim())
      .map((r, i) => {
        const cleanUrl = r.url.trim();
        const urlKey = cleanUrl ? normalizeRelayKey(cleanUrl) : '';
        const matchedSelfHost =
          urlKey && !r.hostDeviceId
            ? hostRelayStatuses.find(
                (h) => h.selfRelayUrl && normalizeRelayKey(h.selfRelayUrl) === urlKey
              )
            : undefined;
        const scopeMode: 'all' | 'selected' = r.scopeMode === 'selected' ? 'selected' : 'all';
        const allowedDeviceIds =
          scopeMode === 'selected'
            ? Array.from(new Set((r.allowedDeviceIds || []).filter(Boolean)))
            : undefined;
        const hostDeviceId = r.hostDeviceId || matchedSelfHost?.id || undefined;
        return {
          id: r.id,
          name: r.name.trim() || (i === 0 ? '主中转 VPS' : `备用中转 #${i + 1}`),
          url: cleanUrl,
          secret: r.secret,
          enabled: r.enabled,
          ...(scopeMode === 'selected' ? { scopeMode, allowedDeviceIds: allowedDeviceIds || [] } : {}),
          ...(hostDeviceId ? { hostDeviceId } : {}),
        };
      });
    const firstEnabled = cleanedRelays.find((r) => r.enabled && r.url);
    return {
      ...form,
      relays: cleanedRelays,
      relayUrl: firstEnabled ? firstEnabled.url : '',
      relaySecret: firstEnabled ? firstEnabled.secret : '',
    };
  };

  const handlePushRelaysToConnected = async () => {
    if (!onSyncRelaysToHosts || syncingRelays) return;
    if (totalSyncableHosts === 0) {
      setRelaySyncFeedback({
        kind: 'info',
        text: '当前没有可同步的在线主机（已连接或已保存密钥），请先在侧边栏连接主机后再点击同步。',
      });
      return;
    }
    const cleaned = buildCleanedForm();
    onSave(cleaned);
    setSyncingRelays(true);
    setSyncProgress({ done: 0, total: totalSyncableHosts });
    setSyncJustSucceeded(false);
    if (syncSuccessTimerRef.current) {
      window.clearTimeout(syncSuccessTimerRef.current);
      syncSuccessTimerRef.current = null;
    }
    setRelaySyncFeedback({
      kind: 'info',
      text: `正在按各自中转范围策略加密推送至 ${totalSyncableHosts} 台在线主机（热加载免重启）...`,
    });
    try {
      const res = await onSyncRelaysToHosts(cleaned.relays || [], undefined, {
        includeHeadless: true,
        onProgress: (done, total) => setSyncProgress({ done, total }),
      });
      const nowStr = new Date().toTimeString().slice(0, 8);
      const warnSuffix =
        res.warnings && res.warnings.length > 0 ? `；提示：${res.warnings.join('；')}` : '';
      if (res.failed.length === 0) {
        setSyncJustSucceeded(true);
        syncSuccessTimerRef.current = window.setTimeout(() => {
          setSyncJustSucceeded(false);
          syncSuccessTimerRef.current = null;
        }, 2500);
        setRelaySyncFeedback({
          kind: 'ok',
          text: `已同步并热加载至 ${res.succeeded.length} 台主机（${res.succeeded.join('、')} · ${nowStr}）${warnSuffix}`,
        });
      } else if (res.succeeded.length > 0) {
        const failDetail = res.failed.map((f) => `${f.name}（${f.error}）`).join('；');
        setRelaySyncFeedback({
          kind: 'err',
          text: `部分成功（${nowStr}）：${res.succeeded.join('、')} 已生效；失败：${failDetail}${warnSuffix}`,
        });
      } else {
        const failDetail = res.failed.map((f) => `${f.name}（${f.error}）`).join('；');
        setRelaySyncFeedback({ kind: 'err', text: `同步失败（${nowStr}）：${failDetail}` });
      }
    } finally {
      setSyncingRelays(false);
      setSyncProgress(null);
    }
  };

  const handleCopyNewAgentCmd = async () => {
    const cleaned = buildCleanedForm();
    const defaultRelays = getDefaultNewHostRelays(cleaned.relays || []);
    const cmd = buildNewAgentDeployCommand(defaultRelays, cleaned.githubRepo);
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(cmd);
      } else {
        await navigator.clipboard.writeText(cmd);
      }
      setCopiedNewAgentCmd(true);
      if (copiedAgentTimerRef.current) window.clearTimeout(copiedAgentTimerRef.current);
      copiedAgentTimerRef.current = window.setTimeout(() => {
        setCopiedNewAgentCmd(false);
        copiedAgentTimerRef.current = null;
      }, 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleGenerateRelaySecret = (id: string) => {
    const fresh = generateRandomSecret(16);
    updateRelayEntry(id, { secret: fresh });
    setShownRelaySecs((prev) => ({ ...prev, [id]: true }));
  };

  const handleCopyRelayDeployCmd = async (entry: RelayEntry) => {
    let sec = entry.secret.trim();
    if (!sec) {
      sec = generateRandomSecret(16);
      updateRelayEntry(entry.id, { secret: sec });
      setShownRelaySecs((prev) => ({ ...prev, [entry.id]: true }));
    }
    const cmd = buildVpsDeployCommand(entry.url, sec, form.githubRepo);
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(cmd);
      } else {
        await navigator.clipboard.writeText(cmd);
      }
      setCopiedRelayCmdId(entry.id);
      window.setTimeout(() => {
        setCopiedRelayCmdId((cur) => (cur === entry.id ? null : cur));
      }, 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const moveRelayUp = (idx: number) => {
    if (idx <= 0) return;
    setForm((prev) => {
      const arr = [...(prev.relays || [])];
      const tmp = arr[idx - 1];
      arr[idx - 1] = arr[idx];
      arr[idx] = tmp;
      return { ...prev, relays: arr };
    });
  };

  const handleCopyAccess = async () => {
    const val = form.defaultAccessSecret.trim();
    if (!val) return;
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(val);
      } else {
        await navigator.clipboard.writeText(val);
      }
      setCopiedAccess(true);
      window.setTimeout(() => setCopiedAccess(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleGenerateAccess = () => {
    setForm((prev) => ({ ...prev, defaultAccessSecret: generateRandomSecret(8) }));
    setShowAccessSec(true);
  };

  const handleCheckUpdate = async () => {
    if (!window.wangcontrol) {
      setUpdateMsgKind('err');
      setUpdateMsg('仅桌面客户端支持自动升级检查');
      return;
    }
    setChecking(true);
    setUpdateMsgKind('info');
    setUpdateMsg('正在检查最新版本...');
    try {
      const res = await window.wangcontrol.checkUpdate({
        repo: form.githubRepo,
        token: form.githubToken,
      });
      setUpdateInfo(res);
      if (res.latestVersion) {
        onLatestVersionFound?.(res.latestVersion);
      }
      if (res.hasUpdate) {
        setUpdateMsgKind('ok');
        setUpdateMsg(`发现新版本 v${res.latestVersion}（当前 v${res.currentVersion}），可点击右侧一键升级`);
      } else {
        setUpdateMsgKind('ok');
        setUpdateMsg(`当前已是最新版本 v${res.currentVersion}`);
      }
    } catch (e) {
      setUpdateMsgKind('err');
      setUpdateMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setChecking(false);
    }
  };

  const handleInstallUpdate = async () => {
    if (!window.wangcontrol || !updateInfo) return;
    setInstalling(true);
    setUpdateMsgKind('info');
    setUpdateMsg(`正在下载并安装 ${updateInfo.assetName || '最新版本'}，请稍候...`);
    try {
      const res = await window.wangcontrol.installUpdate({
        assetUrl: updateInfo.assetUrl,
        browserUrl: updateInfo.browserUrl,
        assetName: updateInfo.assetName,
        token: form.githubToken,
      });
      setUpdateMsgKind('ok');
      setUpdateMsg(res.message);
    } catch (e) {
      setUpdateMsgKind('err');
      setUpdateMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const targetAgentVer = normalizeVersion(updateInfo?.latestVersion || latestReleaseVersion || appVersion);
  const outdatedHosts = hostUpgradeTargets.filter((h) => {
    const v = normalizeVersion(h.version);
    return Boolean(v && targetAgentVer && isVersionOlder(v, targetAgentVer));
  });
  const readyOutdatedHosts = outdatedHosts.filter((h) => h.online && (h.connected || h.hasKey));

  // If a slow host reported a transient timeout but subsequently reconnected on the latest version,
  // automatically reconcile the batch feedback banner so no stale red error contradicts green rows.
  useEffect(() => {
    if (
      !batchUpgrading &&
      batchUpgradeFeedback?.kind === 'err' &&
      hostUpgradeTargets.length > 0 &&
      outdatedHosts.length === 0 &&
      targetAgentVer
    ) {
      setBatchUpgradeFeedback({
        kind: 'ok',
        text: `全部 ${hostUpgradeTargets.length} 台主机均已确认运行最新版 v${targetAgentVer}`,
      });
      setHostUpgradeStates({});
    }
  }, [
    batchUpgrading,
    batchUpgradeFeedback?.kind,
    hostUpgradeTargets.length,
    outdatedHosts.length,
    targetAgentVer,
  ]);

  const runUpgradeForHost = async (host: HostUpgradeTarget): Promise<{ name: string; ok: boolean; error?: string }> => {
    if (!onUpgradeHost) return { name: host.name, ok: false, error: '当前环境不支持远程升级' };
    setHostUpgradeStates((prev) => ({
      ...prev,
      [host.id]: { phase: host.connected ? 'upgrading' : 'connecting' },
    }));
    const res = await onUpgradeHost(host.id, (stage) => {
      setHostUpgradeStates((prev) => ({
        ...prev,
        [host.id]: { phase: stage },
      }));
    });
    if (res.ok) {
      setHostUpgradeStates((prev) => ({
        ...prev,
        [host.id]: {
          phase: res.restarting ? 'restarting' : 'done',
          detail: res.version ? `v${normalizeVersion(res.version)}` : res.message,
        },
      }));
      return { name: host.name, ok: true };
    }
    setHostUpgradeStates((prev) => ({
      ...prev,
      [host.id]: { phase: 'error', detail: res.error || '升级失败' },
    }));
    return { name: host.name, ok: false, error: res.error || '升级失败' };
  };

  const handleUpgradeAllHosts = async () => {
    if (!onUpgradeHost || batchUpgrading || readyOutdatedHosts.length === 0) return;
    setBatchUpgrading(true);
    const normalHosts = readyOutdatedHosts.filter((h) => !h.isRelayHost);
    const relayHosts = readyOutdatedHosts.filter((h) => h.isRelayHost);
    const results: Array<{ name: string; ok: boolean; error?: string }> = [];

    try {
      // Phase 1: Parallel-upgrade all non-relay hosts while every Relay VPS stays rock-solid online.
      if (normalHosts.length > 0) {
        setBatchUpgradeFeedback({
          kind: 'info',
          text:
            relayHosts.length > 0
              ? `阶段 1/2：正在并行升级 ${normalHosts.length} 台普通主机（保持 ${relayHosts.length} 台中转 VPS 在线）...`
              : `正在并行向 ${normalHosts.length} 台待升级主机下发最新安装包...`,
        });
        const phase1 = await Promise.all(normalHosts.map((h) => runUpgradeForHost(h)));
        results.push(...phase1);
      }

      // Phase 2: Rolling sequential upgrade for Relay VPS nodes one by one so other relays stay live
      // and never cut active upgrade handshakes mid-flight.
      if (relayHosts.length > 0) {
        for (let i = 0; i < relayHosts.length; i++) {
          const relayHost = relayHosts[i];
          setBatchUpgradeFeedback({
            kind: 'info',
            text:
              normalHosts.length > 0
                ? `阶段 2/2：正在逐台滚动升级中转 VPS (${i + 1}/${relayHosts.length})：${relayHost.name}...`
                : `正在逐台滚动升级中转 VPS (${i + 1}/${relayHosts.length})：${relayHost.name}...`,
          });
          const res = await runUpgradeForHost(relayHost);
          results.push(res);
          if (i < relayHosts.length - 1) {
            await new Promise((r) => window.setTimeout(r, 2500));
          }
        }
      }

      const nowStr = new Date().toTimeString().slice(0, 8);
      const okNames = results.filter((r) => r.ok).map((r) => r.name);
      const failItems = results.filter((r) => !r.ok);
      if (failItems.length === 0) {
        setBatchUpgradeFeedback({
          kind: 'ok',
          text: `已向 ${okNames.join('、')} 下发升级（${nowStr} · 数秒内自动重启生效）`,
        });
      } else if (okNames.length > 0) {
        const failDetail = failItems.map((f) => `${f.name}（${f.error}）`).join('；');
        setBatchUpgradeFeedback({
          kind: 'err',
          text: `部分成功（${nowStr}）：${okNames.join('、')} 已下发；失败：${failDetail}`,
        });
      } else {
        const failDetail = failItems.map((f) => `${f.name}（${f.error}）`).join('；');
        setBatchUpgradeFeedback({ kind: 'err', text: `批量升级失败（${nowStr}）：${failDetail}` });
      }
    } finally {
      setBatchUpgrading(false);
    }
  };

  const paneMeta: Record<SettingsTab, { title: string; subtitle: string }> = {
    security: {
      title: '安全与操控',
      subtitle: '管理默认端到端加密访问密钥与 Mac 远程键位映射习惯',
    },
    relay: {
      title: '中转 VPS 管理',
      subtitle:
        enabledRelayCount > 0
          ? '在家优先局域网零延迟直连，外出自动按下方优先级连接并故障切换'
          : '仅局域网使用时无需配置；添加 1 台或多台公网 VPS 即可外出穿透与自动容灾',
    },
    sync: {
      title: '端到端加密同步与备份',
      subtitle: 'Mac ↔ Windows 自动秒级同步，支持多中转镜像、Google 云盘授权与本地云盘双写',
    },
    update: {
      title: '软件更新',
      subtitle: '检查并一键安装最新版 WANG Control 客户端',
    },
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card settings-modal">
        {/* Left macOS System Settings Rail */}
        <aside className="settings-nav">
          <div>
            <div className="settings-nav-brand">
              <img src="./icon.png" alt="WANG Control" className="settings-nav-logo" />
              <div>
                <div className="settings-nav-title">偏好设置</div>
                <div className="settings-nav-sub">WANG Control</div>
              </div>
            </div>

            <nav className="settings-nav-list">
              <button
                type="button"
                className={`settings-nav-item ${activeTab === 'security' ? 'active' : ''}`}
                onClick={() => setActiveTab('security')}
              >
                <span className="settings-nav-icon blue">
                  <Shield size={13} />
                </span>
                <span className="settings-nav-label">安全与操控</span>
              </button>

              <button
                type="button"
                className={`settings-nav-item ${activeTab === 'relay' ? 'active' : ''}`}
                onClick={() => setActiveTab('relay')}
              >
                <span className="settings-nav-icon purple">
                  <Globe size={13} />
                </span>
                <span className="settings-nav-label">中转 VPS</span>
                {enabledRelayCount > 0 && (
                  <span
                    className="settings-nav-count"
                    title={`已启用 ${enabledRelayCount} 台中转 VPS`}
                  >
                    {enabledRelayCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                className={`settings-nav-item ${activeTab === 'sync' ? 'active' : ''}`}
                onClick={() => setActiveTab('sync')}
              >
                <span className="settings-nav-icon cyan">
                  <Cloud size={13} />
                </span>
                <span className="settings-nav-label">同步与备份</span>
                {vaultSync?.meta.enabled && vaultSync.unlocked && (
                  <span className="settings-nav-pill ok" title="端到端加密自动同步已开启">
                    开
                  </span>
                )}
              </button>

              <button
                type="button"
                className={`settings-nav-item ${activeTab === 'update' ? 'active' : ''}`}
                onClick={() => setActiveTab('update')}
              >
                <span className="settings-nav-icon green">
                  <ArrowUpCircle size={13} />
                </span>
                <span className="settings-nav-label">软件更新</span>
                {updateInfo?.hasUpdate ? (
                  <span className="settings-nav-pill">新</span>
                ) : (
                  outdatedHosts.length > 0 && (
                    <span
                      className="settings-nav-count warn"
                      title={`有 ${outdatedHosts.length} 台远程主机可升级`}
                    >
                      {outdatedHosts.length}
                    </span>
                  )
                )}
              </button>
            </nav>
          </div>

          <div className="settings-nav-foot">
            <span className="settings-ver-tag">v{appVersion}</span>
            <span className="settings-sec-tag">E2EE · AES-256</span>
          </div>
        </aside>

        {/* Right Detail Pane */}
        <section className="settings-pane">
          <header className="settings-pane-header">
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div className="settings-pane-title">{paneMeta[activeTab].title}</div>
                {activeTab === 'relay' && (
                  enabledRelayCount > 1 ? (
                    <span className="badge badge-green" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      多节点容灾 · {enabledRelayCount} 台
                    </span>
                  ) : enabledRelayCount === 1 ? (
                    <span className="badge badge-green">双通道已启用</span>
                  ) : (
                    <span className="badge badge-blue">纯局域网直连</span>
                  )
                )}
              </div>
              <div className="settings-pane-sub">{paneMeta[activeTab].subtitle}</div>
            </div>
            <button className="btn btn-icon" onClick={onClose} disabled={installing} title="关闭">
              <X size={14} />
            </button>
          </header>

          <div className="settings-pane-body">
            {activeTab === 'security' && (
              <>
                <div className="settings-group-card">
                  <div className="settings-group-head">
                    <div className="settings-group-title">
                      <ShieldCheck size={14} color="#34d399" />
                      <span>默认端到端访问密钥</span>
                    </div>
                    <span className="badge badge-green">ECDH + AES-256-GCM</span>
                  </div>

                  <div className="secret-input-row">
                    <input
                      className="glass-input"
                      style={{
                        flex: 1,
                        fontFamily: showAccessSec
                          ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
                          : undefined,
                      }}
                      type={showAccessSec ? 'text' : 'password'}
                      placeholder="与被控机上设置的 Access Secret 一致"
                      value={form.defaultAccessSecret}
                      onChange={(e) => setForm({ ...form, defaultAccessSecret: e.target.value })}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setShowAccessSec((v) => !v)}
                      title={showAccessSec ? '隐藏密钥' : '显示明文密钥'}
                    >
                      {showAccessSec ? <EyeOff size={13} /> : <Eye size={13} />}
                      {showAccessSec ? '隐藏' : '显示'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleCopyAccess()}
                      disabled={!form.defaultAccessSecret.trim()}
                      title="复制默认密钥"
                    >
                      {copiedAccess ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
                      {copiedAccess ? '已复制' : '复制'}
                    </button>
                  </div>

                  <div className="secret-quick-actions">
                    <button type="button" className="btn btn-sm" onClick={handleGenerateAccess}>
                      <Sparkles size={12} color="#60a5fa" />
                      随机生成默认密钥
                    </button>
                    <span className="field-hint" style={{ margin: 0 }}>
                      可在首次连接新设备时一键填入复用，中转服务器全程无法解密画面或按键
                    </span>
                  </div>
                </div>

                <div className="settings-group-card">
                  <div className="settings-group-head">
                    <div className="settings-group-title">
                      <Keyboard size={14} color="#60a5fa" />
                      <span>Mac 默认键位映射模式</span>
                    </div>
                  </div>

                  <div className="option-card-grid">
                    <button
                      type="button"
                      className={`option-card ${form.macKeymapMode === 'cmd-to-ctrl' ? 'selected' : ''}`}
                      onClick={() => setForm({ ...form, macKeymapMode: 'cmd-to-ctrl' })}
                    >
                      <div className="option-card-top">
                        <span className="option-card-title">Command (⌘) → Ctrl</span>
                        <span className="badge badge-blue">推荐</span>
                      </div>
                      <div className="option-card-desc">
                        保留 Mac 肌肉记忆，⌘C / ⌘V / ⌘A 直接完成远程复制粘贴与全选
                      </div>
                    </button>

                    <button
                      type="button"
                      className={`option-card ${form.macKeymapMode === 'raw' ? 'selected' : ''}`}
                      onClick={() => setForm({ ...form, macKeymapMode: 'raw' })}
                    >
                      <div className="option-card-top">
                        <span className="option-card-title">Command (⌘) → Win</span>
                        <span className="badge badge-muted">原样</span>
                      </div>
                      <div className="option-card-desc">
                        键位一一对应，按 ⌘ 呼出远程 Windows 开始菜单或系统快捷键
                      </div>
                    </button>
                  </div>
                </div>

                {(() => {
                  const hiddenEntries = Object.entries(hiddenDevices)
                    .filter(([, rec]) => isDeviceHidden(rec))
                    .sort((a, b) => (b[1].hidden_at || 0) - (a[1].hidden_at || 0));
                  if (hiddenEntries.length === 0) return null;
                  const onlineIdSet = new Set(liveOnlineDeviceIds);
                  const offlineHiddenIds = hiddenEntries
                    .filter(([devId]) => !onlineIdSet.has(devId))
                    .map(([devId]) => devId);
                  return (
                    <div className="settings-group-card">
                      <div className="settings-group-head">
                        <div className="settings-group-title">
                          <EyeOff size={14} color="#f59e0b" />
                          <span>已隐藏的主机</span>
                        </div>
                        <div className="hidden-hosts-head-right">
                          {offlineHiddenIds.length > 0 && onDeleteHiddenDevices && (
                            <button
                              type="button"
                              className="btn btn-sm hidden-host-clear-btn"
                              title="一键清除所有已离线 / 已卸载的历史残留记录"
                              onClick={() => onDeleteHiddenDevices(offlineHiddenIds)}
                            >
                              <Trash2 size={11} />
                              清理已离线 ({offlineHiddenIds.length})
                            </button>
                          )}
                          <span className="badge badge-muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {hiddenEntries.length} 台
                          </span>
                        </div>
                      </div>
                      <div className="hidden-hosts-list">
                        {hiddenEntries.map(([devId, rec]) => {
                          const isOnline = onlineIdSet.has(devId);
                          const hiddenTime = rec.hidden_at
                            ? new Date(rec.hidden_at).toLocaleDateString('zh-CN', {
                                month: '2-digit',
                                day: '2-digit',
                              })
                            : '';
                          return (
                            <div key={devId} className="hidden-host-row">
                              <div className="hidden-host-main">
                                {rec.os === 'windows' ? (
                                  <Monitor size={13} color="#60a5fa" style={{ flexShrink: 0 }} />
                                ) : rec.os === 'darwin' ? (
                                  <Laptop size={13} color="#a78bfa" style={{ flexShrink: 0 }} />
                                ) : (
                                  <Server size={13} color="#fb923c" style={{ flexShrink: 0 }} />
                                )}
                                <span className="hidden-host-name" title={rec.name || devId}>
                                  {rec.name || devId}
                                </span>
                                <span className={`hidden-host-status ${isOnline ? 'online' : 'offline'}`}>
                                  {isOnline ? '仍在线' : '已离线'}
                                </span>
                                {hiddenTime && (
                                  <span className="hidden-host-date">
                                    {hiddenTime} {rec.reason === 'uninstalled' ? '卸载' : '隐藏'}
                                  </span>
                                )}
                              </div>
                              {isOnline ? (
                                <button
                                  type="button"
                                  className="btn btn-sm hidden-host-restore-btn"
                                  title="取消隐藏，重新显示在侧边栏"
                                  onClick={() => onRestoreHiddenDevice?.(devId)}
                                >
                                  <RotateCcw size={11} />
                                  恢复显示
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-sm hidden-host-restore-btn hidden-host-delete-btn"
                                  title="彻底清除此离线记录（同步后不会复活；若该主机日后重新上线仍会自动发现）"
                                  onClick={() =>
                                    onDeleteHiddenDevices
                                      ? onDeleteHiddenDevices([devId])
                                      : onRestoreHiddenDevice?.(devId)
                                  }
                                >
                                  <Trash2 size={11} />
                                  删除记录
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      <div className="field-hint" style={{ marginTop: 8, marginBottom: 0 }}>
                        隐藏与清理记录均通过端到端加密配置库在多端同步；「已离线」记录删除后不会复活，远程卸载的主机离线后也会自动清理。
                      </div>
                    </div>
                  );
                })()}
              </>
            )}

            {activeTab === 'relay' && (
              <>
                <div className="relay-list-toolbar">
                  <span className="relay-list-caption">
                    中转 VPS 列表（点击展开详情 · 按优先级自动容灾）
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary relay-add-btn"
                    onClick={addRelayEntry}
                  >
                    <Plus size={13} />
                    添加节点
                  </button>
                </div>

                {formRelays.length === 0 ? (
                  <div className="settings-group-card relay-empty-card">
                    <Server size={20} color="#60a5fa" style={{ opacity: 0.85 }} />
                    <div className="relay-empty-title">尚未添加任何中转 VPS 节点</div>
                    <div className="relay-empty-sub">
                      点击上方「添加节点」填入 <code>wss://你的域名</code>（或 <code>ws://IP:17880</code>）与中转密钥，支持添加多台互为备份。
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      style={{ marginTop: 4 }}
                      onClick={addRelayEntry}
                    >
                      <Plus size={13} />
                      添加第一台中转服务器
                    </button>
                  </div>
                ) : (
                  <div className="relay-entries-stack">
                    {formRelays.map((entry, idx) => {
                      const liveStatus = relayStatusById[entry.id];
                      const showSec = Boolean(shownRelaySecs[entry.id]);
                      const hasUrl = Boolean(entry.url.trim());
                      const missingSec = entry.enabled && hasUrl && !entry.secret.trim();
                      const isExpanded = Boolean(expandedRelayIds[entry.id]);
                      const displayHost = entry.url.trim().replace(/^wss?:\/\//i, '').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
                      const isScoped = entry.scopeMode === 'selected';
                      const allowedIds = Array.isArray(entry.allowedDeviceIds) ? entry.allowedDeviceIds : [];
                      const selectedHostNames = allowedIds
                        .map((id) => hostRelayStatuses.find((h) => h.id === id)?.name || id)
                        .filter(Boolean);
                      const entryUrlKey = entry.url.trim() ? normalizeRelayKey(entry.url) : '';
                      const selfHost = hostRelayStatuses.find((h) => {
                        if (entry.hostDeviceId && h.id === entry.hostDeviceId) return true;
                        if (entryUrlKey && h.selfRelayUrl && normalizeRelayKey(h.selfRelayUrl) === entryUrlKey) {
                          return true;
                        }
                        if (h.isRelayHost && entry.name.trim() && h.name.trim().toLowerCase() === entry.name.trim().toLowerCase()) {
                          return true;
                        }
                        return false;
                      });
                      const selfUnchecked = Boolean(isScoped && selfHost && !allowedIds.includes(selfHost.id));
                      const selfSafetyGuard = selfUnchecked && selfHost
                        ? computeKeepLoopbackForHost(
                            formRelays,
                            {
                              id: selfHost.id,
                              name: selfHost.name,
                              public_ip: selfHost.publicIp,
                              lan_port: selfHost.hasDirectPort ? 17890 : 0,
                              is_relay_host: true,
                              self_relay_url: selfHost.selfRelayUrl || entryUrlKey,
                            },
                            Boolean(selfHost.hasDirectPort)
                          ).blockedBySafetyGuard
                        : false;
                      return (
                        <div
                          key={entry.id}
                          data-relay-card-id={entry.id}
                          className={`settings-group-card relay-entry-card ${isExpanded ? 'is-expanded' : 'is-collapsed'} ${!entry.enabled ? 'is-disabled' : ''}`}
                        >
                          <div
                            className="relay-entry-row"
                            role="button"
                            tabIndex={0}
                            onClick={() => toggleRelayExpanded(entry.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                toggleRelayExpanded(entry.id);
                              }
                            }}
                            title={isExpanded ? '点击收起详情' : '点击展开编辑地址、密钥、服务主机范围与部署命令'}
                          >
                            <div className="relay-entry-row-left">
                              <span className="relay-chevron">
                                {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                              </span>
                              <span className={`relay-priority-tag ${idx === 0 ? 'primary' : ''}`}>
                                #{idx + 1} {idx === 0 ? '主' : '备'}
                              </span>
                              <div className="relay-summary-text">
                                <span className="relay-summary-name">{entry.name.trim() || `中转 #${idx + 1}`}</span>
                                <span className="relay-summary-url">
                                  {displayHost || '未填写地址'}
                                </span>
                              </div>
                            </div>
                            <div
                              className="relay-entry-head-actions"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                className={`relay-scope-pill ${isScoped ? 'is-scoped' : 'is-all'}`}
                                onClick={() => setExpandedRelayIds((prev) => ({ ...prev, [entry.id]: true }))}
                                title={
                                  isScoped
                                    ? selectedHostNames.length > 0
                                      ? `仅服务指定主机（${selectedHostNames.length} 台）：${selectedHostNames.join('、')}`
                                      : '仅指定主机（尚未勾选任何主机，点击展开选择）'
                                    : '服务全部主机（点击展开可改为仅指定主机）'
                                }
                              >
                                {isScoped ? (allowedIds.length > 0 ? `仅 ${allowedIds.length} 台` : '未指定') : '全部'}
                              </button>
                              {missingSec ? (
                                <span className="relay-live-pill warn" title="尚未填写中转密钥，点击展开填写或自动生成">
                                  <span className="dot warn" />
                                  <span>缺密钥</span>
                                </span>
                              ) : entry.enabled && hasUrl && liveStatus ? (
                                <span
                                  className={`relay-live-pill ${liveStatus.connected ? 'online' : 'warn'}`}
                                  title={liveStatus.text}
                                >
                                  <span className={`dot ${liveStatus.connected ? 'online' : 'warn'}`} />
                                  <span>{liveStatus.connected ? '在线' : '重连中'}</span>
                                </span>
                              ) : (
                                <span className="relay-live-pill idle">
                                  <span className="dot offline" />
                                  <span>{!entry.enabled ? '已停用' : '待保存'}</span>
                                </span>
                              )}
                              <button
                                type="button"
                                role="switch"
                                aria-checked={entry.enabled}
                                aria-label={entry.enabled ? '已启用，点击停用此中转' : '已停用，点击启用此中转'}
                                className={`relay-switch ${entry.enabled ? 'is-on' : ''}`}
                                onClick={() => updateRelayEntry(entry.id, { enabled: !entry.enabled })}
                                title={entry.enabled ? '已启用（点击停用此中转）' : '已停用（点击启用此中转）'}
                              >
                                <span className="relay-switch-thumb" />
                              </button>
                              <button
                                type="button"
                                className="btn btn-icon relay-mini-btn"
                                disabled={idx === 0}
                                onClick={() => moveRelayUp(idx)}
                                title="上移优先级"
                              >
                                <ArrowUp size={13} />
                              </button>
                              <button
                                type="button"
                                className="btn btn-icon relay-mini-btn danger"
                                onClick={() => removeRelayEntry(entry.id)}
                                title="删除此中转"
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          </div>

                          {isExpanded && (
                            <div className="relay-entry-details">
                              <div className="relay-detail-grid">
                                <div className="field" style={{ marginBottom: 10 }}>
                                  <label>节点备注名称</label>
                                  <input
                                    className="glass-input"
                                    placeholder={`中转节点 #${idx + 1}`}
                                    value={entry.name}
                                    onChange={(e) => updateRelayEntry(entry.id, { name: e.target.value })}
                                  />
                                </div>
                                <div className="field" style={{ marginBottom: 10 }}>
                                  <label>中转地址 (Relay URL)</label>
                                  <input
                                    className="glass-input"
                                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }}
                                    placeholder="例如 wss://relay.yourdomain.com"
                                    value={entry.url}
                                    onChange={(e) => updateRelayEntry(entry.id, { url: e.target.value })}
                                  />
                                </div>
                              </div>

                              <div className="field" style={{ marginBottom: 0 }}>
                                <label>中转密钥 (Relay Secret)</label>
                                <div className="secret-input-row">
                                  <input
                                    className="glass-input"
                                    style={{
                                      flex: 1,
                                      fontFamily: showSec
                                        ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
                                        : undefined,
                                    }}
                                    type={showSec ? 'text' : 'password'}
                                    placeholder="与该 VPS /etc/wangcontrol/relay.json 中的 relay_secret 一致"
                                    value={entry.secret}
                                    onChange={(e) => updateRelayEntry(entry.id, { secret: e.target.value })}
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-sm relay-gen-btn"
                                    onClick={() => handleGenerateRelaySecret(entry.id)}
                                    title="随机生成 32 位高强度中转密钥"
                                  >
                                    <Sparkles size={12} color="#60a5fa" />
                                    随机
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm relay-eye-btn"
                                    onClick={() =>
                                      setShownRelaySecs((prev) => ({ ...prev, [entry.id]: !prev[entry.id] }))
                                    }
                                    title={showSec ? '隐藏' : '显示'}
                                  >
                                    {showSec ? <EyeOff size={13} /> : <Eye size={13} />}
                                    {showSec ? '隐藏' : '显示'}
                                  </button>
                                </div>
                                {missingSec && (
                                  <div className="field-hint" style={{ color: '#fbbf24', marginTop: 5 }}>
                                    ⚠ 尚未填写中转密钥（可点右侧「随机」生成，或点下方复制部署命令自动生成）
                                  </div>
                                )}
                              </div>

                              <div className="relay-scope-box">
                                <div className="relay-scope-header">
                                  <div className="relay-scope-title">
                                    <SlidersHorizontal size={12} color="#60a5fa" />
                                    <span>服务主机范围</span>
                                  </div>
                                  <div className="relay-scope-seg" role="radiogroup" aria-label="服务主机范围">
                                    <button
                                      type="button"
                                      role="radio"
                                      aria-checked={!isScoped}
                                      className={`relay-scope-seg-btn ${!isScoped ? 'active' : ''}`}
                                      onClick={() => setRelayScopeMode(entry.id, 'all')}
                                    >
                                      全部主机
                                    </button>
                                    <button
                                      type="button"
                                      role="radio"
                                      aria-checked={isScoped}
                                      className={`relay-scope-seg-btn ${isScoped ? 'active' : ''}`}
                                      onClick={() => setRelayScopeMode(entry.id, 'selected')}
                                    >
                                      仅指定主机
                                    </button>
                                  </div>
                                </div>

                                {!isScoped ? (
                                  <div className="relay-scope-desc">
                                    默认挂载到全部主机；如需把此中转单独分给他人（例如只暴露某 1 台电脑）或分流流量，请切换为「仅指定主机」。
                                  </div>
                                ) : (
                                  <>
                                    <div className="relay-scope-subrow">
                                      <span className="relay-scope-count">
                                        已选 {allowedIds.length} / {hostRelayStatuses.length} 台（未勾选主机同步后将从此中转隐身）
                                      </span>
                                      {hostRelayStatuses.length > 0 && (
                                        <div className="relay-scope-quick-actions">
                                          <button
                                            type="button"
                                            className="relay-scope-link-btn"
                                            onClick={() =>
                                              setRelayAllowedDevices(
                                                entry.id,
                                                hostRelayStatuses.map((h) => h.id)
                                              )
                                            }
                                          >
                                            全选
                                          </button>
                                          <button
                                            type="button"
                                            className="relay-scope-link-btn"
                                            onClick={() => setRelayAllowedDevices(entry.id, [])}
                                          >
                                            清空
                                          </button>
                                        </div>
                                      )}
                                    </div>

                                    {hostRelayStatuses.length === 0 ? (
                                      <div className="relay-scope-desc">
                                        当前尚未发现被控主机；等主机上线后可在此勾选允许接入此中转的设备。
                                      </div>
                                    ) : (
                                      <div className="relay-scope-host-grid">
                                        {hostRelayStatuses.map((h) => {
                                          const checked = allowedIds.includes(h.id);
                                          const isSelf = Boolean(selfHost && selfHost.id === h.id);
                                          return (
                                            <button
                                              key={h.id}
                                              type="button"
                                              className={`relay-scope-host-btn ${checked ? 'selected' : ''}`}
                                              onClick={() => toggleRelayAllowedDevice(entry.id, h.id)}
                                              title={`${h.name}${isSelf ? '（本中转所在 VPS）' : ''}${h.online ? ' · 在线' : ' · 离线'}`}
                                            >
                                              <span className={`dot ${h.online ? 'online' : 'offline'}`} />
                                              <span className="relay-scope-host-name">{h.name}</span>
                                              {isSelf && <span className="relay-scope-self-tag">本机</span>}
                                              {checked && <Check size={11} className="relay-scope-check" />}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    )}

                                    {selfUnchecked && selfHost && (
                                      <div className={`relay-scope-self-note ${selfSafetyGuard ? 'warn' : 'info'}`}>
                                        {selfSafetyGuard
                                          ? `⚠ 本机「${selfHost.name}」目前无其他可用中转或直连端口，同步时会自动保留本机以防失联。`
                                          : `本机「${selfHost.name}」未勾选：同步后也将从此中转名录隐身，仍可通过其他中转或公网直连正常管理。`}
                                      </div>
                                    )}
                                  </>
                                )}
                              </div>

                              {(() => {
                                const targetHint = describeRelayDeployTarget(entry.url);
                                return (
                                  <div className="relay-deploy-bar">
                                    <span
                                      className={`relay-deploy-hint ${targetHint.kind === 'empty' ? 'warn' : targetHint.kind === 'domain' ? 'ready' : ''}`}
                                      title={targetHint.text}
                                    >
                                      {targetHint.text}
                                    </span>
                                    <button
                                      type="button"
                                      className={`btn btn-sm relay-deploy-btn ${copiedRelayCmdId === entry.id ? 'copied' : ''}`}
                                      onClick={() => void handleCopyRelayDeployCmd(entry)}
                                      title="复制适配此节点域名与密钥的一键部署命令，粘贴到新 Ubuntu VPS 的 root 终端执行即可"
                                    >
                                      {copiedRelayCmdId === entry.id ? (
                                        <>
                                          <Check size={12} color="#34d399" />
                                          已复制命令
                                        </>
                                      ) : (
                                        <>
                                          <Terminal size={12} />
                                          复制部署命令
                                        </>
                                      )}
                                    </button>
                                  </div>
                                );
                              })()}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {onSyncRelaysToHosts && (
                  <div className="settings-group-card relay-sync-card">
                    <div className="relay-sync-row">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="settings-group-title" style={{ marginBottom: 3 }}>
                          <Send size={13} color="#60a5fa" />
                          <span>应用并同步中转策略到全部在线主机</span>
                        </div>
                        <div className="field-hint" style={{ margin: 0, lineHeight: 1.45 }}>
                          {totalSyncableHosts > 0
                            ? `可同步 ${totalSyncableHosts} 台在线主机（已打开标签 ${connectedHostCount} 台 · 后台静默同步 ${headlessSyncableCount} 台），按上方范围精准下发并清理多余节点，免重启即时生效${missingKeyOnlineCount > 0 ? `；另有 ${missingKeyOnlineCount} 台未保存密钥` : ''}。`
                            : '请先在侧边栏连接主机并保存访问密钥，点此即可把上方中转与主机分配策略一键下发到全部在线主机。'}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm ${syncJustSucceeded ? 'relay-sync-btn succeeded' : 'btn-primary relay-sync-btn'}`}
                        disabled={syncingRelays || totalSyncableHosts === 0}
                        onClick={() => void handlePushRelaysToConnected()}
                      >
                        {syncJustSucceeded ? (
                          <>
                            <Check size={13} />
                            同步成功
                          </>
                        ) : (
                          <>
                            <RefreshCw size={12} className={syncingRelays ? 'spin' : ''} />
                            {syncingRelays
                              ? syncProgress && syncProgress.total > 0
                                ? `同步中 ${syncProgress.done}/${syncProgress.total}`
                                : '同步中...'
                              : totalSyncableHosts > 0
                              ? `应用并同步 (${totalSyncableHosts}台)`
                              : '暂无可同步主机'}
                          </>
                        )}
                      </button>
                    </div>
                    {relaySyncFeedback && (
                      <div className={`modal-feedback relay-sync-feedback ${relaySyncFeedback.kind}`} style={{ marginTop: 10 }}>
                        {relaySyncFeedback.kind === 'ok' && (
                          <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                        )}
                        <span>{relaySyncFeedback.text}</span>
                      </div>
                    )}
                    {hostRelayStatuses.length > 0 && enabledRelayCount > 0 && (
                      <div className="relay-host-chips-wrap">
                        <span className="relay-host-chips-label">实时挂载状态</span>
                        <div className="relay-host-chips">
                          {hostRelayStatuses.map((h) => {
                            const expectedKeys = getHostExpectedRelayKeys(h);
                            const mountedSet = new Set((h.mountedUrls || []).filter(Boolean));
                            const hasMissing = Array.from(expectedKeys).some((k) => !mountedSet.has(k));
                            const hasExtra = Array.from(mountedSet).some((k) => !expectedKeys.has(k));
                            const isMatched = !hasMissing && !hasExtra;
                            const expectedCount = expectedKeys.size;
                            const expectedNames = Array.from(expectedKeys).map((k) => {
                              const found = formRelays.find((r) => r.url.trim() && normalizeRelayKey(r.url) === k);
                              return found?.name.trim() || k;
                            });
                            return (
                              <span
                                key={h.id}
                                className={`relay-host-chip ${isMatched ? 'is-full' : 'is-partial'}`}
                                title={
                                  isMatched
                                    ? `${h.name} 已按策略挂载 ${h.mountedCount}/${expectedCount} 台中转${h.mountedNames.length ? `：${h.mountedNames.join('、')}` : ''}`
                                    : `${h.name} 待同步：当前已挂载 ${h.mountedNames.length ? h.mountedNames.join('、') : '无'} → 策略目标 ${expectedNames.length ? expectedNames.join('、') : '无'}`
                                }
                              >
                                <span className="relay-host-chip-name">{h.name}</span>
                                {h.mountedNames.length > 0 ? (
                                  <span className="relay-host-chip-relays">
                                    · {h.mountedNames.join(' / ')}
                                  </span>
                                ) : (
                                  <span className="relay-host-chip-ratio">0/{expectedCount}</span>
                                )}
                                {isMatched ? (
                                  <Check size={11} style={{ flexShrink: 0 }} />
                                ) : (
                                  <span className="relay-host-chip-ratio">
                                    {h.mountedCount}→{expectedCount}
                                  </span>
                                )}
                              </span>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {enabledRelayCount > 0 && (
                  <div className="settings-group-card relay-agent-card">
                    <div className="relay-sync-row">
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="settings-group-title" style={{ marginBottom: 3 }}>
                          <Terminal size={13} color="#34d399" />
                          <span>接入新的普通被控 VPS</span>
                        </div>
                        <div className="field-hint" style={{ margin: 0, lineHeight: 1.45 }}>
                          {defaultNewHostRelayCount > 0
                            ? `免域名、免证书：复制命令粘贴到新 Ubuntu / Debian VPS 执行，默认优先公网直连（TCP 17890 全程端到端加密），不通时自动通过 ${defaultNewHostRelayCount} 台全局中转兜底${scopedOnlyRelayCount > 0 ? `（已自动跳过 ${scopedOnlyRelayCount} 台仅指定主机专用中转）` : ''}`
                            : `当前 ${scopedOnlyRelayCount} 台中转均设为「仅指定主机」，新接入命令将仅启用公网直连，稍后可按需勾选加入指定中转。`}
                        </div>
                      </div>
                      <button
                        type="button"
                        className={`btn btn-sm relay-agent-cmd-btn ${copiedNewAgentCmd ? 'copied' : ''}`}
                        onClick={() => void handleCopyNewAgentCmd()}
                        title="复制自动挂载全局中转的被控端一键安装命令"
                      >
                        {copiedNewAgentCmd ? (
                          <>
                            <Check size={12} color="#34d399" />
                            已复制命令
                          </>
                        ) : (
                          <>
                            <Copy size={12} />
                            复制接入命令
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                )}

                <div className="field-hint" style={{ marginTop: 0, lineHeight: 1.5 }}>
                  提示：中转密钥仅用于节点认证，中转全程无法解密画面、键鼠与终端内容；新增或更换中转后，点上方按钮即可一键同步到所有在线被控端。
                </div>
              </>
            )}

            {activeTab === 'sync' && vaultSync && (
              <SyncSettingsPane vaultSync={vaultSync} enabledRelayCount={enabledRelayCount} />
            )}

            {activeTab === 'update' && (
              <>
                <div className="update-hero-card">
                  <div className="update-hero-left">
                    <img src="./icon.png" alt="WANG Control" className="update-hero-icon" />
                    <div>
                      <div className="update-hero-name">
                        <span>WANG Control</span>
                        <span className="badge badge-blue">v{appVersion}</span>
                      </div>
                      <div className="update-hero-sub">
                        {updateInfo?.hasUpdate
                          ? `检测到新版本 v${updateInfo.latestVersion}，支持自动安装并保留本地网络权限`
                          : '支持 Mac / Windows 主控端与远程 Windows / Linux / macOS 被控端一键在线升级'}
                      </div>
                    </div>
                  </div>

                  <div className="update-hero-actions">
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ width: 88, justifyContent: 'center' }}
                      onClick={() => void handleCheckUpdate()}
                      disabled={checking || installing}
                    >
                      <RefreshCw size={12} className={checking ? 'spin' : ''} />
                      {checking ? '检查中...' : '检查更新'}
                    </button>
                    {updateInfo?.hasUpdate && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => void handleInstallUpdate()}
                        disabled={installing}
                      >
                        <ArrowUpCircle size={13} />
                        {installing ? '正在升级...' : `升级到 v${updateInfo.latestVersion}`}
                      </button>
                    )}
                  </div>
                </div>

                {updateMsg && <div className={`modal-feedback ${updateMsgKind}`} style={{ marginTop: 0 }}>{updateMsg}</div>}

                <div className="settings-group-card batch-upgrade-card">
                  <div className="batch-upgrade-head">
                    <div className="batch-upgrade-head-left">
                      <Server size={14} color="#60a5fa" />
                      <span>远程主机被控端</span>
                      {hostUpgradeTargets.length > 0 &&
                        (outdatedHosts.length > 0 ? (
                          <span className="badge badge-amber" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {outdatedHosts.length} 台待升级
                          </span>
                        ) : (
                          <span className="badge badge-green">全部最新</span>
                        ))}
                    </div>
                    {onUpgradeHost && (
                      <button
                        type="button"
                        className={`btn btn-sm batch-upgrade-all-btn ${
                          readyOutdatedHosts.length > 0 ? 'btn-primary' : ''
                        }`}
                        disabled={batchUpgrading || readyOutdatedHosts.length === 0}
                        onClick={() => void handleUpgradeAllHosts()}
                        title={
                          readyOutdatedHosts.length > 0
                            ? `一键并行升级全部 ${readyOutdatedHosts.length} 台已存密钥的待升级主机（无需逐一打开标签页）`
                            : outdatedHosts.length > 0
                            ? '待升级主机尚未保存访问密钥，请先连接一次并记住密钥'
                            : '所有发现的主机均已是最新版本'
                        }
                      >
                        {batchUpgrading ? (
                          <>
                            <RefreshCw size={12} className="spin" />
                            升级中...
                          </>
                        ) : readyOutdatedHosts.length > 0 ? (
                          <>
                            <ArrowUpCircle size={12} />
                            一键升级全部 ({readyOutdatedHosts.length}台)
                          </>
                        ) : (
                          <>
                            <Check size={12} color="#34d399" />
                            全部已是最新
                          </>
                        )}
                      </button>
                    )}
                  </div>

                  {hostUpgradeTargets.length === 0 ? (
                    <div className="field-hint" style={{ marginTop: 4 }}>
                      暂未发现远程主机；在侧边栏扫描局域网或连上中转 VPS 后，这里可直接一键批量升级所有主机。
                    </div>
                  ) : (
                    <div className="batch-upgrade-list">
                      {hostUpgradeTargets.map((h) => {
                        const curVer = normalizeVersion(h.version);
                        const isOutdated = Boolean(curVer && targetAgentVer && isVersionOlder(curVer, targetAgentVer));
                        const isUpToDate = Boolean(curVer && targetAgentVer && !isVersionOlder(curVer, targetAgentVer));
                        const st = hostUpgradeStates[h.id];
                        const effectivePhase =
                          (st?.phase === 'restarting' || st?.phase === 'error') && isUpToDate ? 'done' : st?.phase;
                        const canSingleUpgrade =
                          Boolean(onUpgradeHost) &&
                          h.online &&
                          (h.connected || h.hasKey) &&
                          (isOutdated || effectivePhase === 'error') &&
                          effectivePhase !== 'connecting' &&
                          effectivePhase !== 'upgrading';
                        return (
                          <div key={h.id} className="batch-host-row">
                            <div className="batch-host-name-wrap">
                              <span className={`dot ${h.online ? 'online' : 'offline'}`} style={{ flexShrink: 0 }} />
                              {h.os === 'windows' ? (
                                <Monitor size={13} color="#60a5fa" style={{ flexShrink: 0 }} />
                              ) : h.os === 'linux' ? (
                                <Server size={13} color="#fb923c" style={{ flexShrink: 0 }} />
                              ) : (
                                <Laptop size={13} color="#a78bfa" style={{ flexShrink: 0 }} />
                              )}
                              <span className="batch-host-name" title={h.name}>
                                {h.name}
                              </span>
                            </div>

                            <div className="batch-host-ver">
                              {curVer ? (
                                isOutdated && targetAgentVer ? (
                                  <span className="batch-ver-diff">
                                    v{curVer} → <b>v{targetAgentVer}</b>
                                  </span>
                                ) : (
                                  <span className="batch-ver-ok">v{curVer}</span>
                                )
                              ) : (
                                <span className="batch-ver-muted">未知版本</span>
                              )}
                            </div>

                            <div className="batch-host-action">
                              {effectivePhase === 'connecting' ? (
                                <span className="batch-status-pill info">
                                  <RefreshCw size={10} className="spin" />
                                  连接中...
                                </span>
                              ) : effectivePhase === 'upgrading' ? (
                                <span className="batch-status-pill info">
                                  <RefreshCw size={10} className="spin" />
                                  下载安装中
                                </span>
                              ) : effectivePhase === 'restarting' ? (
                                <span
                                  className="batch-status-pill ok"
                                  title="安装包已替换，等待被控端重启上线刷新版本"
                                >
                                  <RefreshCw size={10} className="spin" />
                                  重启生效中
                                </span>
                              ) : effectivePhase === 'done' || isUpToDate ? (
                                <span className="batch-status-pill ok">
                                  <Check size={11} />
                                  已是最新
                                </span>
                              ) : effectivePhase === 'error' ? (
                                <button
                                  type="button"
                                  className="btn btn-sm batch-host-btn err"
                                  title={`${st?.detail || '升级失败'}（点击重试）`}
                                  onClick={() => void runUpgradeForHost(h)}
                                >
                                  失败 · 重试
                                </button>
                              ) : !h.online ? (
                                <span className="batch-status-pill muted">离线</span>
                              ) : !h.connected && !h.hasKey ? (
                                <span
                                  className="batch-status-pill warn"
                                  title="尚未保存该主机的访问密钥，请先在侧边栏连接一次"
                                >
                                  待填密钥
                                </span>
                              ) : canSingleUpgrade ? (
                                <button
                                  type="button"
                                  className="btn btn-sm batch-host-btn"
                                  disabled={batchUpgrading}
                                  onClick={() => void runUpgradeForHost(h)}
                                >
                                  <ArrowUpCircle size={11} />
                                  升级
                                </button>
                              ) : (
                                <span className="batch-status-pill muted">--</span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {batchUpgradeFeedback && (
                    <div
                      className={`modal-feedback relay-sync-feedback ${batchUpgradeFeedback.kind}`}
                      style={{ marginTop: 10 }}
                    >
                      {batchUpgradeFeedback.kind === 'ok' && (
                        <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                      )}
                      <span>{batchUpgradeFeedback.text}</span>
                    </div>
                  )}

                  <div className="field-hint" style={{ marginTop: 8, lineHeight: 1.5 }}>
                    所有已保存密钥的在线主机（含未打开标签页的机器）均可并行一键升级，升级后自动保留配置并重启上线。
                  </div>
                </div>
              </>
            )}
          </div>

          <footer className="settings-pane-footer">
            <span className={`settings-dirty-hint ${isDirty || (activeTab === 'relay' && hasPendingSyncHosts) ? 'dirty' : ''}`}>
              {showFooterRelaySync && !syncingRelays && !syncJustSucceeded
                ? '● 中转策略待下发，点右侧「保存并同步」立即生效'
                : isDirty
                ? '● 有尚未保存的更改'
                : vaultSync?.meta.enabled && vaultSync.unlocked
                ? '已开启端到端加密同步 · 更改将自动密文同步至其他设备'
                : '设置保存在本机，未开启同步时不会上传云端'}
            </span>
            <div style={{ display: 'flex', gap: 8, flexShrink: 0 }}>
              <button className="btn" onClick={onClose} disabled={installing || syncingRelays}>
                {syncJustSucceeded ? '关闭' : '取消'}
              </button>
              {showFooterRelaySync ? (
                <>
                  {!syncJustSucceeded && (
                    <button
                      className="btn"
                      disabled={installing || syncingRelays}
                      onClick={() => {
                        onSave(buildCleanedForm());
                        onClose();
                      }}
                      title="仅保存到本机设置，暂不推送到远程主机"
                    >
                      仅保存
                    </button>
                  )}
                  <button
                    type="button"
                    className={`btn ${syncJustSucceeded ? 'relay-footer-sync-btn succeeded' : 'btn-primary relay-footer-sync-btn'}`}
                    disabled={installing || syncingRelays}
                    onClick={() => void handlePushRelaysToConnected()}
                  >
                    {syncJustSucceeded ? (
                      <>
                        <Check size={13} />
                        同步成功
                      </>
                    ) : (
                      <>
                        <RefreshCw size={12} className={syncingRelays ? 'spin' : ''} />
                        {syncingRelays
                          ? syncProgress && syncProgress.total > 0
                            ? `同步中 ${syncProgress.done}/${syncProgress.total}`
                            : '同步中...'
                          : `保存并同步 (${totalSyncableHosts}台)`}
                      </>
                    )}
                  </button>
                </>
              ) : (
                <button
                  className="btn btn-primary"
                  disabled={installing}
                  onClick={() => {
                    onSave(buildCleanedForm());
                    onClose();
                  }}
                >
                  保存配置
                </button>
              )}
            </div>
          </footer>
        </section>
      </div>
    </div>
  );
};

interface AddManualModalProps {
  existingGroups: string[];
  enabledRelays?: RelayEntry[];
  defaultAccessSecret?: string;
  githubRepo?: string;
  initialMode?: 'vps' | 'unraid' | 'macos' | 'lan';
  onOpenRelaySettings?: () => void;
  onAdd: (dev: ManualDevice) => void;
  onClose: () => void;
}

export const AddManualModal: React.FC<AddManualModalProps> = ({
  existingGroups,
  enabledRelays = [],
  defaultAccessSecret = '',
  githubRepo = 'wwintj/wangcontrol',
  initialMode,
  onOpenRelaySettings,
  onAdd,
  onClose,
}) => {
  const normalizedGroups = React.useMemo(() => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const g of existingGroups) {
      const t = (g || '').trim();
      if (!t || seen.has(t.toLowerCase())) continue;
      seen.add(t.toLowerCase());
      out.push(t);
    }
    if (out.length === 0) out.push('Home LAN');
    return out;
  }, [existingGroups]);

  const activeRelays = React.useMemo(
    () => enabledRelays.filter((r) => r.enabled && r.url.trim()),
    [enabledRelays]
  );

  const defaultNewRelays = React.useMemo(
    () => getDefaultNewHostRelays(activeRelays),
    [activeRelays]
  );

  const scopedOnlyCount = activeRelays.length - defaultNewRelays.length;

  const [mode, setMode] = useState<'vps' | 'unraid' | 'macos' | 'lan'>(
    initialMode || (activeRelays.length > 0 ? 'vps' : 'lan')
  );
  const [vpsName, setVpsName] = useState('');
  const [vpsSecret, setVpsSecret] = useState(defaultAccessSecret.trim());
  const [showVpsSec, setShowVpsSec] = useState(false);
  const [copiedVpsCmd, setCopiedVpsCmd] = useState(false);

  const [unraidName, setUnraidName] = useState('');
  const [unraidSecret, setUnraidSecret] = useState(defaultAccessSecret.trim());
  const [showUnraidSec, setShowUnraidSec] = useState(false);
  const [copiedUnraidCmd, setCopiedUnraidCmd] = useState(false);

  const [macName, setMacName] = useState('');
  const [macSecret, setMacSecret] = useState(defaultAccessSecret.trim());
  const [macVirtualDisplay, setMacVirtualDisplay] = useState('auto');
  const [showMacSec, setShowMacSec] = useState(false);
  const [copiedMacCmd, setCopiedMacCmd] = useState(false);

  const [name, setName] = useState('家庭主机');
  const [group, setGroup] = useState(normalizedGroups[0] || 'Home LAN');
  const [groupOpen, setGroupOpen] = useState(false);
  const [groupFiltering, setGroupFiltering] = useState(false);
  const groupBoxRef = React.useRef<HTMLDivElement | null>(null);
  const [host, setHost] = useState('');
  const [port, setPort] = useState(17890);
  const [os, setOs] = useState('windows');
  const [accessSecret, setAccessSecret] = useState('');
  const [showSec, setShowSec] = useState(false);

  const vpsJoinCommand = React.useMemo(
    () =>
      buildNewAgentDeployCommand(defaultNewRelays, githubRepo, {
        name: vpsName,
        accessSecret: vpsSecret,
        group: 'Overseas VPS',
      }),
    [defaultNewRelays, githubRepo, vpsName, vpsSecret]
  );

  const unraidJoinCommand = React.useMemo(
    () =>
      buildUnraidDeployCommand(defaultNewRelays, githubRepo, {
        name: unraidName,
        accessSecret: unraidSecret,
        group: 'Unraid',
      }),
    [defaultNewRelays, githubRepo, unraidName, unraidSecret]
  );

  const macJoinCommand = React.useMemo(
    () =>
      buildMacAgentDeployCommand(defaultNewRelays, githubRepo, {
        name: macName,
        accessSecret: macSecret,
        group: 'Home LAN',
        virtualDisplay: macVirtualDisplay,
      }),
    [defaultNewRelays, githubRepo, macName, macSecret, macVirtualDisplay]
  );

  const handleCopyMacCmd = async () => {
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(macJoinCommand);
      } else {
        await navigator.clipboard.writeText(macJoinCommand);
      }
      setCopiedMacCmd(true);
      window.setTimeout(() => setCopiedMacCmd(false), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyUnraidCmd = async () => {
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(unraidJoinCommand);
      } else {
        await navigator.clipboard.writeText(unraidJoinCommand);
      }
      setCopiedUnraidCmd(true);
      window.setTimeout(() => setCopiedUnraidCmd(false), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleCopyVpsCmd = async () => {
    if (activeRelays.length === 0) return;
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(vpsJoinCommand);
      } else {
        await navigator.clipboard.writeText(vpsJoinCommand);
      }
      setCopiedVpsCmd(true);
      window.setTimeout(() => setCopiedVpsCmd(false), 2200);
    } catch {
      // ignore clipboard errors
    }
  };

  useEffect(() => {
    if (!groupOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (groupBoxRef.current && groupBoxRef.current.contains(e.target as Node)) return;
      setGroupOpen(false);
      setGroupFiltering(false);
    };
    window.addEventListener('mousedown', onMouseDown);
    return () => window.removeEventListener('mousedown', onMouseDown);
  }, [groupOpen]);

  const trimmedGroup = group.trim();
  const matchedGroups = React.useMemo(() => {
    if (!groupFiltering || !trimmedGroup) return normalizedGroups;
    const q = trimmedGroup.toLowerCase();
    return normalizedGroups.filter((g) => g.toLowerCase().includes(q));
  }, [normalizedGroups, groupFiltering, trimmedGroup]);

  const exactGroupExists = Boolean(
    trimmedGroup && normalizedGroups.some((g) => g.toLowerCase() === trimmedGroup.toLowerCase())
  );

  const submit = () => {
    if (!host.trim()) return;
    onAdd({
      id: `manual-${Date.now()}`,
      name: name.trim() || host.trim(),
      group: group.trim() || 'Home LAN',
      host: host.trim(),
      port: port || 17890,
      os,
      accessSecret: accessSecret.trim() || undefined,
    });
    onClose();
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 600, maxWidth: '94vw' }}>
        <div className="modal-title" style={{ marginBottom: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
            <span className="settings-nav-icon blue">
              <Plus size={14} />
            </span>
            <span>添加主机</span>
          </div>
          <button className="btn btn-icon" onClick={onClose} title="关闭" aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        <div className="add-host-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'vps'}
            className={`add-host-tab ${mode === 'vps' ? 'active' : ''}`}
            onClick={() => setMode('vps')}
          >
            <Globe size={13} />
            <span>公网 VPS</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'unraid'}
            className={`add-host-tab ${mode === 'unraid' ? 'active' : ''}`}
            onClick={() => setMode('unraid')}
          >
            <HardDrive size={13} />
            <span>UNRAID 主机</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'macos'}
            className={`add-host-tab ${mode === 'macos' ? 'active' : ''}`}
            onClick={() => setMode('macos')}
          >
            <Laptop size={13} />
            <span>macOS 主机</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'lan'}
            className={`add-host-tab ${mode === 'lan' ? 'active' : ''}`}
            onClick={() => setMode('lan')}
          >
            <Monitor size={13} />
            <span>局域网直连</span>
          </button>
        </div>

        {mode === 'vps' ? (
          <>
            <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
              默认开启<b>公网直连优先（TCP 17890 端到端加密）</b>，遇安全组拦截或动态 IP 时自动无缝回退中转，免域名/证书，Debian / Ubuntu 粘贴回车 10 秒自动上线。
            </div>

            {activeRelays.length === 0 ? (
              <div className="settings-group-card" style={{ marginBottom: 12 }}>
                <div className="modal-feedback err" style={{ marginTop: 0, marginBottom: 10 }}>
                  当前尚未启用任何中转 VPS，建议先配置至少 1 台中转节点用于发现上线与自动容灾兜底。
                </div>
                {onOpenRelaySettings && (
                  <button type="button" className="btn btn-primary btn-sm" onClick={onOpenRelaySettings}>
                    <Globe size={13} />
                    去配置第一台中转 VPS
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="settings-group-card" style={{ marginBottom: 12 }}>
                  <div className="vps-relay-pill-list">
                    <span className="vps-relay-pill-label">
                      {defaultNewRelays.length > 0
                        ? `自动挂载中转（${defaultNewRelays.length} 台全局容灾）：`
                        : '当前全部中转均设为「仅指定主机」（新主机默认仅公网直连）：'}
                    </span>
                    {defaultNewRelays.map((r, i) => (
                      <span key={r.id} className="badge badge-blue">
                        {r.name.trim() || `中转 #${i + 1}`}
                      </span>
                    ))}
                    {scopedOnlyCount > 0 && (
                      <span className="badge badge-muted" title="仅指定主机的专用中转不会自动写入新主机安装命令">
                        已跳过 {scopedOnlyCount} 台专用中转
                      </span>
                    )}
                  </div>

                  <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
                    <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                      <label>主机备注名（可选）</label>
                      <input
                        value={vpsName}
                        onChange={(e) => setVpsName(e.target.value)}
                        placeholder="留空自动使用服务器名"
                      />
                    </div>
                    <div className="field" style={{ flex: 1.35, marginBottom: 0 }}>
                      <label>访问密钥（可选，留空自动生成）</label>
                      <div className="secret-input-row">
                        <input
                          style={{
                            flex: 1,
                            fontFamily: showVpsSec ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined,
                          }}
                          type={showVpsSec ? 'text' : 'password'}
                          value={vpsSecret}
                          onChange={(e) => setVpsSecret(e.target.value)}
                          placeholder="留空由脚本随机生成"
                        />
                        <button
                          type="button"
                          className="btn btn-sm"
                          title={showVpsSec ? '隐藏' : '显示'}
                          onClick={() => setShowVpsSec((v) => !v)}
                        >
                          {showVpsSec ? <EyeOff size={12} /> : <Eye size={12} />}
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          title="随机生成 16 位密钥"
                          onClick={() => {
                            setVpsSecret(generateRandomSecret(8));
                            setShowVpsSec(true);
                          }}
                        >
                          <Sparkles size={12} color="#60a5fa" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="settings-group-card" style={{ marginBottom: 10 }}>
                  <div className="settings-card-header" style={{ marginBottom: 8 }}>
                    <div className="settings-card-title">新 VPS 一键接入命令</div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm vps-copy-cmd-btn"
                      onClick={() => void handleCopyVpsCmd()}
                    >
                      {copiedVpsCmd ? <Check size={13} /> : <Copy size={13} />}
                      <span>{copiedVpsCmd ? '已复制命令' : '一键复制安装命令'}</span>
                    </button>
                  </div>
                  <pre className="vps-cmd-preview">{vpsJoinCommand}</pre>
                  <div className="field-hint" style={{ marginTop: 6, marginBottom: 0 }}>
                    粘贴到任意新 Linux VPS 终端回车即可；完成后设备自动出现在左侧「公网 VPS」分组（自带实时监控、Root 终端与全盘文件）。
                  </div>
                </div>
              </>
            )}

            <div className="modal-footer" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              {onOpenRelaySettings ? (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={onOpenRelaySettings}
                  title="仅在需要新建中转桥接节点时才进入中转 VPS 配置"
                >
                  <Globe size={12} />
                  需要新建中转服务器？前往配置
                </button>
              ) : (
                <span />
              )}
              <button type="button" className="btn" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        ) : mode === 'unraid' ? (
          <>
            <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
              专用于自己或朋友家的 <b>UNRAID OS</b>：持久化在 U 盘 <code>/boot/config/plugins/wangcontrol</code>，实时流量走内存<b>零 U 盘损耗</b>，阵列未启动也在线；连上后支持 Root 终端、文件管理、以及<b>一键穿透打开对方局域网 UNRAID / 爱快 / 光猫后台</b>！
            </div>

            <div className="settings-group-card" style={{ marginBottom: 12 }}>
              {defaultNewRelays.length > 0 ? (
                <div className="vps-relay-pill-list">
                  <span className="vps-relay-pill-label">自动挂载中转（{defaultNewRelays.length} 台穿透，免公网 IP）：</span>
                  {defaultNewRelays.map((r, i) => (
                    <span key={r.id} className="badge badge-blue">
                      {r.name.trim() || `中转 #${i + 1}`}
                    </span>
                  ))}
                  {scopedOnlyCount > 0 && (
                    <span className="badge badge-muted">已跳过 {scopedOnlyCount} 台专用中转</span>
                  )}
                </div>
              ) : (
                <div className="field-hint" style={{ marginTop: 0, marginBottom: 8 }}>
                  {scopedOnlyCount > 0
                    ? `当前 ${scopedOnlyCount} 台中转均设为「仅指定主机」，新 UNRAID 暂仅启用局域网直连，上线后可按需在中转设置中勾选。`
                    : '当前未配置中转 VPS，将仅启用局域网直连；如需远程连朋友家 UNRAID，建议先配置 1 台中转节点。'}
                </div>
              )}

              <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label>UNRAID 备注名（可选）</label>
                  <input
                    value={unraidName}
                    onChange={(e) => setUnraidName(e.target.value)}
                    placeholder="如 我家-UNRAID / 朋友家-UNRAID"
                  />
                </div>
                <div className="field" style={{ flex: 1.25, marginBottom: 0 }}>
                  <label>访问密钥（可选，留空自动生成）</label>
                  <div className="secret-input-row">
                    <input
                      style={{
                        flex: 1,
                        fontFamily: showUnraidSec ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined,
                      }}
                      type={showUnraidSec ? 'text' : 'password'}
                      value={unraidSecret}
                      onChange={(e) => setUnraidSecret(e.target.value)}
                      placeholder="留空由脚本随机生成"
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      title={showUnraidSec ? '隐藏' : '显示'}
                      onClick={() => setShowUnraidSec((v) => !v)}
                    >
                      {showUnraidSec ? <EyeOff size={12} /> : <Eye size={12} />}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      title="随机生成 16 位密钥"
                      onClick={() => {
                        setUnraidSecret(generateRandomSecret(8));
                        setShowUnraidSec(true);
                      }}
                    >
                      <Sparkles size={12} color="#fb923c" />
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <div className="settings-group-card" style={{ marginBottom: 10 }}>
              <div className="settings-card-header" style={{ marginBottom: 8 }}>
                <div className="settings-card-title">UNRAID 一键安装命令（国内自动加速）</div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm vps-copy-cmd-btn"
                  onClick={() => void handleCopyUnraidCmd()}
                >
                  {copiedUnraidCmd ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedUnraidCmd ? '已复制命令' : '一键复制安装命令'}</span>
                </button>
              </div>
              <pre className="vps-cmd-preview">{unraidJoinCommand}</pre>
              <div className="field-hint" style={{ marginTop: 6, marginBottom: 0 }}>
                打开 UNRAID 网页右上角 <code>&gt;_</code> 终端粘贴回车即可；装完 10 秒后自动出现在左侧「UNRAID」分组，重启 UNRAID 永不丢失，且支持在此客户端内一键远程升级。
              </div>
            </div>

            <div className="modal-footer" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              {activeRelays.length === 0 && onOpenRelaySettings ? (
                <button type="button" className="btn btn-sm" onClick={onOpenRelaySettings}>
                  <Globe size={12} />
                  去配置中转 VPS（穿透朋友家）
                </button>
              ) : (
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  支持 UNRAID 6.x / 7.x（x86_64）· 随时可用 <code>wangcontrol-ctl</code> 管理
                </span>
              )}
              <button type="button" className="btn" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        ) : mode === 'macos' ? (
          <>
            <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
              专为 <b>Apple Silicon M 芯片 Mac / 无显示器 Mac mini</b> 与 Intel Mac 打造：内置原生 <b>ScreenCaptureKit + VideoToolbox</b> 硬件零拷贝（H.264/H.265，免装 FFmpeg），支持<b>动态虚拟显示器</b>与顶部菜单栏状态图标，可与主控端同机共存。
            </div>

            <div className="settings-group-card" style={{ marginBottom: 12 }}>
              {defaultNewRelays.length > 0 ? (
                <div className="vps-relay-pill-list">
                  <span className="vps-relay-pill-label">自动挂载中转（{defaultNewRelays.length} 台穿透，局域网仍优先直连）：</span>
                  {defaultNewRelays.map((r, i) => (
                    <span key={r.id} className="badge badge-blue">
                      {r.name.trim() || `中转 #${i + 1}`}
                    </span>
                  ))}
                  {scopedOnlyCount > 0 && (
                    <span className="badge badge-muted">已跳过 {scopedOnlyCount} 台专用中转</span>
                  )}
                </div>
              ) : (
                <div className="field-hint" style={{ marginTop: 0, marginBottom: 8 }}>
                  {scopedOnlyCount > 0
                    ? `当前 ${scopedOnlyCount} 台中转均设为「仅指定主机」，新 Mac 将优先局域网直连，上线后可按需在中转设置中勾选。`
                    : '当前未配置中转 VPS，将自动启用局域网直连发现；如需外网远程连回这台 Mac，建议先配置至少 1 台中转节点。'}
                </div>
              )}

              <div style={{ display: 'flex', gap: 10, marginTop: 10 }}>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label>Mac 备注名（可选）</label>
                  <input
                    value={macName}
                    onChange={(e) => setMacName(e.target.value)}
                    placeholder="如 M4-Mac-mini / 办公室Mac"
                  />
                </div>
                <div className="field" style={{ flex: 1.25, marginBottom: 0 }}>
                  <label>访问密钥（可选，留空随机生成）</label>
                  <div className="secret-input-row">
                    <input
                      style={{
                        flex: 1,
                        fontFamily: showMacSec ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined,
                      }}
                      type={showMacSec ? 'text' : 'password'}
                      value={macSecret}
                      onChange={(e) => setMacSecret(e.target.value)}
                      placeholder="留空由脚本随机生成"
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      title={showMacSec ? '隐藏' : '显示'}
                      onClick={() => setShowMacSec((v) => !v)}
                    >
                      {showMacSec ? <EyeOff size={12} /> : <Eye size={12} />}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      title="随机生成 16 位密钥"
                      onClick={() => {
                        setMacSecret(generateRandomSecret(8));
                        setShowMacSec(true);
                      }}
                    >
                      <Sparkles size={12} color="#a78bfa" />
                    </button>
                  </div>
                </div>
              </div>

              <div className="field" style={{ marginTop: 10, marginBottom: 0 }}>
                <label>无显示器 Mac mini 虚拟显示器模式（安装后随时可在顶部菜单栏切换）</label>
                <select value={macVirtualDisplay} onChange={(e) => setMacVirtualDisplay(e.target.value)}>
                  <option value="auto">自动（无物理显示器时自动创建 1080p HiDPI 虚拟屏）</option>
                  <option value="1920x1080">强制开启 1920×1080 (HiDPI 1080p)</option>
                  <option value="2560x1440">强制开启 2560×1440 (HiDPI 2K)</option>
                  <option value="3840x2160">强制开启 3840×2160 (4K)</option>
                  <option value="off">关闭（仅使用物理显示器 / 显卡欺骗器）</option>
                </select>
              </div>
            </div>

            <div className="settings-group-card" style={{ marginBottom: 10 }}>
              <div className="settings-card-header" style={{ marginBottom: 8 }}>
                <div className="settings-card-title">macOS 被控端一键安装命令（自动识别 M 芯片 / Intel）</div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm vps-copy-cmd-btn"
                  onClick={() => void handleCopyMacCmd()}
                >
                  {copiedMacCmd ? <Check size={13} /> : <Copy size={13} />}
                  <span>{copiedMacCmd ? '已复制命令' : '一键复制安装命令'}</span>
                </button>
              </div>
              <pre className="vps-cmd-preview">{macJoinCommand}</pre>
              <div className="field-hint" style={{ marginTop: 6, marginBottom: 0 }}>
                在目标 Mac 的终端粘贴回车即可（免 <code>sudo</code>、零依赖）；首次安装后请在系统设置中勾选「<b>屏幕录制</b>」与「<b>辅助功能</b>」权限，顶部菜单栏变绿灯后即自动上线。
              </div>
            </div>

            <div className="modal-footer" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
              {activeRelays.length === 0 && onOpenRelaySettings ? (
                <button type="button" className="btn btn-sm" onClick={onOpenRelaySettings}>
                  <Globe size={12} />
                  去配置中转 VPS（外网穿透）
                </button>
              ) : (
                <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                  支持 macOS 12.3+（M 芯片 / Intel）· 随时可用 <code>wangcontrol-agent-ctl</code> 或菜单栏管理
                </span>
              )}
              <button type="button" className="btn" onClick={onClose}>
                关闭
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
              用于手动录入局域网内或跨子网固定 IP 直连主机（同一网段主机通常点击「扫描局域网」即可自动发现）。
            </div>

            <div className="settings-group-card" style={{ marginBottom: 12 }}>
              <div style={{ display: 'flex', gap: 10 }}>
                <div className="field" style={{ flex: 1 }}>
                  <label>设备备注名称</label>
                  <input value={name} onChange={(e) => setName(e.target.value)} placeholder="如 UNRAID-Win11 / 家庭主力机" />
                </div>
                <div className="field" style={{ flex: 1 }}>
                  <label>设备分组（可选已有或输入新建）</label>
                  <div className="group-combobox" ref={groupBoxRef}>
                    <input
                      className="group-combobox-input"
                      value={group}
                      onFocus={() => {
                        setGroupOpen(true);
                        setGroupFiltering(false);
                      }}
                      onChange={(e) => {
                        setGroup(e.target.value);
                        setGroupOpen(true);
                        setGroupFiltering(true);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape' && groupOpen) {
                          e.stopPropagation();
                          setGroupOpen(false);
                          setGroupFiltering(false);
                        }
                      }}
                      placeholder="选择已有分组或输入新建"
                    />
                    <button
                      type="button"
                      className={`group-combobox-toggle ${groupOpen ? 'open' : ''}`}
                      tabIndex={-1}
                      title={groupOpen ? '收起分组列表' : '选择已有分组'}
                      onClick={() => {
                        setGroupOpen((v) => !v);
                        setGroupFiltering(false);
                      }}
                    >
                      <ChevronDown size={14} />
                    </button>
                    {groupOpen && (
                      <div className="group-combobox-menu">
                        {matchedGroups.map((g) => {
                          const selected = g.toLowerCase() === trimmedGroup.toLowerCase();
                          return (
                            <button
                              key={g}
                              type="button"
                              className={`group-combobox-option ${selected ? 'selected' : ''}`}
                              onClick={() => {
                                setGroup(g);
                                setGroupOpen(false);
                                setGroupFiltering(false);
                              }}
                            >
                              <span className="group-combobox-option-text">{g}</span>
                              {selected && <Check size={13} color="#60a5fa" style={{ flexShrink: 0 }} />}
                            </button>
                          );
                        })}
                        {trimmedGroup && !exactGroupExists && (
                          <>
                            {matchedGroups.length > 0 && <div className="card-menu-divider" />}
                            <button
                              type="button"
                              className="group-combobox-option create"
                              onClick={() => {
                                setGroup(trimmedGroup);
                                setGroupOpen(false);
                                setGroupFiltering(false);
                              }}
                            >
                              <Plus size={13} style={{ flexShrink: 0 }} />
                              <span className="group-combobox-option-text">新建分组「{trimmedGroup}」</span>
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div style={{ display: 'flex', gap: 10 }}>
                <div className="field" style={{ flex: 2, marginBottom: 0 }}>
                  <label>IP 地址或域名</label>
                  <input
                    autoFocus
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }}
                    value={host}
                    onChange={(e) => setHost(e.target.value)}
                    placeholder="例如 192.168.8.110 或域名"
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') submit();
                    }}
                  />
                </div>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label>端口</label>
                  <input type="number" value={port} onChange={(e) => setPort(Number(e.target.value))} />
                </div>
              </div>
            </div>

            <div className="field">
              <label>目标系统</label>
              <div className="option-card-grid compact" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
                <button
                  type="button"
                  className={`option-card compact ${os === 'windows' ? 'selected' : ''}`}
                  onClick={() => setOs('windows')}
                >
                  <Monitor size={15} color="#60a5fa" />
                  <span>Windows</span>
                </button>
                <button
                  type="button"
                  className={`option-card compact ${os === 'linux' ? 'selected' : ''}`}
                  onClick={() => setOs('linux')}
                >
                  <Server size={15} color="#fb923c" />
                  <span>Ubuntu / Linux</span>
                </button>
                <button
                  type="button"
                  className={`option-card compact ${os === 'darwin' ? 'selected' : ''}`}
                  onClick={() => setOs('darwin')}
                >
                  <Laptop size={15} color="#a78bfa" />
                  <span>macOS</span>
                </button>
              </div>
            </div>

            <div className="field" style={{ marginBottom: 0 }}>
              <label>独立访问密钥（可选，留空使用全局默认密钥）</label>
              <div className="secret-input-row">
                <input
                  style={{ flex: 1 }}
                  type={showSec ? 'text' : 'password'}
                  value={accessSecret}
                  onChange={(e) => setAccessSecret(e.target.value)}
                  placeholder="若该主机使用了不同的 access_secret 可在此填写"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') submit();
                  }}
                />
                <button type="button" className="btn btn-sm" onClick={() => setShowSec((v) => !v)}>
                  {showSec ? <EyeOff size={13} /> : <Eye size={13} />}
                  {showSec ? '隐藏' : '显示'}
                </button>
              </div>
            </div>

            <div className="modal-footer">
              <button className="btn" onClick={onClose}>取消</button>
              <button className="btn btn-primary" disabled={!host.trim()} onClick={submit}>
                添加并保存
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
};

interface PasswordPromptModalProps {
  deviceName: string;
  initialSecret?: string;
  defaultSecret?: string;
  secretSource?: 'device' | 'default' | 'none';
  editOnly?: boolean;
  canRotateRemote?: boolean;
  onRotateRemoteSecret?: (newSecret: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  onConfirm: (secret: string, rememberDevice: boolean) => void;
  onClose: () => void;
}

export const PasswordPromptModal: React.FC<PasswordPromptModalProps> = ({
  deviceName,
  initialSecret = '',
  defaultSecret = '',
  secretSource = 'none',
  editOnly = false,
  canRotateRemote = false,
  onRotateRemoteSecret,
  onConfirm,
  onClose,
}) => {
  const [secret, setSecret] = useState(initialSecret);
  const [remember, setRemember] = useState(true);
  const [showPlain, setShowPlain] = useState(false);
  const [copied, setCopied] = useState(false);
  const [syncToRemote, setSyncToRemote] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err' | 'info'; text: string } | null>(null);

  const handleGenerate = () => {
    const fresh = generateRandomSecret(8);
    setSecret(fresh);
    setShowPlain(true);
    setFeedback(null);
    if (canRotateRemote) {
      setSyncToRemote(true);
    }
  };

  const handleCopy = async () => {
    const val = secret.trim();
    if (!val) return;
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(val);
      } else {
        await navigator.clipboard.writeText(val);
      }
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const submit = async () => {
    if (rotating) return;
    const trimmed = secret.trim();
    if (!editOnly && !trimmed) return;

    if (editOnly && syncToRemote && canRotateRemote && onRotateRemoteSecret) {
      if (trimmed.length < 6) {
        setFeedback({ kind: 'err', text: '同步修改远程密钥时，新密钥长度不能少于 6 位' });
        return;
      }
      setRotating(true);
      setFeedback({ kind: 'info', text: '正在通过 E2EE 加密通道同步更新远程主机密钥...' });
      try {
        const res = await onRotateRemoteSecret(trimmed);
        if (!res.ok) {
          const rawErr = res.error || '远程主机拒绝更新';
          const friendly = rawErr.includes('unsupported control op')
            ? '远程被控端版本较旧，不支持在线改密。请先点工具栏「升级被控端」升级到 v0.4.0，或取消下方勾选仅保存本机密钥。'
            : rawErr;
          setFeedback({ kind: 'err', text: friendly });
          setRotating(false);
          return;
        }
        setFeedback({ kind: 'ok', text: res.message || '远程主机与本机 Mac 密钥均已同步更新 ✓' });
        setRotating(false);
        window.setTimeout(() => {
          onConfirm(trimmed, true);
        }, 700);
      } catch (e) {
        setFeedback({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
        setRotating(false);
      }
      return;
    }

    onConfirm(trimmed, remember);
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 460 }}>
        <div className="modal-title">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {editOnly ? `设备密钥管理 — ${deviceName}` : `密钥连接 — ${deviceName}`}
            </span>
          </div>
          <button className="btn btn-icon" onClick={onClose} disabled={rotating} title="关闭" aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        {editOnly ? (
          <div className="secret-status-row">
            {secretSource === 'device' ? (
              <span className="badge badge-green">
                <ShieldCheck size={11} />
                当前使用：设备独立密钥
              </span>
            ) : secretSource === 'default' ? (
              <span className="badge badge-amber">
                尚未保存独立密钥（下方预填了全局默认密钥）
              </span>
            ) : (
              <span className="badge badge-muted">尚未设置密钥</span>
            )}
            {canRotateRemote && (
              <span className="badge badge-purple">已在线 · 支持远程同步改密</span>
            )}
          </div>
        ) : (
          <div className="modal-feedback info" style={{ marginTop: 0, marginBottom: 14 }}>
            该设备尚未保存访问密钥，请粘贴安装被控端时生成的 Access Secret（连接后会自动记住，无需重复输入）。
          </div>
        )}

        <div className="field">
          <label>端到端访问密钥（与被控机上的 Access Secret 一致）</label>
          <div className="secret-input-row">
            <input
              style={{ flex: 1, fontFamily: showPlain ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined }}
              type={showPlain ? 'text' : 'password'}
              autoFocus
              disabled={rotating}
              placeholder={editOnly ? '留空保存则清除此设备的独立密钥' : '请输入连接密钥'}
              value={secret}
              onChange={(e) => {
                setSecret(e.target.value);
                setFeedback(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void submit();
              }}
            />
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setShowPlain((v) => !v)}
              title={showPlain ? '隐藏密钥' : '明文显示密钥'}
              disabled={rotating}
            >
              {showPlain ? <EyeOff size={13} /> : <Eye size={13} />}
              {showPlain ? '隐藏' : '显示'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void handleCopy()}
              title="复制当前密钥"
              disabled={!secret.trim() || rotating}
            >
              {copied ? <Check size={13} color="#34d399" /> : <Copy size={13} />}
              {copied ? '已复制' : '复制'}
            </button>
          </div>

          {!editOnly && defaultSecret && (
            <div className="secret-quick-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setSecret(defaultSecret);
                  setFeedback(null);
                }}
                disabled={rotating}
                title="如果这台主机使用了与你设置中相同的全局默认访问密钥，可点击一键填入"
              >
                <Shield size={12} color="#60a5fa" />
                填入全局默认密钥
              </button>
              <span className="field-hint" style={{ margin: 0 }}>
                仅在该主机确实共用了默认密钥时点击
              </span>
            </div>
          )}

          {editOnly && (
            <div className="secret-quick-actions">
              <button
                type="button"
                className="btn btn-sm"
                onClick={handleGenerate}
                disabled={rotating}
                title="生成 16 位随机高强度加密密钥"
              >
                <Sparkles size={12} color="#60a5fa" />
                随机生成新密钥
              </button>
              <span className="field-hint" style={{ margin: 0 }}>
                {canRotateRemote
                  ? '生成后可直接一键同步到远程电脑，无需去被控机手动改密'
                  : '未连接时生成的密钥可点「复制」粘贴到被控机上'}
              </span>
            </div>
          )}

          {!editOnly && (
            <div className="field-hint">
              此密钥将与被控机做端到端加密校验；以后想查看或改密可点设备卡片「⋯」或右键卡片。
            </div>
          )}
        </div>

        {editOnly && canRotateRemote && (
          <label className="sync-remote-toggle">
            <input
              type="checkbox"
              checked={syncToRemote}
              disabled={rotating || !secret.trim()}
              onChange={(e) => {
                setSyncToRemote(e.target.checked);
                setFeedback(null);
              }}
            />
            <div>
              <div style={{ color: 'var(--text-primary)', fontWeight: 500 }}>
                同时同步修改远程主机密码
              </div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                通过当前 E2EE 加密连接下发新密钥并写入远程配置，立即生效且不断开当前画面
              </div>
            </div>
          </label>
        )}

        {editOnly && !canRotateRemote && (
          <div className="field-hint" style={{ marginTop: 4 }}>
            提示：当前未连接该设备，保存后仅更新本机 Mac 记住的密钥；如需一键远程同步改密，请先连接设备后再点「修改设备密钥」。
          </div>
        )}

        {feedback && (
          <div
            className={`modal-feedback ${feedback.kind}`}
          >
            {feedback.text}
          </div>
        )}

        {!editOnly && (
          <label
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 12,
              color: 'var(--text-secondary)',
              cursor: 'pointer',
              marginTop: 8,
            }}
          >
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            记住此设备的连接密钥（下次点击直接连接）
          </label>
        )}

        <div className="modal-footer">
          <button className="btn" onClick={onClose} disabled={rotating}>取消</button>
          <button
            className="btn btn-primary"
            disabled={rotating || (!editOnly && !secret.trim()) || (editOnly && syncToRemote && !secret.trim())}
            onClick={() => void submit()}
          >
            {rotating ? (
              <>
                <RefreshCw size={12} className="spin" />
                正在同步...
              </>
            ) : editOnly ? (
              syncToRemote && canRotateRemote ? '保存并同步到远程' : '保存本机密钥'
            ) : (
              '立即连接'
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

interface RenameDeviceModalProps {
  device: DeviceInfo;
  isConnected: boolean;
  hasSavedKey: boolean;
  onRename: (device: DeviceInfo, newName: string) => Promise<AgentRenameOutcome>;
  onOpenSecret?: () => void;
  onOpenUpdate?: () => void;
  onClose: () => void;
}

// Remote Device Rename Modal (Explicit X / Cancel dismissal only; never backdrop-close or Escape-close)
export const RenameDeviceModal: React.FC<RenameDeviceModalProps> = ({
  device,
  isConnected,
  hasSavedKey,
  onRename,
  onOpenSecret,
  onOpenUpdate,
  onClose,
}) => {
  const [name, setName] = useState(device.name || '');
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'err' | 'ok'; text: string; unsupported?: boolean } | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const el = inputRef.current;
    if (el) {
      el.focus();
      el.select();
    }
  }, []);

  const trimmed = name.trim();
  const unchanged = trimmed === (device.name || '').trim();
  const isManualOnlyWithoutKey = device.source === 'manual' && !isConnected && !hasSavedKey;
  const needsKeyFirst = !isConnected && !hasSavedKey && device.source !== 'manual';

  const submit = async () => {
    if (saving) return;
    if (!trimmed) {
      setFeedback({ kind: 'err', text: '请输入新的主机名称' });
      return;
    }
    if (Array.from(trimmed).length > 64) {
      setFeedback({ kind: 'err', text: '主机名称不能超过 64 个字符' });
      return;
    }
    if (unchanged) {
      onClose();
      return;
    }
    setSaving(true);
    setFeedback(null);
    try {
      const res = await onRename(device, trimmed);
      if (res.ok) {
        onClose();
      } else {
        setFeedback({
          kind: 'err',
          text: res.error || '重命名失败，请稍后重试',
          unsupported: res.unsupported,
        });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 432 }}>
        <div className="modal-title" style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <span className="settings-nav-icon blue">
              <Pencil size={14} />
            </span>
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              重命名主机
            </span>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            onClick={() => !saving && onClose()}
            disabled={saving}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>

        <div className="settings-pane-sub" style={{ marginBottom: 14 }}>
          当前名称：<strong style={{ color: 'var(--text-primary)' }}>{device.name}</strong>
          {device.os ? ` · ${device.os === 'windows' ? 'Windows' : device.os === 'linux' ? 'Linux' : device.os}` : ''}
        </div>

        <div className="field" style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 6 }}>
            <label style={{ marginBottom: 0 }}>新主机名称</label>
            <span
              style={{
                fontSize: 11,
                color: Array.from(trimmed).length > 64 ? '#f87171' : 'var(--text-muted)',
                fontVariantNumeric: 'tabular-nums',
              }}
            >
              {Array.from(trimmed).length}/64
            </span>
          </div>
          <input
            ref={inputRef}
            type="text"
            maxLength={64}
            disabled={saving || needsKeyFirst}
            placeholder="例如 TW-2、SG1、Home-Win11"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (feedback) setFeedback(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !needsKeyFirst) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </div>

        <div className="field-hint" style={{ marginTop: 2, marginBottom: 10 }}>
          {needsKeyFirst ? (
            <span>尚未保存此主机访问密钥，请先设置密钥或连接一次后再一键远程改名。</span>
          ) : isManualOnlyWithoutKey ? (
            <span>当前未保存访问密钥，确认后将更新本机列表中的显示名称。</span>
          ) : isConnected ? (
            <span>将通过当前端到端加密连接直接写入远程主机配置，实时同步到所有控制端且不中断当前会话。</span>
          ) : (
            <span>将静默建立端到端加密通道写入远程主机配置，无需打开标签页或重启服务，全端实时生效。</span>
          )}
        </div>

        {needsKeyFirst && onOpenSecret && (
          <div style={{ marginBottom: 10 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                onClose();
                onOpenSecret();
              }}
            >
              去设置此设备密钥
            </button>
          </div>
        )}

        {feedback && (
          <div className={`modal-feedback ${feedback.kind}`} style={{ marginTop: 0, marginBottom: 10 }}>
            <div>{feedback.text}</div>
            {feedback.unsupported && onOpenUpdate && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    onClose();
                    onOpenUpdate();
                  }}
                >
                  <ArrowUpCircle size={12} />
                  打开软件更新一键升级主机
                </button>
              </div>
            )}
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: 112, justifyContent: 'center' }}
            disabled={saving || needsKeyFirst || !trimmed || Array.from(trimmed).length > 64}
            onClick={() => void submit()}
          >
            {saving ? (
              <>
                <RefreshCw size={12} className="spin" />
                保存中...
              </>
            ) : (
              '确认重命名'
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

interface RelayRoleSwitchModalProps {
  device: DeviceInfo;
  isConnected: boolean;
  hasSavedKey: boolean;
  enabledRelays: RelayEntry[];
  matchedSelfRelay?: RelayEntry | null;
  connectedHostsCount: number;
  onInspectRelayEnv?: (device: DeviceInfo, signal?: AbortSignal) => Promise<RelayEnvInspectOutcome>;
  onSwitchRole: (
    device: DeviceInfo,
    opts: {
      action: 'promote' | 'demote';
      domain?: string;
      relayPort?: number;
      relaySecret?: string;
      certPath?: string;
      keyPath?: string;
    }
  ) => Promise<RelayRoleSwitchOutcome>;
  onSyncAllConnected?: () => Promise<{ succeeded: string[]; failed: Array<{ name: string; error: string }> }>;
  onOpenSecret?: () => void;
  onOpenUpdate?: () => void;
  onClose: () => void;
}

function normalizeHostSlug(name: string): string {
  const cleaned = (name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'relay';
}

function certCoversDomain(cert: DetectedCert, rawDomain: string): boolean {
  const dom = (rawDomain || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, '')
    .replace(/\/.*$/, '');
  if (!dom) return false;
  const cd = cert.domain.trim().toLowerCase();
  if (cd === dom) return true;
  if (cd.startsWith('*.')) {
    const suffix = cd.slice(1); // ".example.com"
    if (dom.endsWith(suffix)) {
      const prefix = dom.slice(0, dom.length - suffix.length);
      return prefix.length > 0 && !prefix.includes('.');
    }
  }
  return false;
}

export const RelayRoleSwitchModal: React.FC<RelayRoleSwitchModalProps> = ({
  device,
  isConnected,
  hasSavedKey,
  enabledRelays,
  matchedSelfRelay,
  connectedHostsCount,
  onInspectRelayEnv,
  onSwitchRole,
  onSyncAllConnected,
  onOpenSecret,
  onOpenUpdate,
  onClose,
}) => {
  const [isDemote] = useState(() => Boolean(device.is_relay_host));
  const [domain, setDomain] = useState('');
  const [relayPort, setRelayPort] = useState(17880);
  const [relaySecret, setRelaySecret] = useState(() => generateRandomSecret(16));
  const [showSec, setShowSec] = useState(false);
  const [envLoading, setEnvLoading] = useState(false);
  const [envInfo, setEnvInfo] = useState<RelayEnvInfo | null>(null);
  const [envUnsupported, setEnvUnsupported] = useState(false);
  const [envError, setEnvError] = useState('');
  const [inspectAttempt, setInspectAttempt] = useState(0);
  const [selectedCert, setSelectedCert] = useState<DetectedCert | null>(null);
  const domainTouchedRef = useRef(false);
  const latestDeviceRef = useRef(device);
  latestDeviceRef.current = device;
  const latestInspectRef = useRef(onInspectRelayEnv);
  latestInspectRef.current = onInspectRelayEnv;
  const [working, setWorking] = useState(false);
  const [syncingAll, setSyncingAll] = useState(false);
  const [syncResult, setSyncResult] = useState<string>('');
  const [doneResult, setDoneResult] = useState<RelayRoleSwitchOutcome | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err' | 'info'; text: string; unsupported?: boolean } | null>(
    null
  );

  const needsKeyFirst = !isConnected && !hasSavedKey;

  // Stabilize probe against sub-second heartbeat/telemetry object refreshes of `device`
  // so multi-host relay broadcasts never cancel and loop the in-flight SSL/443 inspection.
  useEffect(() => {
    const inspectFn = latestInspectRef.current;
    if (isDemote || needsKeyFirst || !inspectFn) return;
    const snapDevice = latestDeviceRef.current;
    const ac = new AbortController();
    let cancelled = false;
    setEnvLoading(true);
    setEnvUnsupported(false);
    setEnvError('');
    void inspectFn(snapDevice, ac.signal)
      .then((res) => {
        if (cancelled) return;
        if (res.ok && res.env) {
          setEnvInfo(res.env);
          const certs = res.env.certs || [];
          if (certs.length > 0 && !domainTouchedRef.current) {
            const firstExact = certs.find((c) => !c.is_wildcard);
            const chosen = firstExact || certs[0];
            const autoDom = chosen.is_wildcard
              ? `${normalizeHostSlug(snapDevice.name)}.${chosen.domain.slice(2)}`
              : chosen.domain;
            setDomain(autoDom);
            setSelectedCert(chosen);
          }
        } else if (res.unsupported) {
          setEnvUnsupported(true);
        } else if (res.error && res.error !== '已取消检测') {
          setEnvError(res.error);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setEnvError(err instanceof Error ? err.message : '检测本机证书环境失败');
        }
      })
      .finally(() => {
        if (!cancelled) setEnvLoading(false);
      });
    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [device.id, isDemote, needsKeyFirst, inspectAttempt]);

  const handleSelectCertChip = (cert: DetectedCert) => {
    domainTouchedRef.current = true;
    setSelectedCert(cert);
    if (cert.is_wildcard) {
      if (!certCoversDomain(cert, domain)) {
        setDomain(`${normalizeHostSlug(device.name)}.${cert.domain.slice(2)}`);
      }
    } else {
      setDomain(cert.domain);
    }
    if (feedback) setFeedback(null);
  };

  const handleDomainInputChange = (val: string) => {
    domainTouchedRef.current = true;
    setDomain(val);
    if (feedback) setFeedback(null);
    const certs = envInfo?.certs || [];
    const matched =
      certs.find((c) => !c.is_wildcard && certCoversDomain(c, val)) ||
      certs.find((c) => c.is_wildcard && certCoversDomain(c, val)) ||
      null;
    setSelectedCert(matched);
  };

  const selfKey = (matchedSelfRelay?.url || device.self_relay_url || '').trim().replace(/\/+$/, '').toLowerCase();
  const otherEnabledRelays = enabledRelays.filter(
    (r) => r.enabled && r.url.trim() && (!selfKey || r.url.trim().replace(/\/+$/, '').toLowerCase() !== selfKey)
  );
  const demoteBlockedNoBackup = isDemote && otherEnabledRelays.length === 0;

  const handleSubmit = async () => {
    if (working || needsKeyFirst || demoteBlockedNoBackup) return;
    setWorking(true);
    const activeCert = selectedCert && certCoversDomain(selectedCert, domain) ? selectedCert : null;
    setFeedback({
      kind: 'info',
      text: isDemote
        ? `正在将「${device.name}」安全切换至其余 ${otherEnabledRelays.length} 台备用中转并停用本机中转服务...`
        : domain.trim()
        ? activeCert
          ? `正在「${device.name}」复用现成证书（${activeCert.source}）部署原生 WSS 中转...`
          : `正在「${device.name}」部署中转服务并自动配置 ${domain.trim()} TLS 证书（约 5~20 秒）...`
        : `正在「${device.name}」部署中转服务并放行 TCP ${relayPort || 17880}（约 5~15 秒）...`,
    });
    try {
      const res = await onSwitchRole(device, {
        action: isDemote ? 'demote' : 'promote',
        domain: isDemote ? undefined : domain.trim(),
        relayPort: isDemote ? undefined : relayPort || 17880,
        relaySecret: isDemote ? undefined : relaySecret.trim(),
        certPath: isDemote ? undefined : activeCert?.cert_path,
        keyPath: isDemote ? undefined : activeCert?.key_path,
      });
      if (res.ok) {
        setDoneResult(res);
        setFeedback({
          kind: 'ok',
          text:
            res.message ||
            (isDemote
              ? `已将「${device.name}」转为公网 VPS 并从本机中转列表移除`
              : `已将「${device.name}」升级为中转 VPS 并自动加入中转列表`),
        });
      } else {
        setFeedback({
          kind: 'err',
          text: res.error || (isDemote ? '取消中转失败' : '升级中转失败'),
          unsupported: res.unsupported,
        });
      }
    } finally {
      setWorking(false);
    }
  };

  const handleSyncOthers = async () => {
    if (!onSyncAllConnected || syncingAll) return;
    setSyncingAll(true);
    try {
      const res = await onSyncAllConnected();
      if (res.failed.length === 0) {
        setSyncResult(`已同步最新中转列表到 ${res.succeeded.join('、')}`);
      } else {
        setSyncResult(`同步完成：成功 ${res.succeeded.length} 台，失败 ${res.failed.length} 台`);
      }
    } finally {
      setSyncingAll(false);
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 472 }}>
        <div className="modal-title" style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <span className={`settings-nav-icon ${isDemote ? 'amber' : 'blue'}`}>
              {isDemote ? <Server size={14} /> : <Globe size={14} />}
            </span>
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {isDemote ? '取消中转（转为公网 VPS）' : '升级为中转 VPS'}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            onClick={() => !working && onClose()}
            disabled={working}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>

        <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
          目标主机：<strong style={{ color: 'var(--text-primary)' }}>{device.name}</strong>
          {device.public_ip && device.public_ip !== '127.0.0.1' ? ` · ${device.public_ip}` : ''}
          {isDemote ? '（当前：中转 VPS）' : '（当前：公网 VPS）'}
        </div>

        {!doneResult && (
          <>
            {isDemote ? (
              <div className="settings-group-card" style={{ marginBottom: 12 }}>
                {matchedSelfRelay && (
                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8, wordBreak: 'break-all' }}>
                    将停用并移除本机中转：<strong style={{ color: 'var(--text-primary)' }}>{matchedSelfRelay.url}</strong>
                  </div>
                )}
                <div className="vps-relay-pill-list" style={{ marginBottom: 8 }}>
                  <span className="vps-relay-pill-label">接管保活的其余中转（{otherEnabledRelays.length} 台）：</span>
                  {otherEnabledRelays.length > 0 ? (
                    otherEnabledRelays.map((r, i) => (
                      <span key={r.id} className="badge badge-blue">
                        {r.name.trim() || `中转 #${i + 1}`}
                      </span>
                    ))
                  ) : (
                    <span className="badge" style={{ color: '#f87171', borderColor: 'rgba(248,113,113,0.4)' }}>
                      无可用备用中转
                    </span>
                  )}
                </div>
                <div className="field-hint" style={{ margin: 0 }}>
                  {demoteBlockedNoBackup ? (
                    <span style={{ color: '#f87171' }}>
                      安全拦截：当前仅剩这一台启用的中转 VPS，取消后会导致远程主机失联。请先在「中转 VPS → 配置」启用至少 1 台其他中转。
                    </span>
                  ) : (
                    <span>
                      将先确保「{device.name}」稳连其余 {otherEnabledRelays.length}{' '}
                      台中转，再自动卸载其本机中转服务、释放端口并从客户端中转列表移除。原主机名、访问密钥与流量记录全部保留，全程不失联。
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="settings-group-card" style={{ marginBottom: 12 }}>
                {!needsKeyFirst && (
                  <div className="relay-env-probe-box">
                    {envLoading ? (
                      <div className="relay-env-port-row">
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                          <RefreshCw size={12} className="spin" />
                          正在自动检测本机现成 SSL 证书与 443 端口占用...
                        </span>
                      </div>
                    ) : envInfo ? (
                      <>
                        <div className="relay-env-port-row">
                          <span>端口探测</span>
                          <span className={`relay-env-port-pill ${envInfo.port_443_busy ? 'is-busy' : 'is-free'}`}>
                            {envInfo.port_443_busy
                              ? `443 被 ${envInfo.port_443_process || '现有服务'} 占用 · 自动用 17881 WSS`
                              : '443 空闲 · 原生 443 WSS 就绪'}
                          </span>
                        </div>
                        {envInfo.certs && envInfo.certs.length > 0 ? (
                          <>
                            <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                              检测到本机已有证书（点击一键复用，免重签）：
                            </div>
                            <div className="relay-cert-chip-list">
                              {envInfo.certs.map((c) => {
                                const isSel =
                                  selectedCert?.cert_path === c.cert_path && selectedCert?.domain === c.domain;
                                return (
                                  <button
                                    key={`${c.domain}|${c.cert_path}`}
                                    type="button"
                                    className={`relay-cert-chip ${isSel ? 'active' : ''}`}
                                    disabled={working}
                                    title={`${c.domain}\n来源：${c.source}\n路径：${c.cert_path}\n剩余有效期：${c.days_left} 天`}
                                    onClick={() => handleSelectCertChip(c)}
                                  >
                                    {isSel ? <Check size={11} color="#60a5fa" /> : <ShieldCheck size={11} color="#34d399" />}
                                    <span className="relay-cert-chip-dom">{c.domain}</span>
                                    <span className="relay-cert-chip-meta">
                                      {c.source} · {c.days_left}天
                                    </span>
                                  </button>
                                );
                              })}
                            </div>
                          </>
                        ) : (
                          <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                            未发现本机现成证书：填写域名可自动签发 Let&apos;s Encrypt，或留空走 IP 直连。
                          </div>
                        )}
                      </>
                    ) : envUnsupported ? (
                      <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        部署时会自动优先匹配本机现成证书（升级主机至 v1.0.3 可在此实时预览已有证书与 443 状态）。
                      </div>
                    ) : (
                      <div className="relay-env-port-row">
                        <span
                          style={{
                            fontSize: 11.5,
                            color: envError ? '#fbbf24' : 'var(--text-muted)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                          title={envError || undefined}
                        >
                          {envError
                            ? `环境预检未完成（${envError}），可直接部署或重试`
                            : '部署时将自动优先检测本机已有 SSL 证书与 443 端口占用。'}
                        </span>
                        <button
                          type="button"
                          className="btn btn-sm relay-env-retry-btn"
                          disabled={working}
                          onClick={() => setInspectAttempt((n) => n + 1)}
                        >
                          <RefreshCw size={10} />
                          重试检测
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="field" style={{ marginBottom: 10 }}>
                  <label>
                    绑定域名（可选，推荐用于原生 {envInfo?.recommended_tls_port || '443 / 17881'} WSS）
                  </label>
                  <input
                    type="text"
                    disabled={working || needsKeyFirst}
                    placeholder="留空则使用公网 IP 直连；填域名如 sun.example.com 自动配 TLS"
                    value={domain}
                    onChange={(e) => handleDomainInputChange(e.target.value)}
                  />
                </div>

                <div style={{ display: 'flex', gap: 10, marginBottom: 10 }}>
                  <div className="field" style={{ width: 112, flexShrink: 0, marginBottom: 0 }}>
                    <label>直连端口</label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      disabled={working || needsKeyFirst}
                      value={relayPort}
                      onChange={(e) => setRelayPort(Number(e.target.value) || 17880)}
                    />
                  </div>
                  <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                    <label>中转密钥（自动随机生成，可自定义）</label>
                    <div className="secret-input-row">
                      <input
                        style={{
                          flex: 1,
                          fontFamily: showSec ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined,
                        }}
                        type={showSec ? 'text' : 'password'}
                        disabled={working || needsKeyFirst}
                        value={relaySecret}
                        onChange={(e) => setRelaySecret(e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={working}
                        title={showSec ? '隐藏' : '显示'}
                        onClick={() => setShowSec((v) => !v)}
                      >
                        {showSec ? <EyeOff size={12} /> : <Eye size={12} />}
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={working}
                        title="重新随机生成 32 位中转密钥"
                        onClick={() => {
                          setRelaySecret(generateRandomSecret(16));
                          setShowSec(true);
                        }}
                      >
                        <Sparkles size={12} color="#60a5fa" />
                      </button>
                    </div>
                  </div>
                </div>

                <div className="field-hint" style={{ margin: 0 }}>
                  将在「{device.name}」自动安装并启动中转服务、放行防火墙，并自动加入你的客户端中转列表（保留原主机名、访问密钥、流量记录与现有备用中转）。
                </div>
              </div>
            )}
          </>
        )}

        {needsKeyFirst && (
          <div className="modal-feedback err" style={{ marginTop: 0, marginBottom: 10 }}>
            <div>尚未保存此主机访问密钥，请先设置密钥或连接一次后再切换中转角色。</div>
            {onOpenSecret && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => {
                    onClose();
                    onOpenSecret();
                  }}
                >
                  去设置此设备密钥
                </button>
              </div>
            )}
          </div>
        )}

        {feedback && (
          <div className={`modal-feedback ${feedback.kind}`} style={{ marginTop: 0, marginBottom: 10 }}>
            <div>{feedback.text}</div>
            {doneResult?.relayUrl && (
              <div
                style={{
                  marginTop: 6,
                  fontSize: 11,
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                  wordBreak: 'break-all',
                  opacity: 0.92,
                }}
              >
                中转地址：{doneResult.relayUrl}
              </div>
            )}
            {feedback.unsupported && onOpenUpdate && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    onClose();
                    onOpenUpdate();
                  }}
                >
                  <ArrowUpCircle size={12} />
                  打开软件更新一键升级主机
                </button>
              </div>
            )}
          </div>
        )}

        {doneResult && onSyncAllConnected && connectedHostsCount > 0 && (
          <div style={{ marginBottom: 10, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={syncingAll}
              onClick={() => void handleSyncOthers()}
            >
              <Send size={12} />
              <span>{syncingAll ? '同步中...' : `同步最新中转到其余 ${connectedHostsCount} 台已连接主机`}</span>
            </button>
            {syncResult && <span style={{ fontSize: 11, color: '#34d399' }}>{syncResult}</span>}
          </div>
        )}

        <div className="modal-footer">
          {doneResult ? (
            <button type="button" className="btn btn-primary" style={{ width: 92, justifyContent: 'center' }} onClick={onClose}>
              完成
            </button>
          ) : (
            <>
              <button type="button" className="btn" disabled={working} onClick={onClose}>
                取消
              </button>
              <button
                type="button"
                className={`btn ${isDemote ? 'btn-danger' : 'btn-primary'}`}
                style={{ width: 152, justifyContent: 'center' }}
                disabled={working || needsKeyFirst || demoteBlockedNoBackup}
                onClick={() => void handleSubmit()}
              >
                {working ? (
                  <>
                    <RefreshCw size={12} className="spin" />
                    {isDemote ? '切换中...' : '部署中...'}
                  </>
                ) : isDemote ? (
                  '确认转为公网 VPS'
                ) : (
                  '一键升级为中转'
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
};

// Direct Public IPv4 / DDNS Endpoint Modal (NO backdrop click-to-close / NO Escape dismissal)
export const DirectEndpointModal: React.FC<{
  device: DeviceInfo;
  initialEndpoint: string;
  onSave: (endpoint: string) => void;
  onClose: () => void;
}> = ({ device, initialEndpoint, onSave, onClose }) => {
  const [val, setVal] = useState(initialEndpoint);
  const [err, setErr] = useState('');

  const handleSave = () => {
    const trimmed = val.trim();
    if (!trimmed) {
      onSave('');
      return;
    }
    const checkUrl =
      trimmed.startsWith('ws://') ||
      trimmed.startsWith('wss://') ||
      trimmed.startsWith('http://') ||
      trimmed.startsWith('https://')
        ? trimmed
        : `ws://${trimmed}`;
    try {
      const u = new URL(checkUrl);
      if (!u.hostname || !u.port) {
        setErr('请填写完整地址与端口，例如 home.example.com:27890');
        return;
      }
      onSave(trimmed);
    } catch {
      setErr('地址格式有误，请填写 域名:端口 或 公网IP:端口（例如 home.example.com:27890）');
    }
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 452 }}>
        <div className="modal-title" style={{ marginBottom: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <span className="settings-nav-icon blue">
              <Globe size={14} />
            </span>
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              公网直连地址 (IPv4 / DDNS)
            </span>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            onClick={onClose}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>

        <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
          目标主机：<strong style={{ color: 'var(--text-primary)' }}>{device.name}</strong>
          {device.lan_ips?.[0] ? ` · 内网 ${device.lan_ips[0]}:${device.lan_port || 17890}` : ''}
        </div>

        <div className="settings-group-card" style={{ marginBottom: 12 }}>
          <div className="field" style={{ marginBottom: 8 }}>
            <label>公网 DDNS 域名或 IPv4 + 映射端口（留空即禁用）</label>
            <input
              type="text"
              autoFocus
              placeholder="例如 home.example.com:27890"
              value={val}
              onChange={(e) => {
                setVal(e.target.value);
                if (err) setErr('');
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSave();
              }}
            />
          </div>
          <div className="field-hint" style={{ margin: 0, lineHeight: 1.55 }}>
            在爱快 / 路由器中将任意高位 TCP 端口（如 <code style={{ color: '#93c5fd' }}>27890</code>）转发到本机{' '}
            <code style={{ color: '#93c5fd' }}>{device.lan_ips?.[0] || '内网IP'}:{device.lan_port || 17890}</code>，并配合动态域名（DDNS）。外出用手机热点时将优先国内 20~35ms 端到端加密直连，不绕海外中转。
          </div>
        </div>

        {err && (
          <div className="modal-feedback err" style={{ marginTop: 0, marginBottom: 10 }}>
            {err}
          </div>
        )}

        <div className="modal-footer">
          {initialEndpoint.trim() && (
            <button
              type="button"
              className="btn"
              style={{ marginRight: 'auto', color: '#f87171', borderColor: 'rgba(248,113,113,0.32)' }}
              onClick={() => onSave('')}
            >
              清除直连
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>
            取消
          </button>
          <button type="button" className="btn btn-primary" style={{ width: 96, justifyContent: 'center' }} onClick={handleSave}>
            保存
          </button>
        </div>
      </div>
    </div>
  );
};

function buildManualUninstallCmd(device: DeviceInfo, isRelayHost: boolean): string {
  if (device.os === 'windows') {
    return 'wangcontrol-ctl uninstall -Purge';
  }
  if (device.os === 'darwin') {
    return 'wangcontrol-agent-ctl uninstall --purge';
  }
  if (isUnraidDevice(device)) {
    return 'wangcontrol-ctl uninstall --purge';
  }
  if (isRelayHost) {
    return 'sudo systemctl disable --now wangcontrol-agent; sudo rm -f /etc/systemd/system/wangcontrol-agent.service /usr/local/bin/wangcontrol-agent /etc/wangcontrol/agent.json; sudo systemctl daemon-reload';
  }
  return 'sudo wangcontrol-ctl uninstall --purge';
}

// Remove / Remote Uninstall Host Modal (NO backdrop click-to-close / NO Escape dismissal)
export const RemoveHostModal: React.FC<{
  device: DeviceInfo;
  isConnected: boolean;
  hasSavedKey: boolean;
  isRelayHost: boolean;
  effectiveVersion?: string;
  onHideOnly: (opts: { clearSecrets: boolean }) => void;
  onRemoteUninstall: () => Promise<AgentUninstallOutcome>;
  onRemoveManual: () => void;
  onOpenSecret: () => void;
  onOpenUpdate: () => void;
  onClose: () => void;
}> = ({
  device,
  isConnected,
  hasSavedKey,
  isRelayHost,
  effectiveVersion,
  onHideOnly,
  onRemoteUninstall,
  onRemoveManual,
  onOpenSecret,
  onOpenUpdate,
  onClose,
}) => {
  const isManual = device.source === 'manual';
  const normVer = normalizeVersion(effectiveVersion || device.version);
  const isAgentTooOld = Boolean(normVer && isVersionOlder(normVer, '1.4.4'));
  const canRemoteUninstall = Boolean(!isManual && device.online && (isConnected || hasSavedKey) && !isAgentTooOld);

  const [mode, setMode] = useState<'hide' | 'uninstall'>('hide');
  const [confirmHostName, setConfirmHostName] = useState('');
  const [clearSecrets, setClearSecrets] = useState(true);
  const [working, setWorking] = useState(false);
  const [copiedCmd, setCopiedCmd] = useState(false);
  const [unsupportedHint, setUnsupportedHint] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'ok' | 'err'; text: string } | null>(null);

  const manualUninstallCmd = buildManualUninstallCmd(device, isRelayHost);

  const handleCopyCmd = async () => {
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(manualUninstallCmd);
      } else {
        await navigator.clipboard.writeText(manualUninstallCmd);
      }
      setCopiedCmd(true);
      window.setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleConfirm = async () => {
    if (working) return;
    if (isManual) {
      onRemoveManual();
      onClose();
      return;
    }
    if (mode === 'hide') {
      onHideOnly({ clearSecrets });
      onClose();
      return;
    }

    setWorking(true);
    setUnsupportedHint(false);
    setFeedback({ kind: 'info', text: `正在向「${device.name}」发送加密卸载指令...` });
    try {
      const res = await onRemoteUninstall();
      if (res.ok) {
        onClose();
        return;
      }
      if (res.unsupported) {
        setUnsupportedHint(true);
      }
      setFeedback({ kind: 'err', text: res.error || '远程卸载失败' });
    } catch (e) {
      setFeedback({ kind: 'err', text: e instanceof Error ? e.message : String(e) });
    } finally {
      setWorking(false);
    }
  };

  const uninstallDesc =
    device.os === 'windows'
      ? '通过端到端加密通道停止并卸载远程 Windows 系统服务（WangControlAgent）及安装目录，同时移出列表。'
      : device.os === 'darwin'
      ? '停止后台 LaunchAgent 并移除远程 WangControlAgent.app 与配置（不会影响主控端），同时移出列表。'
      : isUnraidDevice(device)
      ? '停止 UNRAID 被控端进程并清理 /boot/config/plugins/wangcontrol 与自启钩子，同时移出列表。'
      : '停止并清理远程被控端服务、配置与程序文件，主机随即下线并从所有中转节点移出。';

  const expectedHostName = (device.name || '').trim();
  const uninstallNameMatched =
    !expectedHostName || confirmHostName.trim().toLowerCase() === expectedHostName.toLowerCase();

  const confirmDisabled =
    working ||
    (!isManual &&
      mode === 'uninstall' &&
      (!device.online || (!isConnected && !hasSavedKey) || isAgentTooOld || !uninstallNameMatched));

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: isManual ? 428 : 496 }}>
        <div className="modal-title" style={{ marginBottom: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <span className="settings-nav-icon red">
              <Trash2 size={14} />
            </span>
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {isManual ? '删除手动主机' : '移除 / 卸载主机'}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            onClick={onClose}
            disabled={working}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>

        <div className="remove-host-target">
          <div className="remove-host-target-main">
            <span className={`dot ${device.online ? 'online' : 'offline'}`} style={{ flexShrink: 0 }} />
            {device.os === 'windows' ? (
              <Monitor size={14} color="#60a5fa" style={{ flexShrink: 0 }} />
            ) : device.os === 'darwin' ? (
              <Laptop size={14} color="#a78bfa" style={{ flexShrink: 0 }} />
            ) : (
              <Server size={14} color="#fb923c" style={{ flexShrink: 0 }} />
            )}
            <span className="remove-host-target-name" title={device.name}>
              {device.name}
            </span>
          </div>
          <div className="remove-host-target-tags">
            {normVer && (
              <span className="badge badge-muted" style={{ fontVariantNumeric: 'tabular-nums' }}>
                v{normVer}
              </span>
            )}
            {isRelayHost && <span className="badge badge-amber">中转 VPS</span>}
            <span className={`badge ${device.online ? 'badge-green' : 'badge-muted'}`}>
              {device.online ? '在线' : '离线'}
            </span>
          </div>
        </div>

        {isManual ? (
          <div className="settings-group-card" style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              确定要删除手动添加的主机 <strong style={{ color: 'var(--text-primary)' }}>{device.name}</strong>
              {device.lan_ips?.[0] ? `（${device.lan_ips[0]}:${device.lan_port || 17890}）` : ''} 吗？
              <br />
              该操作仅移除本地记录与已保存密钥，不会改动远程设备。
            </div>
          </div>
        ) : (
          <>
            {isRelayHost && (
              <div className="remove-host-relay-warn">
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>
                  此主机同时运行<strong>中转服务</strong>：选择「远程一键卸载」只会移除被控端，<strong>不会停止中转服务</strong>或清除已同步配置。
                </span>
              </div>
            )}

            <div className="remove-host-choices">
              <button
                type="button"
                className={`option-card ${mode === 'hide' ? 'selected' : ''}`}
                disabled={working}
                onClick={() => {
                  setMode('hide');
                  setFeedback(null);
                }}
              >
                <div className="option-card-top">
                  <span className="option-card-title">仅从本机列表移除</span>
                  <span className="badge badge-blue">默认 · 推荐</span>
                </div>
                <div className="option-card-desc">
                  仅从当前这台主控端隐藏并移出列表，<strong>不改动远程主机、不卸载被控端</strong>，完全不影响其他主控端继续使用；随时可在「偏好设置 → 安全与操控」恢复。
                </div>
              </button>

              <button
                type="button"
                className={`option-card ${mode === 'uninstall' ? 'selected danger-selected' : ''}`}
                disabled={working}
                onClick={() => {
                  setMode('uninstall');
                  setFeedback(null);
                }}
              >
                <div className="option-card-top">
                  <span className="option-card-title">远程彻底卸载被控端</span>
                  {!device.online ? (
                    <span className="badge badge-muted">主机离线</span>
                  ) : isAgentTooOld ? (
                    <span className="badge badge-amber">需 v1.4.4+</span>
                  ) : (
                    <span className="badge badge-red">高危 · 影响全部主控端</span>
                  )}
                </div>
                <div className="option-card-desc">{uninstallDesc}</div>
              </button>
            </div>

            {mode === 'uninstall' && canRemoteUninstall && (
              <div className="remove-host-confirm-box">
                <div className="remove-host-confirm-warn">
                  <AlertTriangle size={13} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>
                    此操作会彻底卸载远程电脑上的被控端程序，<strong>所有主控端都将立即断连</strong>。请输入主机名 <code>{expectedHostName}</code> 确认：
                  </span>
                </div>
                <input
                  type="text"
                  className="glass-input remove-host-confirm-input"
                  value={confirmHostName}
                  onChange={(e) => setConfirmHostName(e.target.value)}
                  placeholder={`输入 ${expectedHostName} 确认远程卸载`}
                  disabled={working}
                  autoComplete="off"
                />
              </div>
            )}

            {mode === 'uninstall' && !device.online && (
              <div className="modal-feedback info" style={{ marginTop: 10 }}>
                <span>该主机当前处于离线状态，无法远程执行卸载；建议切换到「仅从侧边栏隐藏此主机」立即移出列表。</span>
              </div>
            )}

            {mode === 'uninstall' && device.online && !isConnected && !hasSavedKey && (
              <div className="remove-host-helper-box">
                <div className="remove-host-helper-text">
                  尚未保存此主机的访问密钥，远程卸载需要端到端加密身份验证。
                </div>
                <div className="remove-host-helper-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => {
                      onClose();
                      onOpenSecret();
                    }}
                  >
                    去填写访问密钥
                  </button>
                </div>
              </div>
            )}

            {mode === 'uninstall' && device.online && (isConnected || hasSavedKey) && (isAgentTooOld || unsupportedHint) && (
              <div className="remove-host-helper-box">
                <div className="remove-host-helper-text">
                  当前被控端{normVer ? `（v${normVer}）` : ''}版本低于 <code>v1.4.4</code>，暂不支持远程自卸载。可先一键升级再卸载、复制终端卸载命令，或直接选「仅从侧边栏隐藏」。
                </div>
                <div className="remove-host-helper-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => {
                      onClose();
                      onOpenUpdate();
                    }}
                  >
                    <ArrowUpCircle size={12} />
                    去升级被控端
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => void handleCopyCmd()}>
                    {copiedCmd ? <Check size={12} color="#34d399" /> : <Copy size={12} />}
                    {copiedCmd ? '已复制命令' : '复制终端卸载命令'}
                  </button>
                </div>
              </div>
            )}

            {mode === 'hide' && (
              <label className="remove-host-checkbox-row">
                <input
                  type="checkbox"
                  checked={clearSecrets}
                  onChange={(e) => setClearSecrets(e.target.checked)}
                />
                <span>同时清除本地保存的该主机访问密钥与公网直连地址</span>
              </label>
            )}
          </>
        )}

        {feedback && (
          <div className={`modal-feedback ${feedback.kind}`} style={{ marginTop: 10 }}>
            <span>{feedback.text}</span>
          </div>
        )}

        <div className="modal-footer" style={{ marginTop: 14 }}>
          <button type="button" className="btn" onClick={onClose} disabled={working}>
            取消
          </button>
          <button
            type="button"
            className={`btn ${isManual || mode === 'uninstall' ? 'btn-danger-solid' : 'btn-primary'}`}
            style={{ width: 140, justifyContent: 'center' }}
            disabled={confirmDisabled}
            onClick={() => void handleConfirm()}
          >
            {working ? (
              <>
                <RefreshCw size={12} className="spin" />
                正在卸载...
              </>
            ) : isManual ? (
              '确认删除'
            ) : mode === 'uninstall' ? (
              '确认远程卸载'
            ) : (
              '仅从本机移除'
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
