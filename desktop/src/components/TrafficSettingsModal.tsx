import React, { useEffect, useState } from 'react';
import { Calendar, X } from 'lucide-react';
import { SysStats, SysTrafficStats, TrafficBillingMode, TrafficConfigUpdate } from '../lib/protocol';
import { formatBytesShort, GIB, TIB } from '../lib/trafficFormat';

export interface TrafficSettingsModalProps {
  open: boolean;
  hostLabel: string;
  traffic: SysTrafficStats | null | undefined;
  interfaces: string[];
  bootNic?: { name: string; tx_bytes: number; rx_bytes: number } | null;
  onClose: () => void;
  onSave: (cfg: TrafficConfigUpdate) => Promise<{ ok: boolean; stats?: SysStats; error?: string }>;
  onSaved?: (stats?: SysStats) => void;
}

// Monthly Traffic Billing & Calibration Modal (Explicit X / Cancel dismissal only; never backdrop-close)
export const TrafficSettingsModal: React.FC<TrafficSettingsModalProps> = ({
  open,
  hostLabel,
  traffic,
  interfaces,
  bootNic,
  onClose,
  onSave,
  onSaved,
}) => {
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

  useEffect(() => {
    if (!open) return;
    const cfg = traffic?.config;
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
    setCfgCalibTxGB(traffic ? (traffic.cycle.tx_bytes / GIB).toFixed(2) : '0');
    setCfgCalibRxGB(traffic ? (traffic.cycle.rx_bytes / GIB).toFixed(2) : '0');
    setSaveErr('');
  }, [open, traffic]);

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

  return (
    <div className="modal-backdrop">
      <div className="modal-card" style={{ width: 492 }}>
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
            onClick={() => !saving && onClose()}
            disabled={saving}
            title="关闭"
            aria-label="关闭"
          >
            <X size={14} />
          </button>
        </div>
        <div className="settings-pane-sub" style={{ marginBottom: 14 }}>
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
      </div>
    </div>
  );
};
