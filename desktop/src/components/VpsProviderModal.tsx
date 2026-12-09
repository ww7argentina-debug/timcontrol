import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  Camera,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  Eye,
  EyeOff,
  Globe,
  HardDrive,
  Pin,
  PinOff,
  Play,
  Power,
  RefreshCw,
  RotateCcw,
  Server,
  ShieldCheck,
  Square,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import {
  createKiwiSnapshot,
  deleteKiwiSnapshot,
  extractKiwiDcBadge,
  fetchKiwiLiveInfo,
  fetchKiwiMigrateLocations,
  fetchKiwiSnapshots,
  formatKiwiPurgeCountdown,
  formatKiwiResetDate,
  getActiveVpsBinding,
  getCachedKiwiLiveInfo,
  KiwiLiveInfo,
  KiwiMigrateLocations,
  KiwiSnapshotItem,
  restoreKiwiSnapshot,
  runKiwiPowerAction,
  saveVpsBinding,
  startKiwiMigration,
  toggleKiwiSnapshotSticky,
  VpsProviderBinding,
} from '../lib/vpsProvider';
import { formatBytesShort, meterTone } from '../lib/trafficFormat';

export interface VpsProviderModalProps {
  open: boolean;
  deviceId: string;
  hostLabel: string;
  initialTab?: 'overview' | 'snapshots' | 'migrate' | 'config';
  onClose: () => void;
  onBindingChanged?: () => void;
}

type PanelTab = 'overview' | 'snapshots' | 'migrate' | 'config';

// Full BandwagonHost KiwiVM Out-of-Band Control Panel (Explicit X / Close dismissal ONLY; never backdrop-close)
export const VpsProviderModal: React.FC<VpsProviderModalProps> = ({
  open,
  deviceId,
  hostLabel,
  initialTab = 'overview',
  onClose,
  onBindingChanged,
}) => {
  const [binding, setBinding] = useState<VpsProviderBinding | null>(() => getActiveVpsBinding(deviceId));
  const [tab, setTab] = useState<PanelTab>(initialTab);

  // Config form state
  const [veidInput, setVeidInput] = useState('');
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [testingCfg, setTestingCfg] = useState(false);

  // Live info state
  const [liveInfo, setLiveInfo] = useState<KiwiLiveInfo | null>(null);
  const [loadingLive, setLoadingLive] = useState(false);
  const [copiedIp, setCopiedIp] = useState('');

  // Power action state
  const [pendingPower, setPendingPower] = useState<'start' | 'stop' | 'restart' | 'kill' | null>(null);
  const [powerBusy, setPowerBusy] = useState(false);

  // Snapshots state
  const [snapshots, setSnapshots] = useState<KiwiSnapshotItem[]>([]);
  const [loadingSnaps, setLoadingSnaps] = useState(false);
  const [snapLoaded, setSnapLoaded] = useState(false);
  const [snapDesc, setSnapDesc] = useState('');
  const [creatingSnap, setCreatingSnap] = useState(false);
  const [snapBusyFile, setSnapBusyFile] = useState<string | null>(null);
  const [confirmSnapAction, setConfirmSnapAction] = useState<{
    fileName: string;
    kind: 'restore' | 'delete';
  } | null>(null);

  // Migration state
  const [migrateData, setMigrateData] = useState<KiwiMigrateLocations | null>(null);
  const [loadingMigrate, setLoadingMigrate] = useState(false);
  const [migrateLoaded, setMigrateLoaded] = useState(false);
  const [selectedLoc, setSelectedLoc] = useState('');
  const [confirmMigrate, setConfirmMigrate] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [migrationNewIps, setMigrationNewIps] = useState<string[]>([]);

  // Global feedback banner
  const [feedback, setFeedback] = useState<{ kind: 'info' | 'ok' | 'err'; text: string } | null>(null);

  const loadLive = useCallback(async (b: VpsProviderBinding, force = false) => {
    setLoadingLive(true);
    try {
      const res = await fetchKiwiLiveInfo(b, { force });
      if (res.ok && res.info) {
        setLiveInfo(res.info);
        if (force) {
          setFeedback({ kind: 'ok', text: `已同步搬瓦工官方实时状态（VEID #${res.info.veid}）` });
        }
      } else {
        setFeedback({ kind: 'err', text: res.error || '拉取搬瓦工实例信息失败' });
      }
    } finally {
      setLoadingLive(false);
    }
  }, []);

  const loadSnapshots = useCallback(async (b: VpsProviderBinding) => {
    setLoadingSnaps(true);
    try {
      const res = await fetchKiwiSnapshots(b);
      if (res.ok && res.snapshots) {
        setSnapshots(res.snapshots);
      } else {
        setFeedback({ kind: 'err', text: res.error || '获取快照列表失败' });
      }
    } finally {
      setSnapLoaded(true);
      setLoadingSnaps(false);
    }
  }, []);

  const loadLocations = useCallback(async (b: VpsProviderBinding) => {
    setLoadingMigrate(true);
    try {
      const res = await fetchKiwiMigrateLocations(b);
      if (res.ok && res.data) {
        setMigrateData(res.data);
      } else {
        setFeedback({ kind: 'err', text: res.error || '获取可用迁移机房失败' });
      }
    } finally {
      setMigrateLoaded(true);
      setLoadingMigrate(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const active = getActiveVpsBinding(deviceId);
    setBinding(active);
    setVeidInput(active?.veid || '');
    setApiKeyInput(active?.apiKey || '');
    setShowKey(false);
    setFeedback(null);
    setPendingPower(null);
    setConfirmSnapAction(null);
    setConfirmMigrate(false);
    setSelectedLoc('');
    setMigrationNewIps([]);
    setSnapLoaded(false);
    setMigrateLoaded(false);
    if (active) {
      setTab(initialTab);
      const cached = getCachedKiwiLiveInfo(active.veid);
      if (cached) setLiveInfo(cached);
      void loadLive(active, false);
    } else {
      setLiveInfo(null);
      setTab('config');
    }
  }, [open, deviceId, initialTab, loadLive]);

  useEffect(() => {
    if (!open || !binding) return;
    if (tab === 'snapshots' && !snapLoaded && !loadingSnaps) {
      void loadSnapshots(binding);
    } else if (tab === 'migrate' && !migrateLoaded && !loadingMigrate) {
      void loadLocations(binding);
    }
  }, [open, binding, tab, snapLoaded, loadingSnaps, migrateLoaded, loadingMigrate, loadSnapshots, loadLocations]);

  if (!open) return null;

  const handleCopyText = async (txt: string) => {
    try {
      if (window.wangcontrol?.writeClipboard) {
        await window.wangcontrol.writeClipboard(txt);
      } else {
        await navigator.clipboard.writeText(txt);
      }
      setCopiedIp(txt);
      window.setTimeout(() => setCopiedIp((cur) => (cur === txt ? '' : cur)), 1800);
    } catch {
      // ignore
    }
  };

  const handleTestAndSaveConfig = async () => {
    const v = veidInput.trim();
    const k = apiKeyInput.trim();
    if (!v || !k) {
      setFeedback({ kind: 'err', text: '请先填写搬瓦工 VEID 和 API Key' });
      return;
    }
    setTestingCfg(true);
    setFeedback({ kind: 'info', text: '正在连接搬瓦工 KiwiVM API 验证凭据...' });
    try {
      const res = await fetchKiwiLiveInfo({ veid: v, apiKey: k }, { force: true });
      if (!res.ok || !res.info) {
        setFeedback({ kind: 'err', text: res.error || '验证失败，请核对 VEID 与 API Key' });
        return;
      }
      saveVpsBinding(deviceId, { provider: 'bandwagon', veid: v, apiKey: k });
      const fresh = getActiveVpsBinding(deviceId);
      setBinding(fresh);
      setLiveInfo(res.info);
      setSnapLoaded(false);
      setMigrateLoaded(false);
      onBindingChanged?.();
      setFeedback({
        kind: 'ok',
        text: `已绑定搬瓦工实例 #${res.info.veid}（${res.info.nodeDatacenter} · ${res.info.plan}），已纳入端到端加密同步`,
      });
      setTab('overview');
    } finally {
      setTestingCfg(false);
    }
  };

  const handleUnbind = () => {
    saveVpsBinding(deviceId, null);
    setBinding(null);
    setLiveInfo(null);
    setVeidInput('');
    setApiKeyInput('');
    setSnapshots([]);
    setMigrateData(null);
    onBindingChanged?.();
    setFeedback({ kind: 'info', text: '已解绑该主机的搬瓦工 KiwiVM API 凭据' });
    setTab('config');
  };

  const handleExecutePower = async (action: 'start' | 'stop' | 'restart' | 'kill') => {
    if (!binding || powerBusy) return;
    setPowerBusy(true);
    setPendingPower(null);
    const labelMap = { start: '开机', stop: '安全关机', restart: '重启', kill: '强制断电' };
    setFeedback({ kind: 'info', text: `正在向搬瓦工实例 #${binding.veid} 下发「${labelMap[action]}」指令...` });
    try {
      const res = await runKiwiPowerAction(binding, action);
      if (res.ok) {
        setFeedback({
          kind: 'ok',
          text: `「${labelMap[action]}」指令已受理，实例将在数秒内完成状态切换`,
        });
        window.setTimeout(() => {
          if (binding) void loadLive(binding, true);
        }, 3500);
      } else {
        setFeedback({ kind: 'err', text: res.error || `下发${labelMap[action]}指令失败` });
      }
    } finally {
      setPowerBusy(false);
    }
  };

  const handleCreateSnapshot = async () => {
    if (!binding || creatingSnap) return;
    setCreatingSnap(true);
    setFeedback({ kind: 'info', text: '正在请求搬瓦工创建整机快照（期间 VPS 会短暂重启数秒）...' });
    try {
      const res = await createKiwiSnapshot(binding, snapDesc.trim() || `WANG-Control-${new Date().toISOString().slice(0, 10)}`);
      if (res.ok) {
        setSnapDesc('');
        setFeedback({
          kind: 'ok',
          text: `快照任务已提交${res.notificationEmail ? `（完成后将通知 ${res.notificationEmail}）` : ''}，请稍候点击刷新查看`,
        });
        window.setTimeout(() => {
          void loadSnapshots(binding);
        }, 3000);
      } else {
        setFeedback({ kind: 'err', text: res.error || '创建快照失败' });
      }
    } finally {
      setCreatingSnap(false);
    }
  };

  const handleToggleSticky = async (snap: KiwiSnapshotItem) => {
    if (!binding || snapBusyFile) return;
    setSnapBusyFile(snap.fileName);
    try {
      const nextSticky = !snap.sticky;
      const res = await toggleKiwiSnapshotSticky(binding, snap.fileName, nextSticky);
      if (res.ok) {
        setSnapshots((prev) =>
          prev.map((s) => (s.fileName === snap.fileName ? { ...s, sticky: nextSticky } : s))
        );
        setFeedback({
          kind: 'ok',
          text: nextSticky ? '已设为永久固定快照（不会在 30 天后自动清理）' : '已取消永久固定',
        });
      } else {
        setFeedback({ kind: 'err', text: res.error || '更新快照固定状态失败' });
      }
    } finally {
      setSnapBusyFile(null);
    }
  };

  const handleConfirmSnapAction = async () => {
    if (!binding || !confirmSnapAction || snapBusyFile) return;
    const { fileName, kind } = confirmSnapAction;
    setSnapBusyFile(fileName);
    setConfirmSnapAction(null);
    setFeedback({
      kind: 'info',
      text: kind === 'restore' ? `正在回滚恢复快照 ${fileName}...` : `正在删除快照 ${fileName}...`,
    });
    try {
      const res =
        kind === 'restore'
          ? await restoreKiwiSnapshot(binding, fileName)
          : await deleteKiwiSnapshot(binding, fileName);
      if (res.ok) {
        if (kind === 'delete') {
          setSnapshots((prev) => prev.filter((s) => s.fileName !== fileName));
          setFeedback({ kind: 'ok', text: `已删除快照 ${fileName}` });
        } else {
          setFeedback({
            kind: 'ok',
            text: `已发起快照回滚恢复（${fileName}），VPS 将自动重启并恢复至该时间点`,
          });
        }
      } else {
        setFeedback({ kind: 'err', text: res.error || (kind === 'restore' ? '快照恢复失败' : '快照删除失败') });
      }
    } finally {
      setSnapBusyFile(null);
    }
  };

  const handleStartMigration = async () => {
    if (!binding || !selectedLoc || migrating) return;
    setMigrating(true);
    setConfirmMigrate(false);
    setMigrationNewIps([]);
    setFeedback({ kind: 'info', text: `正在发起向机房「${selectedLoc}」的迁移任务...` });
    try {
      const res = await startKiwiMigration(binding, selectedLoc);
      if (res.ok) {
        if (res.newIps && res.newIps.length > 0) {
          setMigrationNewIps(res.newIps);
        }
        setFeedback({
          kind: 'ok',
          text: `已开始迁移至 ${selectedLoc}${
            res.newIps && res.newIps.length > 0 ? `，新分配 IP：${res.newIps.join(', ')}` : ''
          }${res.notificationEmail ? `（完成后会发送邮件至 ${res.notificationEmail}）` : ''}`,
        });
      } else {
        setFeedback({ kind: 'err', text: res.error || '发起机房迁移失败' });
      }
    } finally {
      setMigrating(false);
    }
  };

  const resetInfo = liveInfo ? formatKiwiResetDate(liveInfo.nextResetTs) : null;
  const isRunning = Boolean(liveInfo && /running/i.test(liveInfo.veStatus));
  const powerLabels: Record<'start' | 'stop' | 'restart' | 'kill', string> = {
    start: '开机 (Start)',
    stop: '安全关机 (Stop)',
    restart: '重启 (Restart)',
    kill: '强制断电 (Kill)',
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card kiwi-modal">
        <div className="kiwi-modal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span className="settings-nav-icon cyan">
              <Cloud size={14} />
            </span>
            <div style={{ minWidth: 0 }}>
              <div className="kiwi-modal-title">
                <span>搬瓦工 KiwiVM 面板 — {hostLabel}</span>
                {binding && (
                  <span className="badge badge-blue" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    VEID #{binding.veid}
                  </span>
                )}
              </div>
              <div className="kiwi-modal-sub">
                带外 API 直连管控（官方精准流量、电源救援、快照回滚与一键换机房）· 凭据端到端加密同步
              </div>
            </div>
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

        <div className="kiwi-tab-bar">
          <button
            type="button"
            className={`kiwi-tab-btn ${tab === 'overview' ? 'active' : ''}`}
            disabled={!binding}
            onClick={() => setTab('overview')}
          >
            <Server size={13} />
            <span>状态与电源</span>
          </button>
          <button
            type="button"
            className={`kiwi-tab-btn ${tab === 'snapshots' ? 'active' : ''}`}
            disabled={!binding}
            onClick={() => setTab('snapshots')}
          >
            <Camera size={13} />
            <span>快照管理</span>
            {snapLoaded && (
              <span className="kiwi-tab-count">{snapshots.length}</span>
            )}
          </button>
          <button
            type="button"
            className={`kiwi-tab-btn ${tab === 'migrate' ? 'active' : ''}`}
            disabled={!binding}
            onClick={() => setTab('migrate')}
          >
            <ArrowRightLeft size={13} />
            <span>切换机房</span>
          </button>
          <button
            type="button"
            className={`kiwi-tab-btn ${tab === 'config' ? 'active' : ''}`}
            onClick={() => setTab('config')}
          >
            <ShieldCheck size={13} />
            <span>API 凭据</span>
          </button>
        </div>

        <div className="kiwi-modal-body">
          {feedback && (
            <div className={`modal-feedback ${feedback.kind}`} style={{ marginTop: 0, marginBottom: 12 }}>
              {feedback.kind === 'ok' && <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: 1 }} />}
              <span>{feedback.text}</span>
            </div>
          )}

          {/* TAB 1: Overview & Power Controls */}
          {tab === 'overview' && binding && (
            <div className="kiwi-stack">
              {/* Alerts if suspended or throttled */}
              {liveInfo && (liveInfo.suspended || liveInfo.isCpuThrottled || liveInfo.isDiskThrottled) && (
                <div className="kiwi-alert-banner">
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <div>
                    {liveInfo.suspended && <strong>实例当前已被暂停（Suspended）！请检查是否超流量或违规。 </strong>}
                    {liveInfo.isCpuThrottled && <span>检测到 CPU 限速中（高负载触发保护）。 </span>}
                    {liveInfo.isDiskThrottled && <span>检测到磁盘 IO 限速中。</span>}
                  </div>
                </div>
              )}

              {/* Live Status & Hardware Card */}
              <div className="settings-group-card">
                <div className="settings-group-head">
                  <div className="settings-group-title">
                    <span className={`dot ${liveInfo?.suspended ? 'offline' : isRunning ? 'online' : 'offline'}`} />
                    <span className="kiwi-card-title-text">实例实时状态</span>
                    {liveInfo && (
                      <span className={`badge ${liveInfo.suspended ? 'badge-red' : isRunning ? 'badge-green' : 'badge-amber'}`}>
                        {liveInfo.suspended ? '已暂停' : isRunning ? '运行中 Running' : liveInfo.veStatus}
                      </span>
                    )}
                    {liveInfo?.nodeDatacenter && (
                      <span className="badge badge-blue" title={liveInfo.nodeDatacenter}>
                        {extractKiwiDcBadge(liveInfo.nodeDatacenter, liveInfo.nodeLocation)}
                      </span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ width: 92, justifyContent: 'center', flexShrink: 0 }}
                    disabled={loadingLive}
                    onClick={() => void loadLive(binding, true)}
                  >
                    <RefreshCw size={12} className={loadingLive ? 'spin' : ''} />
                    {loadingLive ? '同步中' : '刷新状态'}
                  </button>
                </div>

                {liveInfo?.nodeDatacenter && (
                  <div className="kiwi-dc-strip" title={liveInfo.nodeDatacenter}>
                    <span className="kiwi-dc-label">机房线路</span>
                    <span className="kiwi-dc-text">{liveInfo.nodeDatacenter}</span>
                  </div>
                )}

                {liveInfo ? (
                  <div className="kiwi-info-grid srv-num">
                    <div className="kiwi-info-cell">
                      <span className="kiwi-info-k">套餐规格</span>
                      <span className="kiwi-info-v" title={liveInfo.plan}>{liveInfo.plan || '--'}</span>
                    </div>
                    <div className="kiwi-info-cell">
                      <span className="kiwi-info-k">物理位置</span>
                      <span className="kiwi-info-v" title={liveInfo.nodeLocation}>{liveInfo.nodeLocation || '--'}</span>
                    </div>
                    <div className="kiwi-info-cell">
                      <span className="kiwi-info-k">操作系统</span>
                      <span className="kiwi-info-v" title={liveInfo.os}>{liveInfo.os || '--'}</span>
                    </div>
                    <div className="kiwi-info-cell">
                      <span className="kiwi-info-k">公网 IP · SSH</span>
                      <span className="kiwi-info-v kiwi-info-v-row">
                        {liveInfo.ipAddresses[0] ? (
                          <button
                            type="button"
                            className="kiwi-ip-copy"
                            onClick={() => void handleCopyText(liveInfo.ipAddresses[0])}
                            title="点击复制公网 IP"
                          >
                            <span>{liveInfo.ipAddresses[0]}</span>
                            {copiedIp === liveInfo.ipAddresses[0] ? (
                              <Check size={11} color="#34d399" />
                            ) : (
                              <Copy size={11} />
                            )}
                          </button>
                        ) : (
                          '--'
                        )}
                        <span style={{ color: 'var(--text-muted)', marginLeft: 6 }}>:{liveInfo.sshPort}</span>
                      </span>
                    </div>
                    <div className="kiwi-info-cell">
                      <span className="kiwi-info-k">内存配额</span>
                      <span className="kiwi-info-v">
                        {liveInfo.usedRamBytes > 0
                          ? `${formatBytesShort(liveInfo.usedRamBytes)} / ${formatBytesShort(liveInfo.planRamBytes)}`
                          : formatBytesShort(liveInfo.planRamBytes)}
                      </span>
                    </div>
                    <div className="kiwi-info-cell">
                      <span className="kiwi-info-k">磁盘占用</span>
                      <span className="kiwi-info-v">
                        {liveInfo.usedDiskBytes > 0
                          ? `${formatBytesShort(liveInfo.usedDiskBytes)} / ${formatBytesShort(liveInfo.planDiskBytes)}`
                          : formatBytesShort(liveInfo.planDiskBytes)}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="kiwi-empty-state">
                    {loadingLive ? '正在向搬瓦工 KiwiVM 拉取实例实时信息（最长约 10 秒）...' : '点击右上角「刷新状态」拉取最新数据'}
                  </div>
                )}
              </div>

              {/* Official Billing Traffic Card */}
              <div className="settings-group-card">
                <div className="settings-group-head">
                  <div className="settings-group-title">
                    <Globe size={14} color="#60a5fa" />
                    <span className="kiwi-card-title-text">搬瓦工官方计费流量</span>
                    {liveInfo && liveInfo.monthlyMultiplier !== 1 && (
                      <span className="badge badge-amber" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        机房倍率 {liveInfo.monthlyMultiplier}x
                      </span>
                    )}
                  </div>
                  {resetInfo && (
                    <span className="badge badge-muted" style={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                      下次重置 {resetInfo.dateStr} · 剩 {resetInfo.daysLeft} 天
                    </span>
                  )}
                </div>

                {liveInfo ? (
                  <div className="kiwi-traffic-box srv-num">
                    <div className="kiwi-traffic-nums">
                      <span className="kiwi-traffic-used">{formatBytesShort(liveInfo.usedBytes)}</span>
                      <span className="kiwi-traffic-slash">/</span>
                      <span className="kiwi-traffic-quota">{formatBytesShort(liveInfo.quotaBytes)}</span>
                      <span className={`kiwi-traffic-pct ${meterTone(liveInfo.usedPct)}`}>
                        {liveInfo.usedPct.toFixed(1)}%
                      </span>
                    </div>
                    <div className="srv-meter-track" style={{ height: 7 }}>
                      <div
                        className={`srv-meter-fill ${meterTone(liveInfo.usedPct)}`}
                        style={{ width: `${Math.min(100, Math.max(0, liveInfo.usedPct))}%` }}
                      />
                    </div>
                    <div className="kiwi-traffic-hint">
                      <span>已按官方倍率 ({liveInfo.monthlyMultiplier}x) 换算，与搬瓦工后台账单 100% 一致</span>
                      <span>
                        同步于 {new Date(liveInfo.fetchedAt).toTimeString().slice(0, 8)}
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="kiwi-empty-state">等待官方计费数据...</div>
                )}
              </div>

              {/* Out-of-Band Power Control Card */}
              <div className="settings-group-card">
                <div className="settings-group-head">
                  <div className="settings-group-title">
                    <Power size={14} color="#f59e0b" />
                    <span className="kiwi-card-title-text">带外电源救援</span>
                  </div>
                  <span className="kiwi-head-hint">
                    死机、崩溃或防火墙误封时直连宿主机电源
                  </span>
                </div>

                <div className="kiwi-power-grid">
                  <button
                    type="button"
                    className="btn kiwi-power-btn start"
                    disabled={powerBusy}
                    onClick={() => setPendingPower('start')}
                  >
                    <Play size={13} />
                    <span>开机 Start</span>
                  </button>
                  <button
                    type="button"
                    className="btn kiwi-power-btn restart"
                    disabled={powerBusy}
                    onClick={() => setPendingPower('restart')}
                  >
                    <RotateCcw size={13} />
                    <span>重启 Restart</span>
                  </button>
                  <button
                    type="button"
                    className="btn kiwi-power-btn stop"
                    disabled={powerBusy}
                    onClick={() => setPendingPower('stop')}
                  >
                    <Square size={12} />
                    <span>关机 Stop</span>
                  </button>
                  <button
                    type="button"
                    className="btn kiwi-power-btn kill"
                    disabled={powerBusy}
                    onClick={() => setPendingPower('kill')}
                  >
                    <Zap size={13} />
                    <span>强制断电 Kill</span>
                  </button>
                </div>

                {pendingPower && (
                  <div className="kiwi-inline-confirm">
                    <span>
                      确认对 <strong>{hostLabel}</strong>（VEID #{binding.veid}）执行{' '}
                      <strong>{powerLabels[pendingPower]}</strong> 吗？
                      {pendingPower === 'kill' && '（强行断电可能丢失未落盘内存数据，仅限死机救援）'}
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setPendingPower(null)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className={`btn btn-sm ${pendingPower === 'kill' || pendingPower === 'stop' ? 'btn-danger-solid' : 'btn-primary'}`}
                        onClick={() => void handleExecutePower(pendingPower)}
                      >
                        确认执行
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 2: Snapshot Management */}
          {tab === 'snapshots' && binding && (
            <div className="kiwi-stack">
              <div className="settings-group-card">
                <div className="settings-group-head">
                  <div className="settings-group-title">
                    <Camera size={14} color="#60a5fa" />
                    <span className="kiwi-card-title-text">创建整机快照</span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ flexShrink: 0 }}
                    disabled={loadingSnaps}
                    onClick={() => void loadSnapshots(binding)}
                  >
                    <RefreshCw size={12} className={loadingSnaps ? 'spin' : ''} />
                    刷新列表
                  </button>
                </div>

                <div style={{ display: 'flex', gap: 8 }}>
                  <input
                    className="glass-input"
                    style={{ flex: 1 }}
                    type="text"
                    placeholder="快照备注（可选，例如：升级内核前备份）"
                    value={snapDesc}
                    disabled={creatingSnap}
                    onChange={(e) => setSnapDesc(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ width: 112, justifyContent: 'center' }}
                    disabled={creatingSnap}
                    onClick={() => void handleCreateSnapshot()}
                  >
                    {creatingSnap ? (
                      <>
                        <RefreshCw size={12} className="spin" />
                        提交中
                      </>
                    ) : (
                      <>
                        <Camera size={12} />
                        创建快照
                      </>
                    )}
                  </button>
                </div>
                <div className="field-hint" style={{ marginTop: 6, marginBottom: 0 }}>
                  创建快照期间 VPS 会短暂重启几秒；普通快照默认保存 30 天，点击右侧图钉可设为「永久固定」。
                </div>
              </div>

              {confirmSnapAction && (
                <div className="kiwi-inline-confirm danger">
                  <span>
                    {confirmSnapAction.kind === 'restore' ? (
                      <>
                        确认回滚恢复快照 <code>{confirmSnapAction.fileName}</code> 吗？<strong>当前磁盘全部数据将被覆盖！</strong>
                      </>
                    ) : (
                      <>
                        确认永久删除快照 <code>{confirmSnapAction.fileName}</code> 吗？删除后无法找回。
                      </>
                    )}
                  </span>
                  <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setConfirmSnapAction(null)}
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-danger-solid"
                      onClick={() => void handleConfirmSnapAction()}
                    >
                      {confirmSnapAction.kind === 'restore' ? '确认回滚恢复' : '确认删除'}
                    </button>
                  </div>
                </div>
              )}

              <div className="settings-group-card" style={{ padding: 0, overflow: 'hidden' }}>
                <table className="kiwi-table">
                  <thead>
                    <tr>
                      <th>快照备注 / 文件名</th>
                      <th style={{ width: 84, textAlign: 'right' }}>大小</th>
                      <th style={{ width: 108 }}>保留期限</th>
                      <th style={{ width: 176, textAlign: 'right' }}>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {loadingSnaps && snapshots.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="kiwi-table-empty">
                          正在读取搬瓦工快照列表...
                        </td>
                      </tr>
                    ) : snapshots.length === 0 ? (
                      <tr>
                        <td colSpan={4} className="kiwi-table-empty">
                          暂无快照，可在上方一键创建整机备份
                        </td>
                      </tr>
                    ) : (
                      snapshots.map((s) => {
                        const busy = snapBusyFile === s.fileName;
                        return (
                          <tr key={s.fileName}>
                            <td>
                              <div className="kiwi-snap-title" title={s.description || s.fileName}>
                                {s.description || s.fileName}
                              </div>
                              <div className="kiwi-snap-sub" title={`${s.fileName} · ${s.os}`}>
                                {s.fileName}
                              </div>
                            </td>
                            <td className="srv-num" style={{ textAlign: 'right' }}>
                              {formatBytesShort(s.sizeBytes)}
                            </td>
                            <td>
                              <span className={`badge ${s.sticky ? 'badge-green' : 'badge-muted'}`}>
                                {s.sticky ? '永久固定' : formatKiwiPurgeCountdown(s.purgesInSec)}
                              </span>
                            </td>
                            <td>
                              <div className="kiwi-snap-actions">
                                <button
                                  type="button"
                                  className={`btn btn-sm btn-icon ${s.sticky ? 'btn-primary' : ''}`}
                                  disabled={busy}
                                  title={s.sticky ? '取消永久固定' : '设为永久固定（防止 30 天自动清理）'}
                                  onClick={() => void handleToggleSticky(s)}
                                >
                                  {s.sticky ? <PinOff size={12} /> : <Pin size={12} />}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={busy}
                                  onClick={() => setConfirmSnapAction({ fileName: s.fileName, kind: 'restore' })}
                                >
                                  回滚
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ color: '#f87171', borderColor: 'rgba(248,113,113,0.32)' }}
                                  disabled={busy}
                                  onClick={() => setConfirmSnapAction({ fileName: s.fileName, kind: 'delete' })}
                                >
                                  <Trash2 size={11} />
                                </button>
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* TAB 3: Datacenter Migration */}
          {tab === 'migrate' && binding && (
            <div className="kiwi-stack">
              <div className="remove-host-relay-warn" style={{ marginBottom: 0 }}>
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                <span>
                  切换机房将<strong>更换全新的公网 IPv4 地址</strong>（并释放原 IPv6），迁移过程约 2~10 分钟且期间断网。若本机是中转 VPS，迁移后请同步更新域名 DNS 解析。
                </span>
              </div>

              {migrationNewIps.length > 0 && (
                <div className="settings-group-card" style={{ borderColor: 'rgba(52,211,153,0.4)' }}>
                  <div style={{ fontSize: 12.5, color: '#6ee7b7', marginBottom: 6, fontWeight: 600 }}>
                    新机房已分配公网 IP（点击复制）：
                  </div>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    {migrationNewIps.map((ip) => (
                      <button
                        key={ip}
                        type="button"
                        className="btn btn-sm"
                        onClick={() => void handleCopyText(ip)}
                      >
                        <span className="srv-num">{ip}</span>
                        {copiedIp === ip ? <Check size={11} color="#34d399" /> : <Copy size={11} />}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="settings-group-card">
                <div className="settings-group-head">
                  <div className="settings-group-title">
                    <ArrowRightLeft size={14} color="#a78bfa" />
                    <span className="kiwi-card-title-text">选择目标机房</span>
                    {migrateData?.currentLocation && (
                      <span className="badge badge-green">当前：{migrateData.currentLocation}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ flexShrink: 0 }}
                    disabled={loadingMigrate}
                    onClick={() => void loadLocations(binding)}
                  >
                    <RefreshCw size={12} className={loadingMigrate ? 'spin' : ''} />
                    刷新机房
                  </button>
                </div>

                {loadingMigrate && !migrateData ? (
                  <div className="kiwi-empty-state">正在拉取该套餐支持的全部迁移机房...</div>
                ) : !migrateData || migrateData.locations.length === 0 ? (
                  <div className="kiwi-empty-state">当前套餐暂未返回可迁移机房列表</div>
                ) : (
                  <div className="kiwi-loc-list">
                    {migrateData.locations.map((loc) => {
                      const isSel = selectedLoc === loc.id;
                      return (
                        <button
                          key={loc.id}
                          type="button"
                          disabled={loc.isCurrent || migrating}
                          className={`kiwi-loc-row ${loc.isCurrent ? 'current' : ''} ${isSel ? 'selected' : ''}`}
                          onClick={() => {
                            setSelectedLoc(loc.id);
                            setConfirmMigrate(false);
                          }}
                        >
                          <div className="kiwi-loc-main">
                            <span className="kiwi-loc-id">{loc.id}</span>
                            <span className="kiwi-loc-desc" title={loc.description}>
                              {loc.description}
                            </span>
                          </div>
                          <div className="kiwi-loc-tags">
                            <span
                              className={`badge ${loc.multiplier === 1 ? 'badge-muted' : 'badge-amber'}`}
                              style={{ fontVariantNumeric: 'tabular-nums' }}
                            >
                              {loc.multiplier}x 流量
                            </span>
                            {loc.isCurrent && <span className="badge badge-green">当前机房</span>}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}

                {selectedLoc && !confirmMigrate && (
                  <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 10 }}>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={migrating}
                      onClick={() => setConfirmMigrate(true)}
                    >
                      <ArrowRightLeft size={13} />
                      迁移到 {selectedLoc}
                    </button>
                  </div>
                )}

                {selectedLoc && confirmMigrate && (
                  <div className="kiwi-inline-confirm danger" style={{ marginTop: 10 }}>
                    <span>
                      最后确认：将 <strong>{hostLabel}</strong> 迁移到 <strong>{selectedLoc}</strong> 并更换 IPv4？
                    </span>
                    <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                      <button type="button" className="btn btn-sm" onClick={() => setConfirmMigrate(false)}>
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger-solid"
                        disabled={migrating}
                        onClick={() => void handleStartMigration()}
                      >
                        {migrating ? '发起中...' : '确认立即迁移'}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* TAB 4: API Credential Configuration */}
          {tab === 'config' && (
            <div className="kiwi-stack">
              <div className="settings-group-card">
                <div className="settings-group-head">
                  <div className="settings-group-title">
                    <HardDrive size={14} color="#38bdf8" />
                    <span className="kiwi-card-title-text">搬瓦工 KiwiVM API 凭据</span>
                  </div>
                  <span className="badge badge-green">E2EE 加密同步</span>
                </div>

                <div className="field" style={{ marginBottom: 10 }}>
                  <label>VEID（KiwiVM 面板 → API 页面中的 Your VEID）</label>
                  <input
                    className="glass-input"
                    style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }}
                    type="text"
                    placeholder="例如：1234567"
                    value={veidInput}
                    disabled={testingCfg}
                    onChange={(e) => setVeidInput(e.target.value)}
                  />
                </div>

                <div className="field" style={{ marginBottom: 12 }}>
                  <label>API Key（KiwiVM 面板 → API 页面中的 Your API KEY）</label>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <input
                      className="glass-input"
                      style={{
                        flex: 1,
                        fontFamily: showKey ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined,
                      }}
                      type={showKey ? 'text' : 'password'}
                      placeholder="例如：private_xxxxxxxxxxxxxxxxxxxx"
                      value={apiKeyInput}
                      disabled={testingCfg}
                      onChange={(e) => setApiKeyInput(e.target.value)}
                    />
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setShowKey((v) => !v)}
                    >
                      {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                      {showKey ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  {binding ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ color: '#f87171', borderColor: 'rgba(248,113,113,0.34)' }}
                      disabled={testingCfg}
                      onClick={handleUnbind}
                    >
                      <Trash2 size={12} />
                      解除绑定
                    </button>
                  ) : (
                    <span className="field-hint" style={{ margin: 0 }}>
                      保存后将在 Mac / Windows 间端到端加密同步
                    </span>
                  )}

                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ width: 164, justifyContent: 'center' }}
                    disabled={testingCfg || !veidInput.trim() || !apiKeyInput.trim()}
                    onClick={() => void handleTestAndSaveConfig()}
                  >
                    {testingCfg ? (
                      <>
                        <RefreshCw size={12} className="spin" />
                        验证中...
                      </>
                    ) : (
                      <>
                        <ShieldCheck size={13} />
                        验证并保存绑定
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="field-hint" style={{ margin: 0, lineHeight: 1.6 }}>
                · 凭据仅存于主控端本地与端到端加密配置库，<strong>不会写入被控 VPS</strong>，中转服务器也无法读取。<br />
                · 绑定后：流量统计卡与全局监控大屏自动展示搬瓦工官方计费流量；即使 VPS 死机或断网，也能直接在此面板强制重启或恢复快照。
              </div>
            </div>
          )}
        </div>

        <div className="kiwi-modal-footer">
          <span className="field-hint" style={{ margin: 0 }}>
            {binding ? `已绑定搬瓦工 KiwiVM · VEID #${binding.veid}` : '尚未绑定搬瓦工 KiwiVM API'}
          </span>
          <button type="button" className="btn" style={{ width: 88, justifyContent: 'center' }} onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
};
