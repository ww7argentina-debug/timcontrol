import { AppSettings, ManualDevice, RelayEntry } from '../types';
import { resolveRelayList } from './relayClient';
import {
  loadVpsBindings,
  mergeVpsBindings,
  VPS_PROVIDERS_CHANGED_EVENT,
  VPS_PROVIDERS_STORAGE_KEY,
  VpsProviderBinding,
} from './vpsProvider';

export const VAULT_FORMAT = 'wangcontrol-vault-v1' as const;
export const VAULT_KDF_ITERATIONS = 310_000;
export const SYNC_META_STORAGE_KEY = 'wangcontrol_sync_meta_v1';
export const HIDDEN_DEVICES_STORAGE_KEY = 'wangcontrol_hidden_devices_v1';
export const VAULT_APPLIED_EVENT = 'wangcontrol:vault-applied';
export const VAULT_LOCAL_CHANGE_EVENT = 'wangcontrol:vault-local-change';

export interface HiddenDeviceRecord {
  name: string;
  os?: string;
  hidden_at: number;
  restored_at?: number;
  purged_at?: number;
  reason?: 'hidden' | 'uninstalled';
}

export function isDeviceHidden(rec?: HiddenDeviceRecord | null): boolean {
  if (!rec) return false;
  const clearedAt = Math.max(rec.restored_at || 0, rec.purged_at || 0);
  return rec.hidden_at > clearedAt;
}

export function loadHiddenDevices(): Record<string, HiddenDeviceRecord> {
  try {
    const raw = localStorage.getItem(HIDDEN_DEVICES_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, HiddenDeviceRecord>;
    }
  } catch {
    // ignore
  }
  return {};
}

export function saveHiddenDevices(records: Record<string, HiddenDeviceRecord>): void {
  try {
    localStorage.setItem(HIDDEN_DEVICES_STORAGE_KEY, JSON.stringify(records));
  } catch {
    // ignore
  }
}

function mergeHiddenDevices(
  local?: Record<string, HiddenDeviceRecord>,
  incoming?: Record<string, HiddenDeviceRecord>
): Record<string, HiddenDeviceRecord> {
  const out: Record<string, HiddenDeviceRecord> = {};
  const ids = new Set<string>([...Object.keys(local || {}), ...Object.keys(incoming || {})]);
  for (const id of ids) {
    const a = local?.[id];
    const b = incoming?.[id];
    if (a && !b) {
      out[id] = a;
    } else if (!a && b) {
      out[id] = b;
    } else if (a && b) {
      const aTs = Math.max(a.hidden_at || 0, a.restored_at || 0, a.purged_at || 0);
      const bTs = Math.max(b.hidden_at || 0, b.restored_at || 0, b.purged_at || 0);
      out[id] = bTs >= aTs ? b : a;
    }
  }
  return out;
}

export interface VaultSummary {
  relay_count: number;
  secret_count: number;
  manual_count: number;
  tunnel_count: number;
}

export interface EncryptedVaultEnvelope {
  format: typeof VAULT_FORMAT;
  rev: number;
  updated_at: number;
  updated_by?: string;
  device_id?: string;
  kdf: 'PBKDF2-SHA256';
  iterations: number;
  salt_b64: string;
  iv_b64: string;
  ciphertext_b64: string;
  summary?: VaultSummary;
}

export type DirectEndpointRecord = string;

export interface VaultProbeRemoteInfo {
  source: 'relay' | 'gdrive' | 'mirror';
  rev: number;
  updatedAt: number;
  updatedBy: string;
  summary?: VaultSummary;
}

export interface VaultEnableResult {
  ok: boolean;
  needsChoice?: boolean;
  remote?: VaultProbeRemoteInfo;
  message?: string;
  error?: string;
}

export interface VaultSyncApi {
  meta: SyncMeta;
  unlocked: boolean;
  busy: boolean;
  relayResults: RelayVaultNodeResult[];
  gdriveStatus: { connected: boolean; email: string };
  enableOrUnlock: (
    passphrase: string,
    strategy?: 'auto' | 'pull' | 'merge' | 'push'
  ) => Promise<VaultEnableResult>;
  changePassphrase: (newPassphrase: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  lockSync: (disableAuto?: boolean) => Promise<void>;
  updateMeta: (patch: Partial<SyncMeta>) => void;
  syncNow: () => Promise<{ ok: boolean; message?: string; error?: string }>;
  exportVaultFile: (overridePassphrase?: string) => Promise<{ ok: boolean; canceled?: boolean; message?: string; error?: string }>;
  importVaultFile: (
    passphrase: string,
    mode: 'merge' | 'replace',
    rawContent?: string
  ) => Promise<{ ok: boolean; canceled?: boolean; message?: string; error?: string }>;
  pickMirrorDir: () => Promise<{ ok: boolean; dirPath?: string }>;
  backupToMirrorNow: (overridePassphrase?: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  restoreFromMirror: (
    passphrase: string,
    mode: 'merge' | 'replace'
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
  connectGDrive: (clientId: string, clientSecret?: string) => Promise<{ ok: boolean; email?: string; error?: string }>;
  disconnectGDrive: () => Promise<void>;
  backupToGDriveNow: (overridePassphrase?: string) => Promise<{ ok: boolean; message?: string; error?: string }>;
  restoreFromGDrive: (
    passphrase: string,
    mode: 'merge' | 'replace'
  ) => Promise<{ ok: boolean; message?: string; error?: string }>;
}

export interface VaultPayload {
  schema_version: 1;
  relays: RelayEntry[];
  default_access_secret: string;
  device_secrets: Record<string, string>;
  manual_devices: ManualDevice[];
  direct_endpoints: Record<string, DirectEndpointRecord>;
  lan_tunnels: Record<string, unknown[]>;
  sidebar_device_order: Record<string, string[]>;
  sidebar_group_order: string[];
  sidebar_collapsed_groups: Record<string, boolean>;
  sidebar_group_names?: Record<string, string>;
  sidebar_device_groups?: Record<string, string>;
  fleet_node_meta: Record<string, unknown>;
  fleet_probe_targets: unknown[];
  fleet_order: string[];
  fleet_theme: string;
  fleet_hero_collapsed: boolean;
  hidden_devices?: Record<string, HiddenDeviceRecord>;
  vps_providers?: Record<string, VpsProviderBinding>;
  google_oauth?: {
    client_id: string;
    client_secret?: string;
  };
}

export interface SyncMeta {
  enabled: boolean;
  autoRelay: boolean;
  autoGDrive: boolean;
  autoMirrorDir: boolean;
  mirrorDir: string;
  clientDeviceId: string;
  clientLabel: string;
  lastRev: number;
  lastSyncAt: number;
  lastUpdatedBy: string;
  gdriveClientId: string;
  gdriveClientSecret: string;
  gdriveEmail: string;
}

export interface RelayVaultNodeResult {
  relayId: string;
  relayName: string;
  relayUrl: string;
  status: 'ok' | 'empty' | 'unsupported' | 'conflict' | 'error';
  rev?: number;
  vault?: EncryptedVaultEnvelope | null;
  error?: string;
}

function defaultClientLabel(): string {
  const plat = (window.wangcontrol?.platform || navigator.platform || '').toLowerCase();
  if (plat.includes('darwin') || plat.includes('mac')) return 'macOS 主控端';
  if (plat.includes('win')) return 'Windows 主控端';
  return 'WANG Control 主控端';
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function loadSyncMeta(): SyncMeta {
  const defaults: SyncMeta = {
    enabled: false,
    autoRelay: true,
    autoGDrive: false,
    autoMirrorDir: false,
    mirrorDir: '',
    clientDeviceId: randomId('ctrl'),
    clientLabel: defaultClientLabel(),
    lastRev: 0,
    lastSyncAt: 0,
    lastUpdatedBy: '',
    gdriveClientId: '',
    gdriveClientSecret: '',
    gdriveEmail: '',
  };
  try {
    const raw = localStorage.getItem(SYNC_META_STORAGE_KEY);
    if (!raw) {
      localStorage.setItem(SYNC_META_STORAGE_KEY, JSON.stringify(defaults));
      return defaults;
    }
    const parsed = JSON.parse(raw) as Partial<SyncMeta>;
    const merged: SyncMeta = {
      ...defaults,
      ...parsed,
      clientDeviceId: parsed.clientDeviceId || defaults.clientDeviceId,
      clientLabel: parsed.clientLabel || defaults.clientLabel,
    };
    if (!parsed.clientDeviceId) {
      localStorage.setItem(SYNC_META_STORAGE_KEY, JSON.stringify(merged));
    }
    return merged;
  } catch {
    return defaults;
  }
}

export function saveSyncMeta(meta: SyncMeta): void {
  try {
    localStorage.setItem(SYNC_META_STORAGE_KEY, JSON.stringify(meta));
  } catch {
    // ignore storage errors
  }
}

export function notifyLocalVaultChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent(VAULT_LOCAL_CHANGE_EVENT));
  } catch {
    // ignore
  }
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function deriveVaultKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: salt as unknown as BufferSource,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export function summarizeVaultPayload(p: VaultPayload): VaultSummary {
  let tunnelCount = 0;
  for (const list of Object.values(p.lan_tunnels || {})) {
    if (Array.isArray(list)) tunnelCount += list.length;
  }
  return {
    relay_count: Array.isArray(p.relays) ? p.relays.length : 0,
    secret_count: Object.keys(p.device_secrets || {}).length,
    manual_count: Array.isArray(p.manual_devices) ? p.manual_devices.length : 0,
    tunnel_count: tunnelCount,
  };
}

export async function encryptVault(
  payload: VaultPayload,
  passphrase: string,
  meta: { rev: number; updatedBy: string; deviceId: string }
): Promise<EncryptedVaultEnvelope> {
  const pass = passphrase.trim();
  if (pass.length < 4) {
    throw new Error('同步主密码至少需要 4 位字符');
  }
  const salt = new Uint8Array(16);
  const iv = new Uint8Array(12);
  crypto.getRandomValues(salt);
  crypto.getRandomValues(iv);

  const key = await deriveVaultKey(pass, salt, VAULT_KDF_ITERATIONS);
  const enc = new TextEncoder();
  const aad = enc.encode(`${VAULT_FORMAT}:${meta.rev}`);
  const plainBytes = enc.encode(JSON.stringify(payload));
  const cipherBuf = await crypto.subtle.encrypt(
    {
      name: 'AES-GCM',
      iv: iv as unknown as BufferSource,
      additionalData: aad as unknown as BufferSource,
    },
    key,
    plainBytes
  );

  return {
    format: VAULT_FORMAT,
    rev: meta.rev,
    updated_at: Date.now(),
    updated_by: meta.updatedBy,
    device_id: meta.deviceId,
    kdf: 'PBKDF2-SHA256',
    iterations: VAULT_KDF_ITERATIONS,
    salt_b64: bytesToBase64(salt),
    iv_b64: bytesToBase64(iv),
    ciphertext_b64: bytesToBase64(new Uint8Array(cipherBuf)),
    summary: summarizeVaultPayload(payload),
  };
}

export function parseEncryptedVaultEnvelope(rawText: string): EncryptedVaultEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error('备份文件不是有效的 JSON 格式');
  }
  const v = parsed as Partial<EncryptedVaultEnvelope>;
  if (
    !v ||
    v.format !== VAULT_FORMAT ||
    typeof v.rev !== 'number' ||
    !v.salt_b64 ||
    !v.iv_b64 ||
    !v.ciphertext_b64
  ) {
    throw new Error('不支持的备份文件格式（非 WANG Control 加密配置库）');
  }
  return v as EncryptedVaultEnvelope;
}

export async function decryptVault(envelope: EncryptedVaultEnvelope, passphrase: string): Promise<VaultPayload> {
  const pass = passphrase.trim();
  if (!pass) {
    throw new Error('请输入同步主密码');
  }
  const salt = base64ToBytes(envelope.salt_b64);
  const iv = base64ToBytes(envelope.iv_b64);
  const cipher = base64ToBytes(envelope.ciphertext_b64);
  const iterations = envelope.iterations >= 10_000 ? envelope.iterations : VAULT_KDF_ITERATIONS;
  const key = await deriveVaultKey(pass, salt, iterations);
  const aad = new TextEncoder().encode(`${envelope.format}:${envelope.rev}`);
  try {
    const plainBuf = await crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: iv as unknown as BufferSource,
        additionalData: aad as unknown as BufferSource,
      },
      key,
      cipher as unknown as BufferSource
    );
    const jsonText = new TextDecoder().decode(plainBuf);
    const parsed = JSON.parse(jsonText) as VaultPayload;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('解密后的数据结构异常');
    }
    return parsed;
  } catch {
    throw new Error('解密失败：同步主密码不正确或配置数据已损坏');
  }
}

function readJSONStorage<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function collectLocalVaultPayload(
  settings: AppSettings,
  deviceSecrets: Record<string, string>,
  manualDevices: ManualDevice[],
  directEndpoints: Record<string, DirectEndpointRecord>,
  syncMeta?: SyncMeta
): VaultPayload {
  const relays = resolveRelayList(settings.relays, settings.relayUrl, settings.relaySecret);
  const sm = syncMeta || loadSyncMeta();
  const payload: VaultPayload = {
    schema_version: 1,
    relays,
    default_access_secret: settings.defaultAccessSecret || '',
    device_secrets: { ...deviceSecrets },
    manual_devices: [...manualDevices],
    direct_endpoints: { ...directEndpoints },
    lan_tunnels: readJSONStorage<Record<string, unknown[]>>('wangcontrol_lan_tunnels_v1', {}),
    sidebar_device_order: readJSONStorage<Record<string, string[]>>('wangcontrol_device_order_v1', {}),
    sidebar_group_order: readJSONStorage<string[]>('wangcontrol_group_order_v1', []),
    sidebar_collapsed_groups: readJSONStorage<Record<string, boolean>>('wangcontrol_collapsed_groups_v1', {}),
    sidebar_group_names: readJSONStorage<Record<string, string>>('wangcontrol_group_names_v1', {}),
    sidebar_device_groups: readJSONStorage<Record<string, string>>('wangcontrol_device_groups_v1', {}),
    fleet_node_meta: readJSONStorage<Record<string, unknown>>('wangcontrol_node_meta_v1', {}),
    fleet_probe_targets: readJSONStorage<unknown[]>('wangcontrol_probe_targets_v1', []),
    fleet_order: readJSONStorage<string[]>('wangcontrol_fleet_order_v1', []),
    fleet_theme: localStorage.getItem('wangcontrol_fleet_theme_v1') || 'deep',
    fleet_hero_collapsed: localStorage.getItem('wangcontrol_fleet_hero_collapsed_v1') === '1',
    hidden_devices: loadHiddenDevices(),
    vps_providers: loadVpsBindings(),
  };
  if (sm.gdriveClientId.trim()) {
    payload.google_oauth = {
      client_id: sm.gdriveClientId.trim(),
      client_secret: sm.gdriveClientSecret.trim() || undefined,
    };
  }
  return payload;
}

function normalizeUrlKey(u: string): string {
  return (u || '').trim().replace(/\/+$/, '').toLowerCase();
}

/**
 * Non-destructive smart merge: preserves entries unique to either side while preferring
 * incoming values for matching keys so neither Mac nor Windows silently loses keys/relays.
 */
export function mergeVaultPayloads(local: VaultPayload, incoming: VaultPayload): VaultPayload {
  // 1. Relays merged by normalized URL (incoming fields win for matching URL)
  const relayMap = new Map<string, RelayEntry>();
  for (const r of local.relays || []) {
    const k = normalizeUrlKey(r.url);
    if (k) relayMap.set(k, r);
  }
  for (const r of incoming.relays || []) {
    const k = normalizeUrlKey(r.url);
    if (k) relayMap.set(k, r);
  }
  const mergedRelays = Array.from(relayMap.values());

  // 2. Device secrets union (incoming overwrites matching ID; local-only IDs preserved)
  const mergedSecrets: Record<string, string> = {
    ...(local.device_secrets || {}),
    ...(incoming.device_secrets || {}),
  };

  // 3. Manual devices merged by host:port or id
  const manualMap = new Map<string, ManualDevice>();
  const manualKey = (m: ManualDevice) => `${(m.host || '').trim().toLowerCase()}:${m.port || 17890}`;
  for (const m of local.manual_devices || []) manualMap.set(manualKey(m), m);
  for (const m of incoming.manual_devices || []) manualMap.set(manualKey(m), m);

  // 4. Direct endpoints union
  const mergedDirect: Record<string, DirectEndpointRecord> = {
    ...(local.direct_endpoints || {}),
    ...(incoming.direct_endpoints || {}),
  };

  // 5. LAN tunnels union per device
  const mergedTunnels: Record<string, unknown[]> = { ...(local.lan_tunnels || {}) };
  for (const [devId, items] of Object.entries(incoming.lan_tunnels || {})) {
    if (!Array.isArray(items)) continue;
    const prev = Array.isArray(mergedTunnels[devId]) ? mergedTunnels[devId] : [];
    const byTarget = new Map<string, unknown>();
    for (const item of [...prev, ...items]) {
      const rec = item as { target?: string; name?: string; id?: string };
      const key = (rec.target || rec.id || JSON.stringify(item)).toLowerCase();
      byTarget.set(key, item);
    }
    mergedTunnels[devId] = Array.from(byTarget.values());
  }

  return {
    schema_version: 1,
    relays: mergedRelays,
    default_access_secret: incoming.default_access_secret || local.default_access_secret || '',
    device_secrets: mergedSecrets,
    manual_devices: Array.from(manualMap.values()),
    direct_endpoints: mergedDirect,
    lan_tunnels: mergedTunnels,
    sidebar_device_order: {
      ...(local.sidebar_device_order || {}),
      ...(incoming.sidebar_device_order || {}),
    },
    sidebar_group_order:
      Array.isArray(incoming.sidebar_group_order) && incoming.sidebar_group_order.length > 0
        ? incoming.sidebar_group_order
        : local.sidebar_group_order || [],
    sidebar_collapsed_groups: {
      ...(local.sidebar_collapsed_groups || {}),
      ...(incoming.sidebar_collapsed_groups || {}),
    },
    sidebar_group_names: {
      ...(local.sidebar_group_names || {}),
      ...(incoming.sidebar_group_names || {}),
    },
    sidebar_device_groups: {
      ...(local.sidebar_device_groups || {}),
      ...(incoming.sidebar_device_groups || {}),
    },
    fleet_node_meta: {
      ...(local.fleet_node_meta || {}),
      ...(incoming.fleet_node_meta || {}),
    },
    fleet_probe_targets:
      Array.isArray(incoming.fleet_probe_targets) && incoming.fleet_probe_targets.length > 0
        ? incoming.fleet_probe_targets
        : local.fleet_probe_targets || [],
    fleet_order:
      Array.isArray(incoming.fleet_order) && incoming.fleet_order.length > 0
        ? incoming.fleet_order
        : local.fleet_order || [],
    fleet_theme: incoming.fleet_theme || local.fleet_theme || 'deep',
    fleet_hero_collapsed:
      typeof incoming.fleet_hero_collapsed === 'boolean'
        ? incoming.fleet_hero_collapsed
        : local.fleet_hero_collapsed,
    hidden_devices: mergeHiddenDevices(local.hidden_devices, incoming.hidden_devices),
    vps_providers: mergeVpsBindings(local.vps_providers, incoming.vps_providers),
    google_oauth: incoming.google_oauth?.client_id ? incoming.google_oauth : local.google_oauth,
  };
}

export interface AppliedVaultState {
  nextSettings: AppSettings;
  nextDeviceSecrets: Record<string, string>;
  nextManualDevices: ManualDevice[];
  nextDirectEndpoints: Record<string, DirectEndpointRecord>;
  nextHiddenDevices: Record<string, HiddenDeviceRecord>;
  updatedOAuth?: { client_id: string; client_secret?: string };
}

/**
 * Writes a decrypted VaultPayload into localStorage and returns hydrated React state values
 * so App.tsx can live-update without restarting Electron.
 */
export function applyVaultPayload(payload: VaultPayload, currentSettings: AppSettings): AppliedVaultState {
  const relays = Array.isArray(payload.relays) ? payload.relays : [];
  const primary = relays.find((r) => r.enabled && r.url.trim()) || relays[0];
  const nextSettings: AppSettings = {
    ...currentSettings,
    relays,
    relayUrl: primary?.url || '',
    relaySecret: primary?.secret || '',
    defaultAccessSecret: payload.default_access_secret ?? currentSettings.defaultAccessSecret,
  };
  const nextDeviceSecrets = { ...(payload.device_secrets || {}) };
  const nextManualDevices = Array.isArray(payload.manual_devices) ? [...payload.manual_devices] : [];
  const nextDirectEndpoints = { ...(payload.direct_endpoints || {}) };
  const nextHiddenDevices =
    payload.hidden_devices && typeof payload.hidden_devices === 'object'
      ? { ...payload.hidden_devices }
      : loadHiddenDevices();
  const nextVpsProviders =
    payload.vps_providers && typeof payload.vps_providers === 'object'
      ? { ...payload.vps_providers }
      : loadVpsBindings();

  try {
    localStorage.setItem('wangcontrol_settings_v1', JSON.stringify(nextSettings));
    localStorage.setItem('wangcontrol_device_secrets_v1', JSON.stringify(nextDeviceSecrets));
    localStorage.setItem('wangcontrol_manual_devices_v1', JSON.stringify(nextManualDevices));
    localStorage.setItem('wangcontrol_direct_endpoints_v1', JSON.stringify(nextDirectEndpoints));
    localStorage.setItem(HIDDEN_DEVICES_STORAGE_KEY, JSON.stringify(nextHiddenDevices));
    localStorage.setItem(VPS_PROVIDERS_STORAGE_KEY, JSON.stringify(nextVpsProviders));
    localStorage.setItem('wangcontrol_lan_tunnels_v1', JSON.stringify(payload.lan_tunnels || {}));
    localStorage.setItem('wangcontrol_device_order_v1', JSON.stringify(payload.sidebar_device_order || {}));
    localStorage.setItem('wangcontrol_group_order_v1', JSON.stringify(payload.sidebar_group_order || []));
    localStorage.setItem('wangcontrol_collapsed_groups_v1', JSON.stringify(payload.sidebar_collapsed_groups || {}));
    if (payload.sidebar_group_names && typeof payload.sidebar_group_names === 'object') {
      localStorage.setItem('wangcontrol_group_names_v1', JSON.stringify(payload.sidebar_group_names));
    }
    if (payload.sidebar_device_groups && typeof payload.sidebar_device_groups === 'object') {
      localStorage.setItem('wangcontrol_device_groups_v1', JSON.stringify(payload.sidebar_device_groups));
    }
    localStorage.setItem('wangcontrol_node_meta_v1', JSON.stringify(payload.fleet_node_meta || {}));
    if (Array.isArray(payload.fleet_probe_targets) && payload.fleet_probe_targets.length > 0) {
      localStorage.setItem('wangcontrol_probe_targets_v1', JSON.stringify(payload.fleet_probe_targets));
    }
    localStorage.setItem('wangcontrol_fleet_order_v1', JSON.stringify(payload.fleet_order || []));
    if (payload.fleet_theme) {
      localStorage.setItem('wangcontrol_fleet_theme_v1', payload.fleet_theme);
    }
    localStorage.setItem('wangcontrol_fleet_hero_collapsed_v1', payload.fleet_hero_collapsed ? '1' : '0');
  } catch {
    // ignore storage errors
  }

  try {
    window.dispatchEvent(new CustomEvent(VAULT_APPLIED_EVENT));
    window.dispatchEvent(new CustomEvent(VPS_PROVIDERS_CHANGED_EVENT));
  } catch {
    // ignore
  }

  return {
    nextSettings,
    nextDeviceSecrets,
    nextManualDevices,
    nextDirectEndpoints,
    nextHiddenDevices,
    updatedOAuth: payload.google_oauth,
  };
}

function relayHttpBase(rawUrl: string): string {
  let u = rawUrl.trim().replace(/\/+$/, '');
  if (u.startsWith('wss://')) u = 'https://' + u.slice(6);
  else if (u.startsWith('ws://')) u = 'http://' + u.slice(5);
  else if (!u.startsWith('http://') && !u.startsWith('https://')) u = 'https://' + u;
  return u;
}

export async function fetchVaultFromRelays(relays: RelayEntry[]): Promise<{
  best: EncryptedVaultEnvelope | null;
  results: RelayVaultNodeResult[];
}> {
  const active = relays.filter((r) => r.enabled && r.url.trim());
  const results = await Promise.all(
    active.map(async (r): Promise<RelayVaultNodeResult> => {
      const base = relayHttpBase(r.url);
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 8000);
      try {
        const resp = await fetch(`${base}/api/vault`, {
          method: 'GET',
          headers: {
            'X-Relay-Secret': r.secret || '',
          },
          signal: ctrl.signal,
        });
        if (resp.status === 404 || resp.status === 405) {
          return {
            relayId: r.id,
            relayName: r.name || r.url,
            relayUrl: r.url,
            status: 'unsupported',
            error: '该中转版本偏旧，升级后即支持配置同步',
          };
        }
        if (!resp.ok) {
          return {
            relayId: r.id,
            relayName: r.name || r.url,
            relayUrl: r.url,
            status: 'error',
            error: `HTTP ${resp.status}`,
          };
        }
        const data = (await resp.json()) as { ok?: boolean; exists?: boolean; vault?: EncryptedVaultEnvelope | null };
        if (data.exists && data.vault && data.vault.format === VAULT_FORMAT) {
          return {
            relayId: r.id,
            relayName: r.name || r.url,
            relayUrl: r.url,
            status: 'ok',
            rev: data.vault.rev,
            vault: data.vault,
          };
        }
        return {
          relayId: r.id,
          relayName: r.name || r.url,
          relayUrl: r.url,
          status: 'empty',
          rev: 0,
          vault: null,
        };
      } catch (err) {
        return {
          relayId: r.id,
          relayName: r.name || r.url,
          relayUrl: r.url,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        window.clearTimeout(timer);
      }
    })
  );

  let best: EncryptedVaultEnvelope | null = null;
  for (const res of results) {
    if (res.status === 'ok' && res.vault) {
      if (
        !best ||
        res.vault.rev > best.rev ||
        (res.vault.rev === best.rev && res.vault.updated_at > best.updated_at)
      ) {
        best = res.vault;
      }
    }
  }
  return { best, results };
}

export async function pushVaultToRelays(
  relays: RelayEntry[],
  envelope: EncryptedVaultEnvelope,
  opts?: { expectedRev?: number; force?: boolean }
): Promise<{
  succeededCount: number;
  conflictVault: EncryptedVaultEnvelope | null;
  results: RelayVaultNodeResult[];
}> {
  const active = relays.filter((r) => r.enabled && r.url.trim());
  const body = JSON.stringify({
    expected_rev: opts?.expectedRev,
    force: Boolean(opts?.force),
    vault: envelope,
  });

  const results = await Promise.all(
    active.map(async (r): Promise<RelayVaultNodeResult> => {
      const base = relayHttpBase(r.url);
      const ctrl = new AbortController();
      const timer = window.setTimeout(() => ctrl.abort(), 9000);
      try {
        const resp = await fetch(`${base}/api/vault`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-Relay-Secret': r.secret || '',
          },
          body,
          signal: ctrl.signal,
        });
        if (resp.status === 404 || resp.status === 405) {
          return {
            relayId: r.id,
            relayName: r.name || r.url,
            relayUrl: r.url,
            status: 'unsupported',
            error: '该中转版本偏旧，请升级至 v1.3.1+',
          };
        }
        if (resp.status === 409) {
          const data = (await resp.json().catch(() => ({}))) as { vault?: EncryptedVaultEnvelope };
          return {
            relayId: r.id,
            relayName: r.name || r.url,
            relayUrl: r.url,
            status: 'conflict',
            rev: data.vault?.rev,
            vault: data.vault || null,
            error: '云端存在更新版本',
          };
        }
        if (!resp.ok) {
          return {
            relayId: r.id,
            relayName: r.name || r.url,
            relayUrl: r.url,
            status: 'error',
            error: `HTTP ${resp.status}`,
          };
        }
        return {
          relayId: r.id,
          relayName: r.name || r.url,
          relayUrl: r.url,
          status: 'ok',
          rev: envelope.rev,
          vault: envelope,
        };
      } catch (err) {
        return {
          relayId: r.id,
          relayName: r.name || r.url,
          relayUrl: r.url,
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        window.clearTimeout(timer);
      }
    })
  );

  let succeededCount = 0;
  let conflictVault: EncryptedVaultEnvelope | null = null;
  for (const res of results) {
    if (res.status === 'ok') {
      succeededCount++;
    } else if (res.status === 'conflict' && res.vault) {
      if (!conflictVault || res.vault.rev > conflictVault.rev) {
        conflictVault = res.vault;
      }
    }
  }
  return { succeededCount, conflictVault, results };
}
