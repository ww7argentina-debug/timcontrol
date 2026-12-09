import { notifyLocalVaultChanged } from './vault';

export const VPS_PROVIDERS_STORAGE_KEY = 'wangcontrol_vps_providers_v1';
export const VPS_PROVIDERS_CHANGED_EVENT = 'wangcontrol:vps-providers-changed';

export type VpsProviderKind = 'bandwagon';

export interface VpsProviderBinding {
  provider: VpsProviderKind;
  veid: string;
  apiKey: string;
  updated_at: number;
  deleted_at?: number;
}

export interface KiwiLiveInfo {
  veid: string;
  vmType: string;
  hostname: string;
  nodeLocation: string;
  nodeDatacenter: string;
  plan: string;
  os: string;
  ipAddresses: string[];
  sshPort: number;
  planRamBytes: number;
  planDiskBytes: number;
  planSwapBytes: number;
  usedDiskBytes: number;
  usedRamBytes: number;
  loadAverage: string;
  veStatus: string; // 'Running' | 'Stopped' | ...
  suspended: boolean;
  isCpuThrottled: boolean;
  isDiskThrottled: boolean;
  monthlyMultiplier: number;
  usedBytes: number; // data_counter * monthly_data_multiplier
  quotaBytes: number; // plan_monthly_data * monthly_data_multiplier
  usedPct: number;
  nextResetTs: number; // Unix seconds
  fetchedAt: number; // ms
}

export interface KiwiSnapshotItem {
  fileName: string;
  os: string;
  description: string;
  sizeBytes: number;
  uncompressedBytes: number;
  md5: string;
  sticky: boolean;
  purgesInSec: number;
  downloadLink: string;
}

export interface KiwiMigrateLocations {
  currentLocation: string;
  locations: Array<{
    id: string;
    description: string;
    multiplier: number;
    isCurrent: boolean;
  }>;
}

export function isVpsBindingActive(b?: VpsProviderBinding | null): b is VpsProviderBinding {
  return Boolean(
    b &&
      b.veid?.trim() &&
      b.apiKey?.trim() &&
      (!b.deleted_at || (b.updated_at || 0) > b.deleted_at)
  );
}

export function loadVpsBindings(): Record<string, VpsProviderBinding> {
  try {
    const raw = localStorage.getItem(VPS_PROVIDERS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, VpsProviderBinding>;
    }
  } catch {
    // ignore
  }
  return {};
}

export function getActiveVpsBinding(deviceId: string): VpsProviderBinding | null {
  const all = loadVpsBindings();
  const b = all[deviceId];
  return isVpsBindingActive(b) ? b : null;
}

export function saveVpsBinding(
  deviceId: string,
  binding: { provider: VpsProviderKind; veid: string; apiKey: string } | null
): Record<string, VpsProviderBinding> {
  const all = loadVpsBindings();
  const now = Date.now();
  if (binding && binding.veid.trim() && binding.apiKey.trim()) {
    all[deviceId] = {
      provider: binding.provider,
      veid: binding.veid.trim(),
      apiKey: binding.apiKey.trim(),
      updated_at: now,
    };
  } else {
    const prev = all[deviceId];
    all[deviceId] = {
      provider: prev?.provider || 'bandwagon',
      veid: '',
      apiKey: '',
      updated_at: prev?.updated_at || now - 1,
      deleted_at: now,
    };
  }
  try {
    localStorage.setItem(VPS_PROVIDERS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // ignore
  }
  invalidateKiwiLiveCache(deviceId);
  notifyLocalVaultChanged();
  try {
    window.dispatchEvent(new CustomEvent(VPS_PROVIDERS_CHANGED_EVENT, { detail: { deviceId } }));
  } catch {
    // ignore
  }
  return all;
}

export function mergeVpsBindings(
  local?: Record<string, VpsProviderBinding>,
  incoming?: Record<string, VpsProviderBinding>
): Record<string, VpsProviderBinding> {
  const out: Record<string, VpsProviderBinding> = {};
  const ids = new Set<string>([...Object.keys(local || {}), ...Object.keys(incoming || {})]);
  for (const id of ids) {
    const a = local?.[id];
    const b = incoming?.[id];
    if (a && !b) {
      out[id] = a;
    } else if (!a && b) {
      out[id] = b;
    } else if (a && b) {
      const aTs = Math.max(a.updated_at || 0, a.deleted_at || 0);
      const bTs = Math.max(b.updated_at || 0, b.deleted_at || 0);
      out[id] = bTs >= aTs ? b : a;
    }
  }
  return out;
}

// --- In-memory TTL cache + in-flight deduplication so KiwiVM rate limits are never hit ---
const LIVE_CACHE_TTL_MS = 120_000; // 2 minutes
const liveInfoCache = new Map<string, KiwiLiveInfo>();
const liveInfoInFlight = new Map<string, Promise<{ ok: boolean; info?: KiwiLiveInfo; error?: string }>>();

function cacheKey(veid: string): string {
  return `bwg:${veid.trim()}`;
}

export function getCachedKiwiLiveInfo(veid?: string): KiwiLiveInfo | null {
  if (!veid?.trim()) return null;
  return liveInfoCache.get(cacheKey(veid)) || null;
}

export function invalidateKiwiLiveCache(deviceIdOrVeid?: string): void {
  if (!deviceIdOrVeid) {
    liveInfoCache.clear();
    return;
  }
  const byDev = loadVpsBindings()[deviceIdOrVeid];
  if (byDev?.veid) {
    liveInfoCache.delete(cacheKey(byDev.veid));
  }
  liveInfoCache.delete(cacheKey(deviceIdOrVeid));
}

async function callKiwiVM(
  binding: { veid: string; apiKey: string },
  endpoint: string,
  params?: Record<string, string>
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  if (!window.wangcontrol?.kiwivmCall) {
    return { ok: false, error: '当前运行环境不支持调用搬瓦工 KiwiVM API（请使用桌面客户端）' };
  }
  return window.wangcontrol.kiwivmCall({
    veid: binding.veid.trim(),
    apiKey: binding.apiKey.trim(),
    endpoint,
    params,
  });
}

function parseKiwiLiveInfo(veid: string, d: Record<string, unknown>): KiwiLiveInfo {
  const multiplier = Number(d.monthly_data_multiplier) > 0 ? Number(d.monthly_data_multiplier) : 1;
  const rawCounter = Number(d.data_counter) || 0;
  const rawQuota = Number(d.plan_monthly_data) || 0;
  const usedBytes = Math.round(rawCounter * multiplier);
  const quotaBytes = Math.round(rawQuota * multiplier);
  const usedPct = quotaBytes > 0 ? Math.min(100, (usedBytes / quotaBytes) * 100) : 0;

  const vzStatus = (d.vz_status && typeof d.vz_status === 'object' ? d.vz_status : null) as
    | Record<string, unknown>
    | null;
  const vzQuota = (d.vz_quota && typeof d.vz_quota === 'object' ? d.vz_quota : null) as
    | Record<string, unknown>
    | null;

  const veStatusRaw =
    (typeof d.ve_status === 'string' && d.ve_status) ||
    (vzStatus && typeof vzStatus.status === 'string' && vzStatus.status) ||
    'Unknown';

  const planRamBytes = Number(d.plan_ram) || 0;
  const memAvailKb = Number(d.mem_available_kb) || 0;
  const usedRamBytes =
    memAvailKb > 0 && planRamBytes > memAvailKb * 1024 ? planRamBytes - memAvailKb * 1024 : 0;

  const usedDiskBytes =
    Number(d.ve_used_disk_space_b) || (vzQuota ? Number(vzQuota.occupied_kb || 0) * 1024 : 0) || 0;

  const ipList = Array.isArray(d.ip_addresses)
    ? d.ip_addresses.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : [];

  return {
    veid: veid.trim(),
    vmType: String(d.vm_type || 'kvm'),
    hostname: String(d.live_hostname || d.hostname || ''),
    nodeLocation: String(d.node_location || ''),
    nodeDatacenter: String(d.node_datacenter || d.node_location || ''),
    plan: String(d.plan || ''),
    os: String(d.os || ''),
    ipAddresses: ipList,
    sshPort: Number(d.ssh_port) || 22,
    planRamBytes,
    planDiskBytes: Number(d.plan_disk) || 0,
    planSwapBytes: Number(d.plan_swap) || 0,
    usedDiskBytes,
    usedRamBytes,
    loadAverage: String(d.load_average || (vzStatus?.load_average ?? '') || ''),
    veStatus: veStatusRaw,
    suspended: Boolean(d.suspended),
    isCpuThrottled: Boolean(Number(d.is_cpu_throttled) || d.is_cpu_throttled === true),
    isDiskThrottled: Boolean(Number(d.is_disk_throttled) || d.is_disk_throttled === true),
    monthlyMultiplier: multiplier,
    usedBytes,
    quotaBytes,
    usedPct,
    nextResetTs: Number(d.data_next_reset) || 0,
    fetchedAt: Date.now(),
  };
}

export async function fetchKiwiLiveInfo(
  binding: { veid: string; apiKey: string },
  opts?: { force?: boolean }
): Promise<{ ok: boolean; info?: KiwiLiveInfo; error?: string }> {
  const key = cacheKey(binding.veid);
  if (!opts?.force) {
    const cached = liveInfoCache.get(key);
    if (cached && Date.now() - cached.fetchedAt < LIVE_CACHE_TTL_MS) {
      return { ok: true, info: cached };
    }
  }
  const existing = liveInfoInFlight.get(key);
  if (existing) return existing;

  const p = (async () => {
    const res = await callKiwiVM(binding, 'getLiveServiceInfo');
    if (!res.ok || !res.data) {
      return { ok: false, error: res.error || '获取搬瓦工实例状态失败' };
    }
    const info = parseKiwiLiveInfo(binding.veid, res.data);
    liveInfoCache.set(key, info);
    return { ok: true, info };
  })();

  liveInfoInFlight.set(key, p);
  try {
    return await p;
  } finally {
    if (liveInfoInFlight.get(key) === p) {
      liveInfoInFlight.delete(key);
    }
  }
}

export async function runKiwiPowerAction(
  binding: { veid: string; apiKey: string },
  action: 'start' | 'stop' | 'restart' | 'kill'
): Promise<{ ok: boolean; error?: string }> {
  const res = await callKiwiVM(binding, action);
  if (res.ok) {
    liveInfoCache.delete(cacheKey(binding.veid));
  }
  return { ok: res.ok, error: res.error };
}

export async function fetchKiwiSnapshots(
  binding: { veid: string; apiKey: string }
): Promise<{ ok: boolean; snapshots?: KiwiSnapshotItem[]; error?: string }> {
  const res = await callKiwiVM(binding, 'snapshot/list');
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || '获取快照列表失败' };
  }
  const rawList = Array.isArray(res.data.snapshots) ? res.data.snapshots : [];
  const snapshots: KiwiSnapshotItem[] = rawList
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      fileName: String(item.fileName || ''),
      os: String(item.os || ''),
      description: String(item.description || ''),
      sizeBytes: Number(item.size) || 0,
      uncompressedBytes: Number(item.uncompressed) || 0,
      md5: String(item.md5 || ''),
      sticky: Boolean(item.sticky === true || Number(item.sticky) === 1),
      purgesInSec: Number(item.purgesIn) || 0,
      downloadLink: String(item.downloadLink || ''),
    }))
    .filter((s) => Boolean(s.fileName));
  return { ok: true, snapshots };
}

export async function createKiwiSnapshot(
  binding: { veid: string; apiKey: string },
  description?: string
): Promise<{ ok: boolean; notificationEmail?: string; error?: string }> {
  const params: Record<string, string> = {};
  if (description?.trim()) {
    params.description = description.trim();
  }
  const res = await callKiwiVM(binding, 'snapshot/create', params);
  return {
    ok: res.ok,
    notificationEmail: typeof res.data?.notificationEmail === 'string' ? res.data.notificationEmail : undefined,
    error: res.error,
  };
}

export async function restoreKiwiSnapshot(
  binding: { veid: string; apiKey: string },
  fileName: string
): Promise<{ ok: boolean; error?: string }> {
  const res = await callKiwiVM(binding, 'snapshot/restore', { snapshot: fileName });
  if (res.ok) {
    liveInfoCache.delete(cacheKey(binding.veid));
  }
  return { ok: res.ok, error: res.error };
}

export async function deleteKiwiSnapshot(
  binding: { veid: string; apiKey: string },
  fileName: string
): Promise<{ ok: boolean; error?: string }> {
  const res = await callKiwiVM(binding, 'snapshot/delete', { snapshot: fileName });
  return { ok: res.ok, error: res.error };
}

export async function toggleKiwiSnapshotSticky(
  binding: { veid: string; apiKey: string },
  fileName: string,
  sticky: boolean
): Promise<{ ok: boolean; error?: string }> {
  const res = await callKiwiVM(binding, 'snapshot/toggleSticky', {
    snapshot: fileName,
    sticky: sticky ? '1' : '0',
  });
  return { ok: res.ok, error: res.error };
}

export async function fetchKiwiMigrateLocations(
  binding: { veid: string; apiKey: string }
): Promise<{ ok: boolean; data?: KiwiMigrateLocations; error?: string }> {
  const res = await callKiwiVM(binding, 'migrate/getLocations');
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || '获取可用迁移机房失败' };
  }
  const currentLocation = String(res.data.currentLocation || '');
  const locIds = Array.isArray(res.data.locations)
    ? res.data.locations.filter((x): x is string => typeof x === 'string')
    : [];
  const descriptions = (
    res.data.descriptions && typeof res.data.descriptions === 'object' ? res.data.descriptions : {}
  ) as Record<string, string>;
  const multipliers = (
    res.data.dataTransferMultipliers && typeof res.data.dataTransferMultipliers === 'object'
      ? res.data.dataTransferMultipliers
      : {}
  ) as Record<string, number>;

  const allIds = Array.from(new Set([...(currentLocation ? [currentLocation] : []), ...locIds]));
  const locations = allIds.map((id) => ({
    id,
    description: descriptions[id] || id,
    multiplier: Number(multipliers[id]) > 0 ? Number(multipliers[id]) : 1,
    isCurrent: id === currentLocation,
  }));
  return {
    ok: true,
    data: {
      currentLocation,
      locations,
    },
  };
}

export async function startKiwiMigration(
  binding: { veid: string; apiKey: string },
  location: string
): Promise<{ ok: boolean; newIps?: string[]; notificationEmail?: string; error?: string }> {
  const res = await callKiwiVM(binding, 'migrate/start', { location });
  if (res.ok) {
    liveInfoCache.delete(cacheKey(binding.veid));
  }
  const newIps = Array.isArray(res.data?.newIps)
    ? res.data!.newIps.filter((x): x is string => typeof x === 'string')
    : undefined;
  return {
    ok: res.ok,
    newIps,
    notificationEmail: typeof res.data?.notificationEmail === 'string' ? res.data.notificationEmail : undefined,
    error: res.error,
  };
}

export function formatKiwiResetDate(tsSec: number): { dateStr: string; daysLeft: number; resetDay: number } {
  if (!tsSec || tsSec <= 0) {
    return { dateStr: '--', daysLeft: 0, resetDay: 1 };
  }
  const d = new Date(tsSec * 1000);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const diffMs = Math.max(0, tsSec * 1000 - Date.now());
  const daysLeft = Math.ceil(diffMs / 86_400_000);
  return {
    dateStr: `${yyyy}-${mm}-${dd}`,
    daysLeft,
    resetDay: d.getDate(),
  };
}

export function formatKiwiPurgeCountdown(sec: number): string {
  if (!sec || sec <= 0) return '永久保留';
  const days = Math.floor(sec / 86400);
  if (days >= 1) return `${days} 天后过期`;
  const hrs = Math.max(1, Math.floor(sec / 3600));
  return `${hrs} 小时后过期`;
}

export function extractKiwiDcBadge(datacenter: string, location?: string): string {
  const raw = (datacenter || '').trim();
  if (!raw) return (location || '').trim();
  const dcMatch = raw.match(/\b(DC\d+[A-Z0-9-]*)\b/i);
  if (dcMatch) return dcMatch[1].toUpperCase();
  const codeMatch = raw.match(/\b([A-Z]{2,5}_\d+)\b/);
  if (codeMatch) return codeMatch[1];
  const beforeParen = raw.split('(')[0].trim();
  const afterColon = beforeParen.includes(':') ? beforeParen.split(':').slice(1).join(':').trim() : beforeParen;
  const candidate = afterColon || beforeParen || (location || '').trim();
  return candidate.length > 18 ? `${candidate.slice(0, 17)}…` : candidate;
}
