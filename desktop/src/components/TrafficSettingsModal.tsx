import React, { useEffect, useRef, useState } from 'react';
import { Calendar, CheckCircle2, Cloud, Eye, EyeOff, RefreshCw, ShieldCheck, Trash2, X } from 'lucide-react';
import { SysStats, SysTrafficStats, TrafficBillingMode, TrafficConfigUpdate } from '../lib/protocol';
import { formatBytesShort, GIB, meterTone, TIB } from '../lib/trafficFormat';
import {
  extractKiwiDcBadge,
  fetchKiwiLiveInfo,
  formatKiwiResetDate,
  getActiveVpsBinding,
  getCachedKiwiLiveInfo,
  KiwiLiveInfo,
  saveVpsBinding,
} from '../lib/vpsProvider';

export interface TrafficSettingsModalProps {
  open: boolean;
  deviceId?: string;
  hostLabel: string;
  traffic: SysTrafficStats | null | undefined;
  interfaces: string[];
  bootNic?: { name: string; tx_bytes: number; rx_bytes: number } | null;
  onClose: () => void;
  onSave: (cfg: TrafficConfigUpdate) => Promise<{ ok: boolean; stats?: SysStats; error?: string }>;
  onSaved?: (stats?: SysStats) => void;
  onOpenVpsPanel?: () => void;
}

// Monthly Traffic Billing & Calibration Modal (Explicit X / Cancel dismissal only; never backdrop-close)
export const TrafficSettingsModal: React.FC<TrafficSettingsModalProps> = ({
  open,
  deviceId,
  hostLabel,
  traffic,
  interfaces,
  bootNic,
  onClose,
  onSave,
  onSaved,
  onOpenVpsPanel,
}) => {
  const [activeTab, setActiveTab] = useState<'local' | 'kiwivm'>('local');
  const [cfgResetDay, setCfgResetDay] = useState(1);
  const [cfgQuotaVal, setCfgQuotaVal] = useState('');
  const [cfgQuotaUnit, setCfgQuotaUnit] = useState<'GB' | 'TB'>('GB');
  const [cfgBillingMode, setCfgBillingMode] = useState<TrafficBillingMode>('both');
  const [cfgInterface, setCfgInterface] = useState('');
  const [cfgCalibrate, setCfgCalibrate] = useState(false);
  const [cfgCalibTxGB, setCfgCalibTxGB] = useState('0');
  const [cfgCalibRxGB, setCfgCalibRxGB] = useState('0');
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState('');

  // BandwagonHost KiwiVM API binding state
  const [hasKiwiBinding, setHasKiwiBinding] = useState(false);
  const [kiwiVeid, setKiwiVeid] = useState('');
  const [kiwiApiKey, setKiwiApiKey] = useState('');
  const [showKiwiKey, setShowKiwiKey] = useState(false);
  const [kiwiTesting, setKiwiTesting] = useState(false);
  const [kiwiPreview, setKiwiPreview] = useState<KiwiLiveInfo | null>(null);
  const [kiwiFeedback, setKiwiFeedback] = useState<{ kind: 'info' | 'ok' | 'err'; text: string } | null>(null);

  // Keep latest live telemetry in a ref so 2-second stats refreshes never reset activeTab or wipe form input while open.
  const latestTrafficRef = useRef(traffic);
  latestTrafficRef.current = traffic;

  useEffect(() => {
    if (!open) return;
    const snapTraffic = latestTrafficRef.current;
    const cfg = snapTraffic?.config;
    setCfgResetDay(cfg?.reset_day && cfg.reset_day >= 1 && cfg.reset_day <= 31 ? cfg.reset_day : 1);
    const qb = cfg?.quota_bytes || 0;
    if (qb <= 0) {
      setCfgQuotaVal('');
      setCfgQuotaUnit('GB');
    } else if (qb >= TIB && qb % TIB === 0) {
      setCfgQuotaVal(String(qb / TIB));
      setCfgQuotaUnit('TB');
    } else if (qb >= TIB) {
      setCfgQuotaVal((qb / TIB).toFixed(2).replace(/\.?0+$/, ''));
      setCfgQuotaUnit('TB');
    } else {
      setCfgQuotaVal((qb / GIB).toFixed(2).replace(/\.?0+$/, ''));
      setCfgQuotaUnit('GB');
    }
    setCfgBillingMode(cfg?.billing_mode || 'both');
    setCfgInterface(cfg?.interface || '');
    setCfgCalibrate(false);
    setCfgCalibTxGB(snapTraffic ? (snapTraffic.cycle.tx_bytes / GIB).toFixed(2) : '0');
    setCfgCalibRxGB(snapTraffic ? (snapTraffic.cycle.rx_bytes / GIB).toFixed(2) : '0');
    setSaveErr('');
    setShowKiwiKey(false);
    setKiwiFeedback(null);
    let alive = true;
    if (deviceId) {
      const existing = getActiveVpsBinding(deviceId);
      setHasKiwiBinding(Boolean(existing));
      setActiveTab(existing ? 'kiwivm' : 'local');
      setKiwiVeid(existing?.veid || '');
      setKiwiApiKey(existing?.apiKey || '');
      const cached = existing ? getCachedKiwiLiveInfo(existing.veid) : null;
      setKiwiPreview(cached);
      if (existing && !cached) {
        void fetchKiwiLiveInfo(existing, { force: false }).then((res) => {
          if (alive && res.ok && res.info) {
            setKiwiPreview(res.info);
          }
        });
      }
    } else {
      setHasKiwiBinding(false);
      setActiveTab('local');
      setKiwiVeid('');
      setKiwiApiKey('');
      setKiwiPreview(null);
    }
    return () => {
      alive = false;
    };
  }, [open, deviceId]);

  if (!open) return null;

  const uniqueIfaces = Array.from(
    new Set([
      ...interfaces,
      ...(traffic?.interface ? [traffic.interface] : []),
      ...(cfgInterface ? [cfgInterface] : []),
    ])
  ).filter(Boolean);

  const handleSave = async () => {
    if (saving) return;
    const rawQuota = cfgQuotaVal.trim();
    let quotaBytes = 0;
    if (rawQuota) {
      const parsed = Number(rawQuota);
      if (!Number.isFinite(parsed) || parsed < 0) {
        setSaveErr('月流量上限请输入有效的非负数字（留空为不限额）');
        return;
      }
      quotaBytes = Math.round(parsed * (cfgQuotaUnit === 'TB' ? TIB : GIB));
    }
    let calibTxBytes = 0;
    let calibRxBytes = 0;
    if (cfgCalibrate) {
      const txN = Number(cfgCalibTxGB.trim() || '0');
      const rxN = Number(cfgCalibRxGB.trim() || '0');
      if (!Number.isFinite(txN) || txN < 0 || !Number.isFinite(rxN) || rxN < 0) {
        setSaveErr('校准流量请输入有效的非负数字 (GB)');
        return;
      }
      calibTxBytes = Math.round(txN * GIB);
      calibRxBytes = Math.round(rxN * GIB);
    }

    setSaving(true);
    setSaveErr('');
    try {
      const res = await onSave({
        reset_day: cfgResetDay,
        quota_bytes: quotaBytes,
        billing_mode: cfgBillingMode,
        interface: cfgInterface,
        calibrate: cfgCalibrate,
        calib_tx_bytes: calibTxBytes,
        calib_rx_bytes: calibRxBytes,
      });
      if (res.ok) {
        onSaved?.(res.stats);
        onClose();
      } else {
        setSaveErr(res.error || '保存失败，请确认远端被控端已升级到最新版');
      }
    } finally {
      setSaving(false);
    }
  };

  const primaryHintNic = bootNic?.name || traffic?.interface || uniqueIfaces[0] || '';

  const applyKiwiQuotaToLocalForm = (info: KiwiLiveInfo) => {
    const reset = formatKiwiResetDate(info.nextResetTs);
    if (reset.resetDay >= 1 && reset.resetDay <= 31) {
      setCfgResetDay(reset.resetDay);
    }
    if (info.quotaBytes > 0) {
      if (info.quotaBytes >= TIB && info.quotaBytes % TIB === 0) {
        setCfgQuotaVal(String(info.quotaBytes / TIB));
        setCfgQuotaUnit('TB');
      } else {
        setCfgQuotaVal((info.quotaBytes / GIB).toFixed(2).replace(/\.?0+$/, ''));
        setCfgQuotaUnit('GB');
      }
    }
  };

  const handleTestAndSaveKiwi = async () => {
    if (!deviceId || kiwiTesting) return;
    const v = kiwiVeid.trim();
    const k = kiwiApiKey.trim();
    if (!v || !k) {
      setKiwiFeedback({ kind: 'err', text: '请填写完整的 VEID 与 API Key' });
      return;
    }
    setKiwiTesting(true);
    setKiwiFeedback({ kind: 'info', text: '正在连接搬瓦工 KiwiVM API 验证并拉取官方流量...' });
    try {
      const res = await fetchKiwiLiveInfo({ veid: v, apiKey: k }, { force: true });
      if (!res.ok || !res.info) {
        setKiwiFeedback({ kind: 'err', text: res.error || '连接失败，请核对 VEID 与 API Key' });
        return;
      }
      saveVpsBinding(deviceId, { provider: 'bandwagon', veid: v, apiKey: k });
      setHasKiwiBinding(true);
      setKiwiPreview(res.info);
      applyKiwiQuotaToLocalForm(res.info);
      // Also sync the official reset day & monthly quota onto the remote agent's local ledger
      const reset = formatKiwiResetDate(res.info.nextResetTs);
      const syncRes = await onSave({
        reset_day: reset.resetDay,
        quota_bytes: res.info.quotaBytes,
        billing_mode: 'both',
        interface: cfgInterface,
        calibrate: false,
        calib_tx_bytes: 0,
        calib_rx_bytes: 0,
      }).catch(() => ({ ok: false as const, stats: undefined }));
      if (syncRes.ok) {
        onSaved?.(syncRes.stats);
      }
      setKiwiFeedback({
        kind: 'ok',
        text: `验证成功并已保存（${res.info.nodeDatacenter} · 官方限额 ${formatBytesShort(res.info.quotaBytes)} · 每月 ${reset.resetDay} 号重置）`,
      });
    } finally {
      setKiwiTesting(false);
    }
  };

  const handleUnbindKiwi = () => {
    if (!deviceId) return;
    saveVpsBinding(deviceId, null);
    setHasKiwiBinding(false);
    setKiwiVeid('');
    setKiwiApiKey('');
    setKiwiPreview(null);
    setKiwiFeedback({ kind: 'info', text: '已解除搬瓦工 KiwiVM API 绑定' });
  };

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 516 }}>
        <div className="modal-title" style={{ marginBottom: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 9, minWidth: 0 }}>
            <span className="settings-nav-icon blue">
              <Calendar size={14} />
            </span>
            <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              月度流量统计设置 — {hostLabel}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-icon"
            onClick={() => !saving && !kiwiTesting && onClose()}
            disabled={saving || kiwiTesting}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>

        {deviceId ? (
          <div className="trf-modal-tabs">
            <button
              type="button"
              className={`trf-modal-tab ${activeTab === 'local' ? 'active' : ''}`}
              onClick={() => setActiveTab('local')}
            >
              <Calendar size={12} />
              <span>本地账单设置</span>
            </button>
            <button
              type="button"
              className={`trf-modal-tab ${activeTab === 'kiwivm' ? 'active' : ''}`}
              onClick={() => setActiveTab('kiwivm')}
            >
              <Cloud size={12} />
              <span>搬瓦工 API (KiwiVM)</span>
              {hasKiwiBinding && <span className="dot online" style={{ width: 6, height: 6 }} />}
            </button>
          </div>
        ) : (
          <div className="settings-pane-sub" style={{ marginBottom: 14 }}>
            配置保存在该 VPS 本地（重启或升级不丢账本），所有控制端同步展示同一份数据。
          </div>
        )}

        {activeTab === 'local' ? (
        <>
        <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
          配置保存在该 VPS 本地（重启或升级不丢账本），所有控制端同步展示同一份数据。
        </div>

        <div className="settings-group-card" style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', gap: 10 }}>
            <div className="field" style={{ flex: 1 }}>
              <label>每月流量重置日（账单日）</label>
              <select
                value={cfgResetDay}
                onChange={(e) => setCfgResetDay(Number(e.target.value))}
                disabled={saving}
              >
                {Array.from({ length: 31 }, (_, i) => i + 1).map((day) => (
                  <option key={day} value={day}>
                    每月 {day} 号{day === 1 ? '（自然月默认）' : day >= 29 ? '（小月按月末）' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="field" style={{ flex: 1 }}>
              <label>统计网卡</label>
              <select
                value={cfgInterface}
                onChange={(e) => setCfgInterface(e.target.value)}
                disabled={saving}
              >
                <option value="">自动（主网卡 {primaryHintNic}）</option>
                {uniqueIfaces.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="field" style={{ marginBottom: 10 }}>
            <label>月流量上限（可选，留空为不限额）</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                style={{ flex: 1, fontVariantNumeric: 'tabular-nums' }}
                type="number"
                min="0"
                step="any"
                disabled={saving}
                placeholder="例如 1000（留空不显示上限进度条）"
                value={cfgQuotaVal}
                onChange={(e) => setCfgQuotaVal(e.target.value)}
              />
              <select
                style={{ width: 82 }}
                value={cfgQuotaUnit}
                disabled={saving}
                onChange={(e) => setCfgQuotaUnit(e.target.value as 'GB' | 'TB')}
              >
                <option value="GB">GB</option>
                <option value="TB">TB</option>
              </select>
            </div>
          </div>

          <div className="field" style={{ marginBottom: 0 }}>
            <label>计费口径</label>
            <div className="srv-billing-grid">
              {(
                [
                  { id: 'both', label: '双向合计', sub: '出站 + 入站' },
                  { id: 'tx', label: '仅计出站', sub: '只算上传 ↑' },
                  { id: 'max', label: '单向最大', sub: 'max(↑, ↓)' },
                  { id: 'rx', label: '仅计入站', sub: '只算下载 ↓' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={saving}
                  className={`srv-billing-opt ${cfgBillingMode === opt.id ? 'selected' : ''}`}
                  onClick={() => setCfgBillingMode(opt.id)}
                >
                  <span className="srv-billing-opt-title">{opt.label}</span>
                  <span className="srv-billing-opt-sub">{opt.sub}</span>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="settings-group-card" style={{ marginBottom: 10 }}>
          <label className="srv-calib-toggle">
            <input
              type="checkbox"
              checked={cfgCalibrate}
              disabled={saving}
              onChange={(e) => setCfgCalibrate(e.target.checked)}
            />
            <span>同时校准本周期已用流量（首月对齐商家面板用，下周期自动归零）</span>
          </label>

          {cfgCalibrate && (
            <div style={{ marginTop: 10 }}>
              <div style={{ display: 'flex', gap: 10, marginBottom: 8 }}>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label>本周期已用出站 ↑ (GB)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                    disabled={saving}
                    value={cfgCalibTxGB}
                    onChange={(e) => setCfgCalibTxGB(e.target.value)}
                  />
                </div>
                <div className="field" style={{ flex: 1, marginBottom: 0 }}>
                  <label>本周期已用入站 ↓ (GB)</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                    disabled={saving}
                    value={cfgCalibRxGB}
                    onChange={(e) => setCfgCalibRxGB(e.target.value)}
                  />
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {bootNic && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={saving}
                    onClick={() => {
                      setCfgCalibTxGB((bootNic.tx_bytes / GIB).toFixed(2));
                      setCfgCalibRxGB((bootNic.rx_bytes / GIB).toFixed(2));
                    }}
                    title="把当前网卡的开机累计流量直接填入上方"
                  >
                    填入开机累计（↑ {formatBytesShort(bootNic.tx_bytes)} / ↓ {formatBytesShort(bootNic.rx_bytes)}）
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={saving}
                  onClick={() => {
                    setCfgCalibTxGB('0');
                    setCfgCalibRxGB('0');
                  }}
                >
                  归零本周期
                </button>
              </div>
            </div>
          )}
        </div>

        {saveErr && (
          <div className="modal-feedback err" style={{ marginTop: 0, marginBottom: 10 }}>
            {saveErr}
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="btn" disabled={saving} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            style={{ width: 98, justifyContent: 'center' }}
            disabled={saving}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中...' : '保存设置'}
          </button>
        </div>
        </>
        ) : (
        <>
          <div className="settings-pane-sub" style={{ marginBottom: 12 }}>
            填入搬瓦工 KiwiVM 的 <strong>VEID</strong> 与 <strong>API Key</strong>，自动同步官方精准流量、机房倍率与重置日，并解锁带外电源救援、快照回滚与切换机房。
          </div>

          <div className="settings-group-card" style={{ marginBottom: 10 }}>
            <div className="settings-group-head">
              <div className="settings-group-title">
                <Cloud size={14} color="#38bdf8" />
                <span>BandwagonHost · KiwiVM API v1</span>
              </div>
              <span className="badge badge-green">E2EE 加密同步</span>
            </div>

            <div className="field" style={{ marginBottom: 10 }}>
              <label>Your VEID</label>
              <input
                className="glass-input"
                style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' }}
                type="text"
                placeholder="例如：1234567"
                value={kiwiVeid}
                disabled={kiwiTesting}
                onChange={(e) => setKiwiVeid(e.target.value)}
              />
            </div>

            <div className="field" style={{ marginBottom: 10 }}>
              <label>Your API KEY</label>
              <div style={{ display: 'flex', gap: 8 }}>
                <input
                  className="glass-input"
                  style={{
                    flex: 1,
                    fontFamily: showKiwiKey ? 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' : undefined,
                  }}
                  type={showKiwiKey ? 'text' : 'password'}
                  placeholder="例如：private_xxxxxxxxxxxxxxxxxxxx"
                  value={kiwiApiKey}
                  disabled={kiwiTesting}
                  onChange={(e) => setKiwiApiKey(e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowKiwiKey((v) => !v)}
                >
                  {showKiwiKey ? <EyeOff size={13} /> : <Eye size={13} />}
                  {showKiwiKey ? '隐藏' : '显示'}
                </button>
              </div>
            </div>

            <div className="field-hint" style={{ margin: 0, lineHeight: 1.5 }}>
              凭据仅存于主控端并通过端到端加密在 Mac / Windows 间同步，不落盘到 VPS；即使被控端离线也可查看状态与电源救援。
            </div>
          </div>

          {kiwiPreview && (() => {
            const reset = formatKiwiResetDate(kiwiPreview.nextResetTs);
            const dcShort = extractKiwiDcBadge(kiwiPreview.nodeDatacenter, kiwiPreview.nodeLocation);
            return (
              <div className="settings-group-card" style={{ marginBottom: 10 }}>
                <div className="settings-group-head" style={{ marginBottom: 6 }}>
                  <div className="settings-group-title" style={{ minWidth: 0 }}>
                    <span
                      className={`dot ${kiwiPreview.suspended ? 'offline' : /running/i.test(kiwiPreview.veStatus) ? 'online' : 'offline'}`}
                      style={{ flexShrink: 0 }}
                    />
                    <span className="kiwi-card-title-text">{kiwiPreview.plan || '搬瓦工实例'}</span>
                    {dcShort && (
                      <span className="badge badge-muted" style={{ flexShrink: 0 }} title={kiwiPreview.nodeDatacenter}>
                        {dcShort}
                      </span>
                    )}
                  </div>
                  <span className="badge badge-blue" style={{ fontVariantNumeric: 'tabular-nums', flexShrink: 0 }}>
                    {kiwiPreview.monthlyMultiplier}x · 剩 {reset.daysLeft} 天
                  </span>
                </div>
                {kiwiPreview.nodeDatacenter && (
                  <div className="kiwi-preview-dc" title={kiwiPreview.nodeDatacenter}>
                    {kiwiPreview.nodeDatacenter}
                  </div>
                )}
                <div className="srv-meter-track" style={{ height: 6, marginBottom: 6 }}>
                  <div
                    className={`srv-meter-fill ${meterTone(kiwiPreview.usedPct)}`}
                    style={{ width: `${Math.min(100, Math.max(0, kiwiPreview.usedPct))}%` }}
                  />
                </div>
                <div className="srv-traffic-quota-meta srv-num">
                  <span>
                    官方已用 {formatBytesShort(kiwiPreview.usedBytes)} / {formatBytesShort(kiwiPreview.quotaBytes)}
                  </span>
                  <span className={`srv-traffic-pct ${meterTone(kiwiPreview.usedPct)}`}>
                    {kiwiPreview.usedPct.toFixed(1)}%
                  </span>
                </div>
              </div>
            );
          })()}

          {kiwiFeedback && (
            <div className={`modal-feedback ${kiwiFeedback.kind}`} style={{ marginTop: 0, marginBottom: 10 }}>
              {kiwiFeedback.kind === 'ok' && <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: 1 }} />}
              <span>{kiwiFeedback.text}</span>
            </div>
          )}

          <div className="modal-footer">
            {hasKiwiBinding && (
              <button
                type="button"
                className="btn"
                style={{ marginRight: 'auto', color: '#f87171', borderColor: 'rgba(248,113,113,0.34)' }}
                disabled={kiwiTesting}
                onClick={handleUnbindKiwi}
              >
                <Trash2 size={12} />
                解绑
              </button>
            )}
            {hasKiwiBinding && onOpenVpsPanel && (
              <button
                type="button"
                className="btn"
                disabled={kiwiTesting}
                onClick={() => {
                  onClose();
                  onOpenVpsPanel();
                }}
              >
                打开 VPS 面板
              </button>
            )}
            <button type="button" className="btn" disabled={kiwiTesting} onClick={onClose}>
              关闭
            </button>
            <button
              type="button"
              className="btn btn-primary"
              style={{ width: 148, justifyContent: 'center' }}
              disabled={kiwiTesting || !kiwiVeid.trim() || !kiwiApiKey.trim()}
              onClick={() => void handleTestAndSaveKiwi()}
            >
              {kiwiTesting ? (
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
        </>
        )}
      </div>
    </div>
  );
};
